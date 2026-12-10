import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeHealth, createBaseline, format, runCodeRot, writeBaseline } from '../src/index.ts';
import { git, scan, tempProject } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const runCli = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

const ROTTEN = `export function load(data: any) {
  try {
    return JSON.parse(data);
  } catch (e) {}
  // ... rest of the code remains the same
}
`;
const CLEAN = `export function add(a: number, b: number): number {
  return a + b;
}
`;

describe('report', () => {
  it('scores clean code at 100 and passes', () => {
    const r = scan({ 'src/add.ts': CLEAN });
    assert.equal(r.health, 100);
    assert.equal(r.passed, true);
    assert.equal(r.filesAnalyzed, 1);
  });

  it('fails on errors and explains why', () => {
    const r = scan({ 'src/load.ts': ROTTEN, 'src/add.ts': CLEAN });
    assert.equal(r.passed, false);
    assert.deepEqual(r.findings.map((f) => f.ruleId).sort(), ['empty-catch', 'no-explicit-any', 'placeholder-code']);
    assert.equal(r.findings[0]!.severity, 'error'); // sorted worst-first
    assert.ok(r.health < 100);
    assert.match(r.failReasons[0]!, /2 findings at or above "error"/);
  });

  it('honours failOn and minScore', () => {
    assert.equal(scan({ 'a.ts': ROTTEN }, { failOn: 'none' }).passed, true);
    const r = scan({ 'a.ts': `export const f = (x: any) => x;\n` }, { failOn: 'none', minScore: 99 });
    assert.equal(r.passed, false);
    assert.match(r.failReasons[0]!, /below the minimum/);
  });

  it('health formula is monotonic and bounded', () => {
    assert.equal(computeHealth(0, 1000).health, 100);
    assert.ok(computeHealth(10, 1000).health > computeHealth(50, 1000).health);
    assert.ok(computeHealth(10_000, 10).health >= 0);
  });

  it('skips node_modules, dist and .d.ts by default', () => {
    const r = scan({ 'node_modules/x/i.ts': ROTTEN, 'dist/i.js': ROTTEN, 'types.d.ts': 'export type X = any;', 'a.ts': CLEAN });
    assert.equal(r.filesAnalyzed, 1);
  });
});

describe('suppressions', () => {
  it('supports next-line, same-line and file-level ignores', () => {
    const code = `// code-rot-ignore-next-line no-explicit-any -- third-party payload
export const a = (x: any) => x;
export const b = (x: any) => x; // code-rot-ignore-line
export const c = (x: any) => x;
`;
    const r = scan({ 'a.ts': code });
    assert.deepEqual(r.findings.map((f) => f.line), [4]);
    const fileLevel = scan({ 'a.ts': `// code-rot-ignore-file no-explicit-any\n${code}` });
    assert.equal(fileLevel.findings.length, 0);
  });

  it('a rule-scoped ignore does not hide other rules', () => {
    const r = scan({ 'a.ts': `// code-rot-ignore-next-line max-params\nexport const a = (x: any) => x;\n` });
    assert.equal(r.findings.length, 1);
  });
});

describe('baseline', () => {
  it('hides accepted findings and still reports new ones, surviving line moves', () => {
    const root = tempProject({ 'a.ts': ROTTEN });
    const first = runCodeRot({ root, baseline: false }).report;
    writeBaseline(path.join(root, '.code-rot-baseline.json'), createBaseline(first.findings));

    const again = runCodeRot({ root }).report;
    assert.equal(again.findings.length, 0);
    assert.equal(again.baselined, first.findings.length);
    assert.equal(again.passed, true);

    // Shift everything down and add a new problem.
    fs.writeFileSync(path.join(root, 'a.ts'), `\n\n${ROTTEN}export function g() { debugger; }\n`);
    const after = runCodeRot({ root }).report;
    assert.deepEqual(after.findings.map((f) => f.ruleId), ['debugger-statement']);
  });
});

describe('git modes', () => {
  it('--staged analyses only staged files but detects duplication against the whole repo', () => {
    const dup = `export function total(items: { price: number; qty: number }[]) {
  let sum = 0;
  for (const item of items) {
    if (item.qty > 0) {
      sum += item.price * item.qty;
    }
  }
  return Math.round(sum * 100) / 100;
}
`;
    const root = tempProject({ 'old.ts': dup + ROTTEN, 'other.ts': ROTTEN });
    git(root, 'init', '-q');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'init');
    fs.writeFileSync(path.join(root, 'new.ts'), dup.replace('total', 'total2'));
    git(root, 'add', 'new.ts');

    const r = runCodeRot({ root, staged: true, baseline: false, config: { rules: { 'duplicate-code': { minTokens: 30 } } } }).report;
    assert.equal(r.filesAnalyzed, 1);
    assert.ok(r.findings.every((f) => f.file === 'new.ts'));
    const d = r.findings.find((f) => f.ruleId === 'duplicate-code');
    assert.ok(d, 'expected duplicate-code finding');
    assert.match(d.message, /old\.ts:/);

    const changed = runCodeRot({ root, changed: true, baseline: false }).report;
    assert.equal(changed.filesAnalyzed, 1);
  });
});

describe('formats', () => {
  const report = scan({ 'src/load.ts': ROTTEN });

  it('llm format is actionable markdown', () => {
    const out = format(report, 'llm');
    assert.match(out, /^# code-rot: FAIL/);
    assert.match(out, /## src\/load\.ts/);
    assert.match(out, /- L\d+ \[error\] empty-catch/);
    assert.match(out, /## How to fix/);
    assert.match(out, /do not add suppression comments/);
  });

  it('github format emits workflow commands', () => {
    assert.match(format(report, 'github'), /^::error file=src\/load\.ts,line=\d+/m);
  });

  it('sarif and json are valid JSON', () => {
    const sarif = JSON.parse(format(report, 'sarif'));
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, report.findings.length);
    assert.equal(JSON.parse(format(report, 'json')).health, report.health);
  });

  it('pretty format has a summary line', () => {
    assert.match(format(report, 'pretty'), /health \d+\/100/);
  });
});

describe('cli', () => {
  it('exits 0 when clean, 1 when rotten, 2 on bad usage', () => {
    const clean = tempProject({ 'a.ts': CLEAN });
    assert.equal(runCli(clean).status, 0);
    const rotten = tempProject({ 'a.ts': ROTTEN });
    const res = runCli(rotten, '--format', 'llm');
    assert.equal(res.status, 1);
    assert.match(res.stdout, /code-rot: FAIL/);
    assert.equal(runCli(rotten, '--format', 'nope').status, 2);
    assert.equal(runCli(rotten, '--fail-on', 'none').status, 0);
  });

  it('refuses paths outside the root and warns when nothing is analysed', () => {
    const rotten = tempProject({ 'a.ts': ROTTEN });
    const elsewhere = tempProject({ 'b.txt': 'not code' });
    const outside = runCli(elsewhere, rotten);
    assert.equal(outside.status, 2);
    assert.match(outside.stderr, /outside the project root.*--root/);
    assert.equal(runCli(elsewhere, '--root', rotten).status, 1);
    const empty = runCli(elsewhere);
    assert.equal(empty.status, 0);
    assert.match(empty.stderr, /no files matched/);
  });

  it('baseline command makes the next run pass', () => {
    const root = tempProject({ 'a.ts': ROTTEN });
    assert.equal(runCli(root, 'baseline').status, 0);
    assert.ok(fs.existsSync(path.join(root, '.code-rot-baseline.json')));
    assert.equal(runCli(root).status, 0);
    assert.equal(runCli(root, '--no-baseline').status, 1);
  });

  it('rejects unknown rules in config', () => {
    const root = tempProject({ 'a.ts': CLEAN, 'code-rot.config.json': JSON.stringify({ rules: { nope: 'off' } }) });
    const res = runCli(root);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Unknown rule "nope"/);
  });

  it('init and install-hook', () => {
    const root = tempProject({ 'a.ts': CLEAN });
    git(root, 'init', '-q');
    assert.equal(runCli(root, 'init').status, 0);
    assert.ok(fs.existsSync(path.join(root, 'code-rot.config.json')));
    assert.equal(runCli(root, 'install-hook').status, 0);
    assert.match(fs.readFileSync(path.join(root, '.git/hooks/pre-commit'), 'utf8'), /code-rot --staged/);
    assert.equal(runCli(root, 'install-hook').status, 2); // refuses to overwrite
  });
});
