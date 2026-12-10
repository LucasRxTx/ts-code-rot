import path from 'node:path';
import { excluder, isGenerated, isTestFile, type HealthConfig } from './config.ts';
import { Ts6Frontend } from './frontend/ts6/index.ts';
import { RUNTIME_KINDS, type Edge, type Frontend, type Token } from './frontend/types.ts';
import { listTree, listWorktree, readBlobs, readWorktreeFile, WORKTREE, type TreeEntry } from './git.ts';
import { moduleEdges, moduleResolver, type ModuleEdgeIndex } from './graph.ts';
import { redundancy, type DuplicateIndex } from './metrics/redundancy.ts';
import { crossModuleEdges, cyclesOf, modularity, propagationCost } from './metrics/structure.ts';

/** Metric names and order match codehealth.py so CSV/JSON outputs share a schema. */
export interface SnapshotMetrics {
  units: number;
  edges: number;
  propagation_cost: number;
  cycles: number;
  units_in_cycles: number;
  /** null when the structure has fewer than two modules: Q is 0 by definition and says nothing. */
  modularity_q: number | null;
  cross_module_edges: number;
  mdl_bytes: number;
  tests: number;
  /** null when there are no counted tests. */
  mdl_per_test: number | null;
  duplication: number;
}

export interface Snapshot {
  rev: string;
  metrics: SnapshotMetrics;
  units: string[];
  edges: Edge[];
  /** Runtime-only strongly connected components with more than one unit. */
  cycles: string[][];
  moduleOf: (file: string) => string;
  modules: ModuleEdgeIndex;
  /** Units the structure metrics (propagation cost, modularity) were computed over. */
  structureUnits: number;
  duplicates: DuplicateIndex;
  parseErrors: Map<string, number>;
  /** Test cases that reference no production code, so they are not counted in `tests`. */
  ignoredTests: { file: string; line: number }[];
  resolution: { attempted: number; failed: number; share: number; failures: { from: string; specifier: string; line: number }[] };
}

export interface SnapshotContext {
  repo: string;
  config: HealthConfig;
  semantic: boolean;
  frontend?: Frontend;
  /** Blob hash → text, reused between history samples (most files do not change). */
  blobCache?: Map<string, string>;
}

const RELEVANT = /\.(?:[cm]?[jt]sx?)$|(?:^|\/)(?:tsconfig[^/]*\.json|package\.json|pnpm-workspace\.yaml|lerna\.json)$/;

function wanted(entry: TreeEntry): boolean {
  return RELEVANT.test(entry.path) && !entry.path.includes('node_modules/');
}

/** Read the snapshot's files into memory: blobs via one cat-file process, or the working tree from disk. */
export function loadFiles(ctx: SnapshotContext, rev: string): Map<string, string> {
  if (rev === WORKTREE) {
    return new Map(listWorktree(ctx.repo).filter(wanted).map((e) => [e.path, readWorktreeFile(ctx.repo, e.path)]));
  }
  const entries = listTree(ctx.repo, rev).filter(wanted);
  const cache = ctx.blobCache ?? new Map<string, string>();
  const missing = [...new Set(entries.map((e) => e.blob!).filter((b) => !cache.has(b)))];
  const fresh = readBlobs(ctx.repo, missing);
  const next = new Map<string, string>();
  const files = new Map<string, string>();
  for (const e of entries) {
    const text = cache.get(e.blob!) ?? fresh.get(e.blob!);
    if (text === undefined) continue;
    next.set(e.blob!, text);
    files.set(e.path, text);
  }
  if (ctx.blobCache) {
    ctx.blobCache.clear();
    for (const [k, v] of next) ctx.blobCache.set(k, v);
  }
  return files;
}

export function analyseFiles(ctx: SnapshotContext, rev: string, files: Map<string, string>): Snapshot {
  const { config } = ctx;
  const frontend = ctx.frontend ?? new Ts6Frontend(ctx.repo);
  const excluded = excluder(config.exclude);
  const isExcluded = (p: string): boolean => excluded(p) || isGenerated(files.get(p) ?? '');
  frontend.load(files, { semantic: ctx.semantic, isExcluded, isTestFile });

  const units = frontend.units();
  const edges = frontend.edges();
  const moduleOf = moduleResolver({ modules: config.modules, prefixes: config.prefixes, depth: config.depth, packages: frontend.packages() });

  const structUnits = config.excludeTestsFromStructure ? units.filter((u) => !isTestFile(u)) : units;
  const structSet = new Set(structUnits);
  const structEdges = edges.filter((e) => structSet.has(e.from) && structSet.has(e.to));
  const cycles = cyclesOf(structUnits, structEdges.filter((e) => RUNTIME_KINDS.has(e.kind)));

  const tokens = new Map<string, Token[]>(units.map((u) => [u, frontend.tokens(u)]));
  const red = redundancy(tokens);
  const tests = units.reduce((n, u) => n + frontend.testCount(u), 0);
  const res = frontend.resolution();

  return {
    rev,
    metrics: {
      units: units.length,
      edges: edges.length,
      propagation_cost: propagationCost(structUnits, structEdges),
      cycles: cycles.length,
      units_in_cycles: cycles.reduce((n, c) => n + c.length, 0),
      modularity_q: new Set(structUnits.map(moduleOf)).size < 2 ? null : modularity(structUnits, structEdges, moduleOf),
      cross_module_edges: crossModuleEdges(structEdges, moduleOf),
      mdl_bytes: red.mdlBytes,
      tests,
      mdl_per_test: tests === 0 ? null : red.mdlBytes / tests,
      duplication: red.duplication,
    },
    units,
    edges,
    cycles,
    moduleOf,
    modules: moduleEdges(structEdges, moduleOf),
    structureUnits: structUnits.length,
    duplicates: red.duplicates,
    parseErrors: frontend.parseErrors(),
    ignoredTests: units.flatMap((u) => frontend.ignoredTests(u).map((line) => ({ file: u, line }))),
    resolution: { ...res, share: res.attempted === 0 ? 0 : res.failed / res.attempted },
  };
}

export function takeSnapshot(ctx: SnapshotContext, rev: string): Snapshot {
  return analyseFiles(ctx, rev, loadFiles(ctx, rev));
}

export const isSourcePath = (file: string): boolean => /\.(?:[cm]?[jt]sx?)$/.test(file) && !/\.d\.[cm]?ts$/.test(path.posix.basename(file));
