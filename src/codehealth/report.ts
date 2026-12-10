import type { EdgeRef, GateFinding, GateResult } from './gate.ts';
import { HISTORY_COLUMNS, type HistoryRow } from './history.ts';
import type { Snapshot, SnapshotMetrics } from './snapshot.ts';

const round = (v: number): number => Math.round(v * 1e6) / 1e6;
const roundOrNull = (v: number | null): number | null => (v === null ? null : round(v));

// ---------------------------------------------------------------- CSV

/** Undefined metrics (no tests, a single module) are empty cells, not a made-up number. */
const csvCell = (v: string | number | null): string => {
  if (v === null) return '';
  const s = typeof v === 'number' ? String(round(v)) : v;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: HistoryRow[]): string {
  const lines = [HISTORY_COLUMNS.join(',')];
  for (const r of rows) lines.push(HISTORY_COLUMNS.map((c) => csvCell(r[c])).join(','));
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------- gate: JSON

export interface Diagnostics {
  parse_errors: number;
  unresolved_share: number;
  unresolved: { from: string; specifier: string; line: number }[];
  /** Test cases that reference no production code (not counted in `tests`). */
  tests_ignored: number;
  ignored_tests: { file: string; line: number }[];
}

export function diagnosticsOf(snap: Snapshot): Diagnostics {
  return {
    parse_errors: [...snap.parseErrors.values()].reduce((a, b) => a + b, 0),
    unresolved_share: round(snap.resolution.share),
    unresolved: snap.resolution.failures.slice(0, 20),
    tests_ignored: snap.ignoredTests.length,
    ignored_tests: snap.ignoredTests.slice(0, 20),
  };
}

export function gateJson(result: GateResult, diagnostics: { base: Diagnostics; head: Diagnostics }): string {
  const notChecked = result.notChecked.flatMap((n) => n.metrics.map((metric) => ({ metric, reason: n.reason })));
  return JSON.stringify(
    {
      base: roundMetrics(result.base),
      head: roundMetrics(result.head),
      findings: result.findings,
      passed: result.passed,
      not_checked: notChecked,
      diagnostics,
    },
    null,
    2,
  ) + '\n';
}

// ---------------------------------------------------------------- gate: text / llm

const METRIC_ORDER: (keyof SnapshotMetrics)[] = [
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
];

function roundMetrics(m: SnapshotMetrics): SnapshotMetrics {
  const out = { ...m };
  for (const k of METRIC_ORDER) (out as Record<string, number | null>)[k] = roundOrNull(m[k]);
  return out;
}

function signedDelta(delta: number): string {
  if (delta === 0) return '';
  return delta > 0 ? `+${delta}` : String(delta);
}

export function metricTable(base: SnapshotMetrics, head: SnapshotMetrics): string {
  const rows = METRIC_ORDER.map((m) => {
    const [b, h] = [base[m], head[m]];
    const delta = b === null || h === null ? '' : signedDelta(round(h - b));
    return [m, b === null ? 'n/a' : String(round(b)), h === null ? 'n/a' : String(round(h)), delta];
  });
  const widths = [0, 1, 2, 3].map((i) => Math.max(...[['metric', 'base', 'head', 'Δ'], ...rows].map((r) => r[i]!.length)));
  return [['metric', 'base', 'head', 'Δ'], ...rows]
    .map((r) => r.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join('  '))
    .join('\n');
}

const edgeText = (e: EdgeRef): string => `${e.from}:${e.line} → ${e.to} (${e.kind})`;

export function describeFinding(f: GateFinding): string[] {
  switch (f.kind) {
    case 'metric':
      return [`${f.metric} worsened: ${round(f.base)} → ${round(f.head)}`];
    case 'new_cycle':
      return [`new dependency cycle: ${f.units.join(', ')}`, ...f.edges.map((e) => `  ${edgeText(e)}`)];
    case 'forbidden_dependency':
      return [`forbidden dependency ${f.rule}`, ...f.via.map((e) => `  ${edgeText(e)}`)];
    case 'new_module_dependency':
      return [`new module dependency ${f.from} → ${f.to}`, ...f.via.map((e) => `  ${edgeText(e)}`)];
    case 'new_duplicate_block':
      return [`new duplicated block at ${f.locations.join(', ')}`];
    case 'no_tests':
      return [f.reason === 'all_removed' ? `all tests removed: ${f.base} → 0 counted tests` : 'no tests: --require-tests needs at least one counted test'];
  }
}

const notCheckedLines = (result: GateResult): string[] =>
  result.notChecked.map((n) => `not checked: ${n.metrics.join(', ')} — ${n.reason}`);

export function gateText(result: GateResult): string {
  const out = [metricTable(result.base, result.head), ''];
  for (const f of result.findings) {
    const [first, ...rest] = describeFinding(f);
    out.push(`${f.severity.toUpperCase().padEnd(4)} ${first}`, ...rest);
  }
  out.push(...notCheckedLines(result).map((l) => `NOTE ${l}`));
  out.push('', result.passed ? 'gate: passed' : `gate: FAILED (${result.findings.filter((f) => f.severity === 'fail').length} failing checks)`);
  return out.join('\n') + '\n';
}

const LLM_ADVICE: Record<GateFinding['kind'], string> = {
  metric: 'Reduce the metric back within tolerance by restructuring, not by deleting tests or code that is still needed.',
  new_cycle: 'Break the cycle: move the shared piece into a lower-level module both sides can import, invert the dependency with an interface/callback, or make one side `import type` if only types are needed.',
  forbidden_dependency: 'Remove the import that crosses the forbidden boundary; move the logic to an allowed layer or pass the dependency in from above.',
  new_module_dependency: 'Check that this new cross-module import is intended; prefer depending on the module\'s public entry point, or keep the code inside its own module.',
  new_duplicate_block: 'Extract the duplicated code into one shared function and call it from both places.',
  no_tests: 'Add or restore tests that call the production code and assert on its results. Tests that reference no production code are not counted.',
};

export function gateLlm(result: GateResult): string {
  const fails = result.findings.filter((f) => f.severity === 'fail').length;
  const out = [`# codehealth gate: ${result.passed ? 'PASS' : 'FAIL'} (${fails} failing, ${result.findings.length - fails} warnings)`, ''];
  const notes = notCheckedLines(result);
  if (notes.length > 0) {
    out.push(
      '## Not checked',
      'Nothing to fix here: there is not enough data for these metrics yet, so they are not protecting this change. Do not add files or tests just to enable them.',
      ...notes.map((n) => `- ${n}`),
      '',
    );
  }
  if (result.findings.length === 0) return out.concat('No structural regressions against the base revision.').join('\n') + '\n';
  if (fails > 0) {
    out.push('Fix the failing checks before committing. Do not game a metric by deleting tests or splitting code arbitrarily: the checks pull against each other.', '');
  }
  for (const f of result.findings) {
    const [first, ...rest] = describeFinding(f);
    out.push(`- [${f.severity}] ${first}`, ...rest.map((r) => `  ${r.trim()}`));
  }
  out.push('', '## How to fix');
  for (const kind of new Set(result.findings.map((f) => f.kind))) out.push(`- **${kind}**: ${LLM_ADVICE[kind]}`);
  out.push('', '```', metricTable(result.base, result.head), '```');
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------- SVG

const PANELS: { key: keyof HistoryRow; title: string }[] = [
  { key: 'propagation_cost', title: 'Propagation cost (lower is better)' },
  { key: 'modularity_q', title: 'Modularity Q (higher is better)' },
  { key: 'units_in_cycles', title: 'Units in cycles (lower is better)' },
  { key: 'duplication', title: 'Duplication (lower is better)' },
  { key: 'mdl_per_test', title: 'MDL per test (lower is better)' },
  { key: 'change_entropy', title: 'Change entropy (lower is better)' },
];

const fmt = (v: number): string => (Math.abs(v) >= 1000 ? v.toFixed(0) : String(Math.round(v * 1000) / 1000));
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function panel(rows: HistoryRow[], spec: { key: keyof HistoryRow; title: string }, origin: { x0: number; y0: number }): string {
  const { key, title } = spec;
  const { x0, y0 } = origin;
  const w = 440;
  const h = 200;
  const pad = { l: 56, r: 12, t: 28, b: 30 };
  const xs = rows.map((r) => r.n_commits);
  const [xMin, xMax] = [Math.min(...xs), Math.max(...xs)];
  // Undefined samples (no tests, one module) are left out rather than plotted as zero.
  const pts = rows.flatMap((r) => (r[key] === null ? [] : [{ x: r.n_commits, y: Number(r[key]) }]));
  const ys = pts.map((p) => p.y);
  const [yMin, yMax] = ys.length > 0 ? [Math.min(...ys), Math.max(...ys)] : [0, 0];
  const sx = (x: number) => x0 + pad.l + ((x - xMin) / (xMax - xMin || 1)) * (w - pad.l - pad.r);
  const sy = (y: number) => y0 + h - pad.b - ((y - yMin) / (yMax - yMin || 1)) * (h - pad.t - pad.b);
  const points = pts.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
  const bottom = y0 + h - pad.b;
  return [
    `<text x="${x0 + pad.l}" y="${y0 + 18}" class="title">${esc(title)}</text>`,
    `<line x1="${x0 + pad.l}" y1="${bottom}" x2="${x0 + w - pad.r}" y2="${bottom}" class="axis"/>`,
    `<line x1="${x0 + pad.l}" y1="${y0 + pad.t}" x2="${x0 + pad.l}" y2="${bottom}" class="axis"/>`,
    `<text x="${x0 + pad.l - 6}" y="${sy(yMax) + 4}" class="tick" text-anchor="end">${fmt(yMax)}</text>`,
    `<text x="${x0 + pad.l - 6}" y="${sy(yMin) + 4}" class="tick" text-anchor="end">${fmt(yMin)}</text>`,
    `<text x="${x0 + pad.l}" y="${bottom + 16}" class="tick">${xMin}</text>`,
    `<text x="${x0 + w - pad.r}" y="${bottom + 16}" class="tick" text-anchor="end">${xMax} commits</text>`,
    pts.length === 0 ? `<text x="${x0 + w / 2}" y="${y0 + h / 2}" class="tick" text-anchor="middle">n/a</text>` : `<polyline points="${points}" class="line"/>`,
    ...pts.map((p) => `<circle cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="2.5" class="dot"/>`),
  ].join('\n');
}

/** Six-panel line chart of the history, drawn by hand (no charting dependency). */
export function historySvg(rows: HistoryRow[]): string {
  const body = PANELS.map((p, i) => panel(rows, p, { x0: (i % 2) * 460 + 10, y0: Math.floor(i / 2) * 220 + 10 })).join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 930 680" width="930" height="680" font-family="system-ui, sans-serif">
<style>
  .title { font-size: 13px; font-weight: 600; fill: #222; }
  .tick { font-size: 11px; fill: #666; }
  .axis { stroke: #bbb; stroke-width: 1; }
  .line { fill: none; stroke: #2a6fdb; stroke-width: 2; }
  .dot { fill: #2a6fdb; }
</style>
<rect width="100%" height="100%" fill="#fff"/>
${body}
</svg>
`;
}
