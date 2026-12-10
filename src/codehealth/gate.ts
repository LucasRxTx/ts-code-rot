import type { HealthConfig, Tolerances } from './config.ts';
import { RUNTIME_KINDS, type Edge } from './frontend/types.ts';
import { pairKey } from './graph.ts';
import { WINDOW, type DuplicateIndex, type WindowLocation } from './metrics/redundancy.ts';
import type { Snapshot, SnapshotMetrics } from './snapshot.ts';

export type Severity = 'fail' | 'warn';

export interface EdgeRef {
  from: string;
  to: string;
  kind: Edge['kind'];
  line: number;
}

export type GateFinding =
  | { kind: 'metric'; severity: Severity; metric: keyof SnapshotMetrics; base: number; head: number }
  | { kind: 'new_cycle'; severity: Severity; units: string[]; edges: EdgeRef[] }
  | { kind: 'new_module_dependency'; severity: Severity; from: string; to: string; via: EdgeRef[] }
  | { kind: 'forbidden_dependency'; severity: Severity; rule: string; via: EdgeRef[] }
  | { kind: 'new_duplicate_block'; severity: Severity; locations: string[] };

export interface GateResult {
  base: SnapshotMetrics;
  head: SnapshotMetrics;
  findings: GateFinding[];
  passed: boolean;
}

const EPS = 1e-12;
const ref = ({ from, to, kind, line }: Edge): EdgeRef => ({ from, to, kind, line });

function metricFindings(base: SnapshotMetrics, head: SnapshotMetrics, tol: Tolerances): GateFinding[] {
  const out: GateFinding[] = [];
  const fail = (metric: keyof SnapshotMetrics): void => {
    out.push({ kind: 'metric', severity: 'fail', metric, base: base[metric], head: head[metric] });
  };
  if (head.propagation_cost - base.propagation_cost > tol.pc + EPS) fail('propagation_cost');
  if (head.units_in_cycles > base.units_in_cycles) fail('units_in_cycles');
  if (head.duplication - base.duplication > tol.dup + EPS) fail('duplication');
  if (base.modularity_q - head.modularity_q > tol.q + EPS) fail('modularity_q');
  const testsOnBothSides = base.tests > 0 && head.tests > 0;
  if (testsOnBothSides && head.mdl_per_test > base.mdl_per_test * (1 + tol.mdl) + EPS) fail('mdl_per_test');
  return out;
}

function newCycles(base: Snapshot, head: Snapshot): GateFinding[] {
  const before = new Set(base.cycles.flat());
  return head.cycles
    .filter((cycle) => cycle.some((u) => !before.has(u)))
    .map((units) => {
      const inCycle = new Set(units);
      const edges = head.edges.filter((e) => RUNTIME_KINDS.has(e.kind) && inCycle.has(e.from) && inCycle.has(e.to)).map(ref);
      return { kind: 'new_cycle', severity: 'fail', units, edges };
    });
}

function parseRule(rule: string): { from: string; to: string } | undefined {
  const m = /^\s*(.+?)\s*!?->\s*(.+?)\s*$/.exec(rule);
  return m ? { from: m[1]!, to: m[2]! } : undefined;
}

const moduleMatches = (pattern: string, mod: string): boolean => pattern === '*' || pattern === mod;

function forbidden(head: Snapshot, rules: string[]): GateFinding[] {
  const out: GateFinding[] = [];
  for (const raw of rules) {
    const rule = parseRule(raw);
    if (!rule) continue;
    const via: EdgeRef[] = [];
    for (const [key, edges] of head.modules.pairs) {
      const [a, b] = key.split('\0') as [string, string];
      if (moduleMatches(rule.from, a) && moduleMatches(rule.to, b)) via.push(...edges.map(ref));
    }
    if (via.length > 0) out.push({ kind: 'forbidden_dependency', severity: 'fail', rule: `${rule.from} !-> ${rule.to}`, via });
  }
  return out;
}

function newModuleDependencies(base: Snapshot, head: Snapshot): GateFinding[] {
  const out: GateFinding[] = [];
  for (const [key, edges] of head.modules.pairs) {
    if (base.modules.pairs.has(key)) continue;
    const [from, to] = key.split('\0') as [string, string];
    out.push({ kind: 'new_module_dependency', severity: 'warn', from, to, via: edges.map(ref) });
  }
  return out.sort((a, b) => pairKeyOf(a).localeCompare(pairKeyOf(b)));
}

const pairKeyOf = (f: GateFinding): string => (f.kind === 'new_module_dependency' ? pairKey(f.from, f.to) : '');

/** One location per distinct copy: occurrences overlapping an earlier one in the same unit are the same copy. */
function distinctCopies(locs: WindowLocation[]): WindowLocation[] {
  const kept: WindowLocation[] = [];
  const sorted = [...locs].sort((a, b) => a.unit.localeCompare(b.unit) || a.index - b.index);
  for (const loc of sorted) {
    const last = kept[kept.length - 1];
    if (!last || last.unit !== loc.unit || loc.index - last.index >= WINDOW) kept.push(loc);
  }
  return kept;
}

/**
 * Duplicated windows whose hash is new at head, collapsed into blocks: a run of consecutive new windows
 * is one block, reported once with every place the block's first window occurs.
 */
function newDuplicateBlocks(base: DuplicateIndex, head: DuplicateIndex, maxDups: number): GateFinding[] {
  const out: GateFinding[] = [];
  const isNew = (sha: string | undefined): sha is string => sha !== undefined && !base.occurrences.has(sha);
  const covered = new Map<string, Set<number>>();
  const cover = (unit: string, from: number, length: number): void => {
    const set = covered.get(unit) ?? new Set<number>();
    for (let i = from; i < from + length; i++) set.add(i);
    covered.set(unit, set);
  };
  for (const unit of [...head.byUnit.keys()].sort()) {
    const windows = head.byUnit.get(unit)!;
    for (const start of [...windows.keys()].sort((a, b) => a - b)) {
      const sha = windows.get(start);
      if (!isNew(sha) || covered.get(unit)?.has(start)) continue;
      let length = 1;
      while (isNew(windows.get(start + length))) length++;
      const locs = head.occurrences.get(sha)!;
      for (const loc of locs) cover(loc.unit, loc.index, length);
      const copies = distinctCopies(locs);
      if (copies.length < 2) continue;
      out.push({ kind: 'new_duplicate_block', severity: 'warn', locations: copies.map((l) => `${l.unit}:${l.line}`) });
      if (out.length >= maxDups) return out;
    }
  }
  return out;
}

export function gate(base: Snapshot, head: Snapshot, config: HealthConfig): GateResult {
  const findings = [
    ...metricFindings(base.metrics, head.metrics, config.tolerances),
    ...newCycles(base, head),
    ...forbidden(head, config.forbid),
    ...newModuleDependencies(base, head),
    ...newDuplicateBlocks(base.duplicates, head.duplicates, config.maxDups),
  ];
  const rank: Record<Severity, number> = { fail: 0, warn: 1 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { base: base.metrics, head: head.metrics, findings, passed: !findings.some((f) => f.severity === 'fail') };
}
