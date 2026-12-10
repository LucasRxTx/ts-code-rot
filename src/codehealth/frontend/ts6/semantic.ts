import fs from 'node:fs';
import ts from 'typescript';
import type { Edge, EdgeKind } from '../types.ts';
import type { Resolver } from './resolver.ts';
import type { SnapshotFs } from './snapshot-fs.ts';

/** Lib .d.ts files never change between snapshots, so parse them once per process. */
const libCache = new Map<string, ts.SourceFile>();

function libSourceFile(fileName: string): ts.SourceFile | undefined {
  let sf = libCache.get(fileName);
  if (!sf && fs.existsSync(fileName)) {
    sf = ts.createSourceFile(fileName, fs.readFileSync(fileName, 'utf8'), ts.ScriptTarget.Latest, true);
    libCache.set(fileName, sf);
  }
  return sf;
}

export interface SemanticInput {
  fsys: SnapshotFs;
  resolver: Resolver;
  /** Repo-relative unit path → parsed source file. */
  sourceFiles: ReadonlyMap<string, ts.SourceFile>;
  optionsFor: (file: string) => ts.CompilerOptions;
  parse: (rel: string, text: string) => ts.SourceFile;
}

function compilerHost(input: SemanticInput, options: ts.CompilerOptions): ts.CompilerHost {
  const { fsys, resolver } = input;
  return {
    getSourceFile: (fileName) => {
      const rel = fsys.rel(fileName);
      const known = rel === undefined ? undefined : input.sourceFiles.get(rel);
      if (known) return known;
      const text = fsys.hasProjectFile(fileName) ? fsys.readFile(fileName) : undefined;
      if (rel !== undefined && text !== undefined) return input.parse(rel, text);
      return libSourceFile(fileName);
    },
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    writeFile: () => undefined,
    getCurrentDirectory: fsys.getCurrentDirectory,
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: fsys.fileExists,
    readFile: fsys.readFile,
    directoryExists: fsys.directoryExists,
    realpath: fsys.realpath,
    getDirectories: fsys.getDirectories,
    resolveModuleNameLiterals: (literals, containingFile) =>
      literals.map((l) => resolver.resolveRaw(l.text, containingFile, options)),
  };
}

interface NamedImport {
  name: ts.Identifier;
  kind: EdgeKind;
  line: number;
}

const lineOf = (sf: ts.SourceFile, n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

function importNames(stmt: ts.ImportDeclaration, line: number): NamedImport[] {
  const clause = stmt.importClause;
  if (!clause) return [];
  const base: EdgeKind = clause.isTypeOnly ? 'type' : 'value';
  const out: NamedImport[] = clause.name ? [{ name: clause.name, kind: base, line }] : [];
  const named = clause.namedBindings;
  if (named && ts.isNamedImports(named)) {
    for (const el of named.elements) out.push({ name: el.name, kind: el.isTypeOnly ? 'type' : base, line });
  }
  return out;
}

function reexportNames(stmt: ts.ExportDeclaration, line: number): NamedImport[] {
  const clause = stmt.exportClause;
  if (!stmt.moduleSpecifier || !clause || !ts.isNamedExports(clause)) return [];
  const base: EdgeKind = stmt.isTypeOnly ? 'type' : 'reexport';
  return clause.elements.flatMap((el) => {
    const name = el.propertyName ?? el.name;
    return ts.isIdentifier(name) ? [{ name, kind: el.isTypeOnly ? 'type' : base, line }] : [];
  });
}

/** Every name imported or re-exported by name: `import { A, type B } from`, `import C from`, `export { D } from`. */
function namedImports(sf: ts.SourceFile): NamedImport[] {
  return sf.statements.flatMap((stmt) => {
    if (ts.isImportDeclaration(stmt)) return importNames(stmt, lineOf(sf, stmt));
    if (ts.isExportDeclaration(stmt)) return reexportNames(stmt, lineOf(sf, stmt));
    return [];
  });
}

function declaringFile(checker: ts.TypeChecker, name: ts.Identifier): string | undefined {
  let sym = checker.getSymbolAtLocation(name);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  return sym?.declarations?.[0]?.getSourceFile().fileName;
}

function groupByOptions(units: string[], optionsFor: (file: string) => ts.CompilerOptions): Map<ts.CompilerOptions, string[]> {
  const groups = new Map<ts.CompilerOptions, string[]>();
  for (const u of units) {
    const options = optionsFor(u);
    const group = groups.get(options);
    if (group) group.push(u);
    else groups.set(options, [u]);
  }
  return groups;
}

/** Edges from each unit to the files that declare the names it imports. */
function declarationEdges(input: SemanticInput, program: ts.Program, group: string[], unitSet: ReadonlySet<string>): Edge[] {
  const checker = program.getTypeChecker();
  const edges: Edge[] = [];
  for (const from of group) {
    const sf = program.getSourceFile(input.fsys.abs(from));
    for (const imp of sf ? namedImports(sf) : []) {
      const declAbs = declaringFile(checker, imp.name);
      const to = declAbs === undefined ? undefined : input.fsys.rel(declAbs);
      if (to !== undefined && to !== from && unitSet.has(to)) edges.push({ from, to, kind: imp.kind, line: imp.line });
    }
  }
  return edges;
}

/**
 * Look through barrels: attribute each imported name to the file that declares it, using one program per
 * distinct set of compiler options. Returned edges are added to (not substituted for) the barrel edges.
 */
export function semanticEdges(input: SemanticInput, units: string[]): Edge[] {
  const unitSet = new Set(units);
  return [...groupByOptions(units, input.optionsFor)].flatMap(([options, group]) => {
    const program = ts.createProgram({
      rootNames: group.map((u) => input.fsys.abs(u)),
      // Every unit is a root file, so recursive import loading is unnecessary (and overflows the stack on huge cycles).
      options: { ...options, noEmit: true, noResolve: true },
      host: compilerHost(input, options),
    });
    return declarationEdges(input, program, group, unitSet);
  });
}
