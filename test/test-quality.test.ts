import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Ts6Frontend } from '../src/codehealth/index.ts';
import { isTestPath } from '../src/shared/test-calls.ts';
import { isGenerated } from '../src/shared/generated.ts';
import { only, scan, tempProject } from './helpers.ts';

/** Load an in-memory snapshot and return counted / ignored test cases per unit. */
function reach(files: Record<string, string>): Record<string, { counted: number; ignored: number[] }> {
  const fe = new Ts6Frontend(tempProject({}));
  fe.load(new Map(Object.entries(files)), { semantic: false, isExcluded: () => false, isTestFile: isTestPath });
  return Object.fromEntries(fe.units().map((u) => [u, { counted: fe.testCount(u), ignored: fe.ignoredTests(u) }]));
}

const PROD = { 'src/math.ts': 'export function add(a: number, b: number) { return a + b; }\n' };

describe('ts-codehealth counts only tests that reach production code', () => {
  it('ignores padding that references nothing from production', () => {
    const r = reach({
      ...PROD,
      'test/math.test.ts': `import { it } from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/math.ts';
it('adds', () => { assert.equal(add(1, 2), 3); });
it('pad 1', () => { assert.equal(1, 1); });
it('pad 2', () => { const x = [1, 2]; assert.equal(x.length, 2); });
`,
    });
    assert.deepEqual(r['test/math.test.ts'], { counted: 1, ignored: [5, 6] });
  });

  it('follows local derivations, helpers that reach production, and renamed or dynamic imports', () => {
    const r = reach({
      ...PROD,
      'test/support.ts': "import { add } from '../src/math.ts';\nexport const sum = (xs: number[]) => xs.reduce(add, 0);\n",
      'test/math.test.ts': `import { it } from 'node:test';
import assert from 'node:assert/strict';
import { add as plus } from '../src/math.ts';
import { sum } from './support.ts';
const result = plus(2, 2);
function twice(n: number) { return plus(n, n); }
it('derived value', () => { assert.equal(result, 4); });
it('local helper', () => { assert.equal(twice(3), 6); });
it('support helper', () => { assert.equal(sum([1, 2]), 3); });
it('dynamic import', async () => { const m = await import('../src/math.ts'); assert.equal(m.add(1, 1), 2); });
let n = 0;
async function fresh() { await import('../src/math.ts?v=' + ++n); }
it('cache-busted import', async () => { await fresh(); assert.ok(globalThis); });
it('pattern import', async () => { await import('../locales/' + n); assert.ok(n); });
`,
    });
    assert.deepEqual(r['test/math.test.ts'], { counted: 5, ignored: [14] });
  });

  it('does not credit test-only helpers or type-only imports', () => {
    const r = reach({
      ...PROD,
      'src/types.ts': 'export interface Point { x: number }\n',
      'test/fixtures.ts': 'export const ONE = 1;\n',
      'test/a.test.ts': `import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ONE } from './fixtures.ts';
import type { Point } from '../src/types.ts';
it('fixture only', () => { assert.equal(ONE, 1); });
it('type only', () => { const p: Point = { x: 1 }; assert.equal(p.x, 1); });
`,
    });
    assert.deepEqual(r['test/a.test.ts'], { counted: 0, ignored: [5, 6] });
  });

  it('counts tests that live inside production files', () => {
    const r = reach({
      'src/sq.ts': "export const sq = (n: number) => n * n;\nif (import.meta.vitest) { const { it, expect } = import.meta.vitest; it('sq', () => expect(sq(3)).toBe(9)); }\n",
    });
    assert.equal(r['src/sq.ts']!.counted, 1);
  });
});

describe('hollow-test', () => {
  const header = "import { it, test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.ts';\n";

  it('flags assertions that cannot fail', () => {
    const f = only(
      'hollow-test',
      `${header}it('a', () => { assert.equal(1, 1); });
it('b', () => { assert.ok(true); });
it('c', () => { expect(true).toBe(true); });
it('d', () => { const x = add(1, 2); assert.equal(x, x); });
it('e', () => { assert.deepEqual({ a: 1 }, { a: 1 }); });
it('f', () => { expect(add(1, 2)).toBe(add(1, 2)); });
`,
      {},
      'a.test.ts',
    );
    assert.equal(f.length, 6);
    assert.ok(f.every((x) => x.severity === 'error' && /can't fail/.test(x.message)));
  });

  it('warns on tests without assertions', () => {
    const f = only('hollow-test', `${header}it('runs', () => { add(1, 2); });\n`, {}, 'a.test.ts');
    assert.equal(f.length, 1);
    assert.equal(f[0]!.severity, 'warning');
    assert.match(f[0]!.message, /no assertions/);
  });

  it('accepts real assertions, context assertions, throws, and asserting helpers', () => {
    const f = only(
      'hollow-test',
      `${header}async function load(opts: { a: number }) { if (opts.a < 0) throw new Error('bad'); return add(opts.a, 1); }
it('membership', () => { expect(['open', 'closed']).toContain(String(add(1, 1))); });
it('helper with constant arg', async () => { await load({ a: 1 }); });
function expectSum(a: number, b: number, want: number) { assert.equal(add(a, b), want); }
function checkAll() { expectSum(1, 1, 2); }
it('plain', () => { assert.equal(add(1, 2), 3); });
it('expect', () => { expect(add(1, 2)).toBe(3); });
test('context', (t) => { t.assert.equal(add(1, 1), 2); });
it('throws', () => { if (add(1, 1) !== 2) throw new Error('bad'); });
it('helper', () => { expectSum(2, 2, 4); });
it('nested helper', () => { checkAll(); });
it('custom', () => { mySnapshot(add(1, 1)); });
it.skip('skipped', () => {});
`,
      { assertionFunctions: ['mySnapshot'] },
      'a.test.ts',
    );
    assert.deepEqual(f, []);
  });
});

describe('generated files', () => {
  it('are skipped by code-rot', () => {
    const rotten = 'export function f(x: any) { try { return x; } catch {} }\n';
    const gen = `// Code generated by protoc-gen-ts_proto. DO NOT EDIT.\n${rotten}`;
    const meta = `/* eslint-disable */\n// @generated by protoc-gen-es\n${rotten}`;
    const report = scan({ 'gen/a.ts': gen, 'gen/b.ts': meta, 'src/c.ts': rotten });
    assert.equal(report.filesAnalyzed, 1);
    assert.ok(report.findings.every((f) => f.file === 'src/c.ts'));
  });

  it('only count as generated when the marker is a header comment', () => {
    assert.equal(isGenerated("const s = '@generated';\n"), false);
    assert.equal(isGenerated('// This is not generated code, edit freely.\n'), false);
    assert.equal(isGenerated(' * @generated\n'), true);
  });
});
