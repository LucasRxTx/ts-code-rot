/** Hassan's normalised Shannon entropy of changes per unit: 0 when N ≤ 1 units changed. */
export function changeEntropy(changesPerUnit: ReadonlyMap<string, number>): number {
  const counts = [...changesPerUnit.values()].filter((c) => c > 0);
  const n = counts.length;
  if (n <= 1) return 0;
  const total = counts.reduce((a, b) => a + b, 0);
  let h = 0;
  for (const c of counts) {
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return h / Math.log2(n);
}

/** Mean number of distinct modules touched per commit (commits with no source changes are skipped). */
export function modulesPerCommit(commits: readonly (readonly string[])[], moduleOf: (file: string) => string): number {
  const touched = commits.filter((files) => files.length > 0);
  if (touched.length === 0) return 0;
  const sum = touched.reduce((acc, files) => acc + new Set(files.map(moduleOf)).size, 0);
  return sum / touched.length;
}

export interface ChangeMetrics {
  change_entropy: number;
  modules_per_commit: number;
}

/** Change metrics for one window of commits, each given as the source files it changed. */
export function changeMetrics(commits: readonly (readonly string[])[], moduleOf: (file: string) => string): ChangeMetrics {
  const perUnit = new Map<string, number>();
  for (const files of commits) for (const f of files) perUnit.set(f, (perUnit.get(f) ?? 0) + 1);
  return { change_entropy: changeEntropy(perUnit), modules_per_commit: modulesPerCommit(commits, moduleOf) };
}
