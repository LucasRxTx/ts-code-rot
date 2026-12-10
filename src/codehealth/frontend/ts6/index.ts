import path from 'node:path';
import ts from 'typescript';
import { EDGE_STRENGTH, type Edge, type Frontend, type LoadOptions, type ResolutionStats, type Token, type WorkspacePackage } from '../types.ts';
import { findWorkspacePackages, loadConfigs, optionsResolver } from './configs.ts';
import { Resolver } from './resolver.ts';
import { semanticEdges, type SemanticInput } from './semantic.ts';
import { SnapshotFs } from './snapshot-fs.ts';
import { extractImports, tokenize, type RawImport } from './syntax.ts';
import { importBindings, specifierRef, testReach, topLevelNames, type TestReach } from './test-reach.ts';

declare module 'typescript' {
  interface SourceFile {
    /** Internal: syntax errors found while parsing. */
    readonly parseDiagnostics?: readonly ts.Diagnostic[];
  }
}

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs']);
const isDeclaration = (f: string): boolean => /\.d\.[mc]?ts$/.test(f) || /\.d\.[^/]+\.ts$/.test(f);

function scriptKind(file: string): ts.ScriptKind {
  switch (path.posix.extname(file)) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

interface Derived {
  imports: RawImport[];
  tokens?: Token[];
}

interface State {
  units: string[];
  sourceFiles: Map<string, ts.SourceFile>;
  edges: Edge[];
  packages: WorkspacePackage[];
  parseErrors: Map<string, number>;
  resolution: ResolutionStats;
  /** unit → specifier → resolved unit (undefined when external/unresolved). */
  resolved: Map<string, Map<string, string | undefined>>;
  isTestFile: (path: string) => boolean;
  /** Units that are production code or import (at runtime) something that reaches it. Computed lazily. */
  reachesProduction?: Set<string>;
  testReach: Map<string, TestReach>;
}

/** Units that are production code, or that import (value/require/reexport/dynamic) a unit that reaches production. */
function reachingProduction(units: string[], edges: Edge[], isTestFile: (p: string) => boolean): Set<string> {
  const importers = new Map<string, string[]>();
  for (const e of edges) {
    if (e.kind === 'type') continue;
    const list = importers.get(e.to);
    if (list) list.push(e.from);
    else importers.set(e.to, [e.from]);
  }
  const reached = new Set(units.filter((u) => !isTestFile(u)));
  const queue = [...reached];
  while (queue.length > 0) {
    for (const from of importers.get(queue.pop()!) ?? []) {
      if (!reached.has(from)) {
        reached.add(from);
        queue.push(from);
      }
    }
  }
  return reached;
}

function dedupe(edges: Edge[]): Edge[] {
  const best = new Map<string, Edge>();
  const rank = (e: Edge) => EDGE_STRENGTH.indexOf(e.kind);
  for (const e of edges) {
    if (e.from === e.to) continue;
    const key = `${e.from}\0${e.to}`;
    const cur = best.get(key);
    if (!cur || rank(e) < rank(cur) || (rank(e) === rank(cur) && e.line < cur.line)) best.set(key, e);
  }
  return [...best.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** The Frontend on typescript@6's classic JS API. Reuse one instance across snapshots to reuse parses. */
export class Ts6Frontend implements Frontend {
  private readonly root: string;
  private readonly parsed = new Map<string, { text: string; sf: ts.SourceFile }>();
  private readonly derived = new WeakMap<ts.SourceFile, Derived>();
  private state: State | undefined;

  /** `root` is the absolute repository path used for virtual file names. */
  constructor(root: string) {
    this.root = root.replace(/\/$/, '');
  }

  private parse = (rel: string, text: string): ts.SourceFile => {
    const hit = this.parsed.get(rel);
    if (hit && hit.text === text) return hit.sf;
    const sf = ts.createSourceFile(`${this.root}/${rel}`, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
    this.parsed.set(rel, { text, sf });
    return sf;
  };

  private derive(sf: ts.SourceFile): Derived {
    let d = this.derived.get(sf);
    if (!d) {
      d = { imports: extractImports(sf) };
      this.derived.set(sf, d);
    }
    return d;
  }

  load(files: ReadonlyMap<string, string>, opts: LoadOptions): void {
    const bootstrap = new SnapshotFs(this.root, files, []);
    const packages = findWorkspacePackages(files, bootstrap);
    const fsys = new SnapshotFs(this.root, files, packages);
    const optionsFor = optionsResolver(loadConfigs(files, fsys, opts.isExcluded));

    const units = [...files.keys()]
      .filter((f) => {
        const ext = path.posix.extname(f);
        if (opts.isExcluded(f) || isDeclaration(f)) return false;
        return TS_EXTS.has(ext) || (JS_EXTS.has(ext) && optionsFor(f).allowJs === true);
      })
      .sort();

    const sourceFiles = new Map(units.map((u) => [u, this.parse(u, files.get(u)!)]));
    const unitSet = new Set(units);
    const resolver = new Resolver(fsys, packages);
    const raw: Edge[] = [];
    const parseErrors = new Map<string, number>();
    const resolved = new Map<string, Map<string, string | undefined>>();
    for (const [unit, sf] of sourceFiles) {
      const errors = sf.parseDiagnostics?.length ?? 0;
      if (errors > 0) parseErrors.set(unit, errors);
      const bySpecifier = new Map<string, string | undefined>();
      resolved.set(unit, bySpecifier);
      for (const imp of this.derive(sf).imports) {
        const hit = resolver.resolve(imp.specifier, unit, imp.line, optionsFor(unit));
        const to = hit !== undefined && unitSet.has(hit) ? hit : undefined;
        bySpecifier.set(imp.specifier, to);
        if (to !== undefined) raw.push({ from: unit, to, kind: imp.kind, line: imp.line });
      }
    }
    if (opts.semantic) raw.push(...this.trySemantic({ fsys, resolver, sourceFiles, optionsFor, parse: this.parse }, units));
    const edges = dedupe(raw);
    this.state = { units, sourceFiles, edges, packages, parseErrors, resolution: resolver.stats, resolved, isTestFile: opts.isTestFile, testReach: new Map() };
  }

  /** Semantic refinement is an improvement, not a requirement: if the checker fails, keep the syntactic graph. */
  private trySemantic(input: SemanticInput, units: string[]): Edge[] {
    try {
      return semanticEdges(input, units);
    } catch (err) {
      process.stderr.write(`ts-codehealth: semantic analysis failed (${(err as Error).message}); using syntactic edges only\n`);
      return [];
    }
  }

  private get loaded(): State {
    if (!this.state) throw new Error('Frontend.load() has not been called');
    return this.state;
  }

  private sourceFile(unit: string): ts.SourceFile {
    const sf = this.loaded.sourceFiles.get(unit);
    if (!sf) throw new Error(`not a unit: ${unit}`);
    return sf;
  }

  units(): string[] {
    return this.loaded.units;
  }

  edges(): Edge[] {
    return this.loaded.edges;
  }

  tokens(unit: string): Token[] {
    const d = this.derive(this.sourceFile(unit));
    d.tokens ??= tokenize(this.sourceFile(unit));
    return d.tokens;
  }

  /** Names in `unit` that lead to production code: imports from units that reach it, and (in production files) its own declarations. */
  private productionSeeds(unit: string, sf: ts.SourceFile): Set<string> {
    const st = this.loaded;
    st.reachesProduction ??= reachingProduction(st.units, st.edges, st.isTestFile);
    const reach = st.reachesProduction;
    const bySpecifier = st.resolved.get(unit) ?? new Map<string, string | undefined>();
    const leadsToProduction = (spec: string): boolean => {
      const to = bySpecifier.get(spec);
      return to !== undefined && reach.has(to);
    };
    const seeds = new Set<string>(st.isTestFile(unit) ? [] : topLevelNames(sf));
    for (const b of importBindings(sf)) if (leadsToProduction(b.specifier)) seeds.add(b.name);
    for (const spec of bySpecifier.keys()) if (leadsToProduction(spec)) seeds.add(specifierRef(spec));
    return seeds;
  }

  private reach(unit: string): TestReach {
    const st = this.loaded;
    let r = st.testReach.get(unit);
    if (!r) {
      const sf = this.sourceFile(unit);
      r = testReach(sf, this.productionSeeds(unit, sf));
      st.testReach.set(unit, r);
    }
    return r;
  }

  /** Test cases in `unit` that reference production code (padding that touches nothing is not counted). */
  testCount(unit: string): number {
    return this.reach(unit).counted;
  }

  ignoredTests(unit: string): number[] {
    return this.reach(unit).ignored;
  }

  packages(): WorkspacePackage[] {
    return this.loaded.packages;
  }

  parseErrors(): Map<string, number> {
    return this.loaded.parseErrors;
  }

  resolution(): ResolutionStats {
    return this.loaded.resolution;
  }
}
