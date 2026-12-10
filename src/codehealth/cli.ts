#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadHealthConfig, type HealthConfig } from './config.ts';
import { gate } from './gate.ts';
import { repoRoot, resolveCommit, ToolError, WORKTREE } from './git.ts';
import { history, type HistoryRow } from './history.ts';
import { diagnosticsOf, gateJson, gateLlm, gateText, historySvg, toCsv } from './report.ts';
import { takeSnapshot, type Snapshot, type SnapshotContext } from './snapshot.ts';

const HELP = `ts-codehealth — structural health of a TypeScript codebase over git history

Usage
  ts-codehealth history <repo> [--every 10] [--out health.csv] [--plot health.svg]
                               [--semantic] [--exclude ...] [--depth 1] [--config path]
  ts-codehealth gate <repo> --base <rev> [--head WORKTREE|<rev>] [--json | --llm]
                            [--no-semantic] [--tol-pc 0.01] [--tol-dup 0.005]
                            [--tol-q 0.02] [--tol-mdl 0.05] [--max-dups 10]
                            [--min-units 10] [--require-tests] [--strict-resolution]
                            [--exclude ...] [--depth 1] [--config path]

Exit codes: 0 = pass (warnings allowed), 1 = at least one failing check, 2 = tool error.
`;

/** Above this share of unresolved relative/aliased imports, --strict-resolution treats the run as broken. */
const MAX_UNRESOLVED = 0.02;

const OPTIONS = {
  every: { type: 'string' },
  out: { type: 'string' },
  plot: { type: 'string' },
  semantic: { type: 'boolean' },
  'no-semantic': { type: 'boolean' },
  exclude: { type: 'string', multiple: true },
  depth: { type: 'string' },
  config: { type: 'string' },
  base: { type: 'string' },
  head: { type: 'string' },
  json: { type: 'boolean' },
  llm: { type: 'boolean' },
  'tol-pc': { type: 'string' },
  'tol-dup': { type: 'string' },
  'tol-q': { type: 'string' },
  'tol-mdl': { type: 'string' },
  'max-dups': { type: 'string' },
  'min-units': { type: 'string' },
  'require-tests': { type: 'boolean' },
  'strict-resolution': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

function numberOpt(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ToolError(`--${name} must be a non-negative number`);
  return n;
}

function buildConfig(repo: string, o: Values): HealthConfig {
  const config = loadHealthConfig(repo, o.config);
  config.exclude.push(...(o.exclude ?? []));
  config.depth = numberOpt(o.depth, 'depth') ?? config.depth;
  const t = config.tolerances;
  t.pc = numberOpt(o['tol-pc'], 'tol-pc') ?? t.pc;
  t.dup = numberOpt(o['tol-dup'], 'tol-dup') ?? t.dup;
  t.q = numberOpt(o['tol-q'], 'tol-q') ?? t.q;
  t.mdl = numberOpt(o['tol-mdl'], 'tol-mdl') ?? t.mdl;
  config.maxDups = numberOpt(o['max-dups'], 'max-dups') ?? config.maxDups;
  config.minUnits = numberOpt(o['min-units'], 'min-units') ?? config.minUnits;
  if (o['require-tests']) config.requireTests = true;
  return config;
}

function checkResolution(snap: Snapshot, label: string, strict: boolean): void {
  const r = snap.resolution;
  const errors = [...snap.parseErrors.values()].reduce((a, b) => a + b, 0);
  if (r.failed > 0 || errors > 0) {
    process.stderr.write(
      `${label}: ${r.failed}/${r.attempted} relative/aliased imports unresolved (${(r.share * 100).toFixed(1)}%)` +
        (errors > 0 ? `, ${errors} parse errors in ${snap.parseErrors.size} files` : '') + '\n',
    );
  }
  if (strict && r.share > MAX_UNRESOLVED) {
    const sample = r.failures.slice(0, 5).map((f) => `${f.from}:${f.line} '${f.specifier}'`).join(', ');
    throw new ToolError(`${label}: ${(r.share * 100).toFixed(1)}% of imports failed to resolve (max ${MAX_UNRESOLVED * 100}%): ${sample}`);
  }
}

/** Tell the agent when new test cases were not counted because they touch no production code. */
function noteIgnoredTests(base: Snapshot, head: Snapshot): void {
  const added = head.ignoredTests.length - base.ignoredTests.length;
  if (added <= 0) return;
  const sample = head.ignoredTests.slice(0, 5).map((t) => `${t.file}:${t.line}`).join(', ');
  process.stderr.write(
    `head: ${head.ignoredTests.length} test cases (${added} more than base) reference no production code and are not counted: ${sample}\n`,
  );
}

function runGate(repo: string, o: Values): number {
  if (!o.base) throw new ToolError('gate needs --base <rev>');
  const config = buildConfig(repo, o);
  const ctx: SnapshotContext = { repo, config, semantic: !o['no-semantic'] };
  const headRev = o.head ?? WORKTREE;
  const baseSha = resolveCommit(repo, o.base);
  const headSha = headRev === WORKTREE ? WORKTREE : resolveCommit(repo, headRev);
  const base = takeSnapshot(ctx, baseSha);
  const head = takeSnapshot(ctx, headSha);
  checkResolution(base, `base ${o.base}`, o['strict-resolution'] === true);
  checkResolution(head, `head ${headRev}`, o['strict-resolution'] === true);
  noteIgnoredTests(base, head);
  const result = gate(base, head, config);
  if (o.json) process.stdout.write(gateJson(result, { base: diagnosticsOf(base), head: diagnosticsOf(head) }));
  else if (o.llm) process.stdout.write(gateLlm(result));
  else process.stdout.write(gateText(result));
  return result.passed ? 0 : 1;
}

function progress(row: HistoryRow, i: number, total: number): void {
  process.stderr.write(
    `[${i + 1}/${total}] ${row.commit.slice(0, 10)} commit ${row.n_commits}: units=${row.units} pc=${row.propagation_cost.toFixed(3)} ` +
      `cycles=${row.cycles} dup=${row.duplication.toFixed(3)}\n`,
  );
}

function runHistory(repo: string, o: Values): number {
  const config = buildConfig(repo, o);
  const every = numberOpt(o.every, 'every') ?? 10;
  const rows = history({ repo, config, semantic: o.semantic === true }, { every, onSample: progress });
  const csv = toCsv(rows);
  if (o.out) fs.writeFileSync(path.resolve(o.out), csv);
  else process.stdout.write(csv);
  if (o.plot) fs.writeFileSync(path.resolve(o.plot), historySvg(rows));
  return 0;
}

function main(argv: string[]): number {
  const { values: o, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const [command, repoArg] = positionals;
  if (o.help || !command) {
    process.stdout.write(HELP);
    return command || o.help ? 0 : 2;
  }
  if (command !== 'gate' && command !== 'history') throw new ToolError(`unknown command "${command}"\n\n${HELP}`);
  const repo = repoRoot(path.resolve(repoArg ?? '.'));
  return command === 'gate' ? runGate(repo, o) : runHistory(repo, o);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  // Tool errors (and anything unexpected) exit 2, never 1: CI must tell "bad change" from "broken checker".
  const message = err instanceof ToolError ? err.message : (err as Error).stack ?? String(err);
  process.stderr.write(`ts-codehealth: ${message}\n`);
  process.exitCode = 2;
}
