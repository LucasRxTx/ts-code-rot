import { excluder } from './config.ts';
import { Ts6Frontend } from './frontend/ts6/index.ts';
import { firstParentLog, type CommitInfo } from './git.ts';
import { changeMetrics, type ChangeMetrics } from './metrics/change.ts';
import { isSourcePath, takeSnapshot, type SnapshotContext, type SnapshotMetrics } from './snapshot.ts';

export type HistoryRow = { commit: string; date: string; n_commits: number } & SnapshotMetrics & ChangeMetrics;

/** CSV columns, in a fixed order so files from different runs line up. */
export const HISTORY_COLUMNS = [
  'commit',
  'date',
  'n_commits',
  'units',
  'edges',
  'propagation_cost',
  'cycles',
  'units_in_cycles',
  'modularity_q',
  'cross_module_edges',
  'mdl_bytes',
  'tests',
  'mdl_per_test',
  'duplication',
  'change_entropy',
  'modules_per_commit',
] as const satisfies readonly (keyof HistoryRow)[];

/** Indices of every `every`-th commit, always including the last. */
export function sampleIndices(count: number, every: number): number[] {
  const step = Math.max(1, Math.floor(every));
  const out: number[] = [];
  for (let i = 0; i < count; i += step) out.push(i);
  if (count > 0 && out[out.length - 1] !== count - 1) out.push(count - 1);
  return out;
}

export interface HistoryOptions {
  every: number;
  /** Called once per sample (the CLI prints progress to stderr). */
  onSample?: (row: HistoryRow, index: number, total: number) => void;
}

/** First-parent commits that touch source files, each reduced to the source files it changed. */
export function sourceCommits(ctx: SnapshotContext): CommitInfo[] {
  const isExcluded = excluder(ctx.config.exclude);
  return firstParentLog(ctx.repo)
    .map((c) => ({ ...c, files: c.files.filter((f) => isSourcePath(f) && !isExcluded(f)) }))
    .filter((c) => c.files.length > 0);
}

export function history(ctx: SnapshotContext, opts: HistoryOptions): HistoryRow[] {
  const commits = sourceCommits(ctx);
  const samples = sampleIndices(commits.length, opts.every);
  const shared: SnapshotContext = { ...ctx, frontend: ctx.frontend ?? new Ts6Frontend(ctx.repo), blobCache: new Map() };
  const rows: HistoryRow[] = [];
  let prev = -1;
  samples.forEach((i, sampleNo) => {
    const commit = commits[i]!;
    const snap = takeSnapshot(shared, commit.sha);
    const window = commits.slice(prev + 1, i + 1).map((c) => c.files);
    const row: HistoryRow = { commit: commit.sha, date: commit.date, n_commits: i + 1, ...snap.metrics, ...changeMetrics(window, snap.moduleOf) };
    rows.push(row);
    opts.onSample?.(row, sampleNo, samples.length);
    prev = i;
  });
  return rows;
}
