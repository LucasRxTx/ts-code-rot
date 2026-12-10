export type EdgeKind = 'value' | 'type' | 'dynamic' | 'reexport' | 'require';

/** Strongest first: when a (from, to) pair appears with several kinds, the strongest is kept. */
export const EDGE_STRENGTH: readonly EdgeKind[] = ['value', 'require', 'reexport', 'dynamic', 'type'];

/** Kinds that exist at runtime and therefore count towards cycles. */
export const RUNTIME_KINDS: ReadonlySet<EdgeKind> = new Set(['value', 'require', 'reexport']);

export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
  /** 1-based line of the import in `from`. */
  line: number;
}

export interface Token {
  t: string;
  line: number;
}

export interface WorkspacePackage {
  name: string;
  /** Repo-relative directory, '' for the root. */
  dir: string;
}

export interface ResolutionStats {
  /** Relative or aliased specifiers that should resolve inside the repo. */
  attempted: number;
  failed: number;
  failures: { from: string; specifier: string; line: number }[];
}

export interface LoadOptions {
  semantic: boolean;
  /** Repo-relative path → excluded? Excluded files are never units but still take part in resolution. */
  isExcluded: (path: string) => boolean;
  /** Repo-relative path → test/support code rather than production code? */
  isTestFile: (path: string) => boolean;
}

/** Everything that touches the TypeScript compiler lives behind this interface (see ts6.ts). */
export interface Frontend {
  /** `files`: repo-relative path → contents, for every file in the snapshot. */
  load(files: ReadonlyMap<string, string>, opts: LoadOptions): void;
  units(): string[];
  edges(): Edge[];
  tokens(unit: string): Token[];
  /** Test cases that reference production code (directly, via a helper that reaches it, or via local derivations). */
  testCount(unit: string): number;
  /** Lines of test cases in `unit` that reference no production code and are therefore not counted. */
  ignoredTests(unit: string): number[];
  /** Workspace packages found in the snapshot (empty when not a monorepo). */
  packages(): WorkspacePackage[];
  parseErrors(): Map<string, number>;
  resolution(): ResolutionStats;
}
