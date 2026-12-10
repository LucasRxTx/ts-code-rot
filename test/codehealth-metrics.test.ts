import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { tokenize } from '../src/codehealth/frontend/ts6/syntax.ts';
import { testCases } from '../src/shared/test-calls.ts';
import { moduleResolver } from '../src/codehealth/graph.ts';
import { sampleIndices } from '../src/codehealth/history.ts';
import { changeEntropy, modulesPerCommit } from '../src/codehealth/metrics/change.ts';
import { duplicationShare, findDuplicates } from '../src/codehealth/metrics/redundancy.ts';
import { crossModuleEdges, cyclesOf, modularity, propagationCost, stronglyConnected } from '../src/codehealth/metrics/structure.ts';

const e = (from: string, to: string) => ({ from, to });
const sf = (code: string, name = 'a.tsx') => ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

describe('structure metrics', () => {
  it('a 3-node chain has propagation cost 6/9', () => {
    assert.equal(propagationCost(['a', 'b', 'c'], [e('a', 'b'), e('b', 'c')]), 6 / 9);
  });

  it('two disconnected 2-cycles give 2 SCCs', () => {
    const comps = cyclesOf(['a', 'b', 'c', 'd'], [e('a', 'b'), e('b', 'a'), e('c', 'd'), e('d', 'c')]);
    assert.deepEqual(comps, [['a', 'b'], ['c', 'd']]);
    assert.equal(stronglyConnected(['a', 'b', 'c'], [e('a', 'b')]).length, 3);
  });

  it('Tarjan handles long chains without recursion limits', () => {
    const nodes = Array.from({ length: 20000 }, (_, i) => `n${i}`);
    const edges = nodes.slice(1).map((n, i) => e(nodes[i]!, n));
    edges.push(e(nodes[nodes.length - 1]!, nodes[0]!));
    assert.equal(cyclesOf(nodes, edges)[0]!.length, 20000);
  });

  it('a graph whose units all sit in one module has Q = 0', () => {
    assert.equal(modularity(['a', 'b', 'c'], [e('a', 'b'), e('b', 'c')], () => 'one'), 0);
  });

  it('two dense modules joined by one edge have high Q', () => {
    const mod = (n: string) => n[0]!;
    const edges = [e('a1', 'a2'), e('a2', 'a3'), e('a3', 'a1'), e('b1', 'b2'), e('b2', 'b3'), e('b3', 'b1'), e('a1', 'b1')];
    const q = modularity(['a1', 'a2', 'a3', 'b1', 'b2', 'b3'], edges, mod);
    assert.ok(Math.abs(q - (2 * (3 / 7 - (7 / 14) ** 2))) < 1e-12);
    assert.equal(crossModuleEdges(edges, mod), 1);
  });
});

describe('change metrics', () => {
  it('entropy is 0 for one unit and 1 for an even spread', () => {
    assert.equal(changeEntropy(new Map([['a', 5]])), 0);
    assert.equal(changeEntropy(new Map([['a', 2], ['b', 2], ['c', 2], ['d', 2]])), 1);
    assert.ok(changeEntropy(new Map([['a', 9], ['b', 1]])) < 0.5);
  });

  it('modules per commit', () => {
    assert.equal(modulesPerCommit([['src/a/x.ts', 'src/b/y.ts'], ['src/a/z.ts']], (f) => f.split('/')[1]!), 1.5);
  });

  it('samples every Nth commit and always the last', () => {
    assert.deepEqual(sampleIndices(30, 10), [0, 10, 20, 29]);
    assert.deepEqual(sampleIndices(21, 10), [0, 10, 20]);
    assert.deepEqual(sampleIndices(0, 10), []);
  });
});

describe('modules', () => {
  it('follows map, then package, then prefix + depth', () => {
    const mod = moduleResolver({
      modules: { 'src/legacy/**': 'legacy' },
      prefixes: ['src/', 'packages/*/src/'],
      depth: 1,
      packages: [{ name: '@acme/ui', dir: 'packages/ui' }],
    });
    assert.equal(mod('src/legacy/x.ts'), 'legacy');
    assert.equal(mod('packages/ui/src/button.tsx'), '@acme/ui');
    assert.equal(mod('src/core/clock.ts'), 'core');
    assert.equal(mod('src/index.ts'), 'src');
    assert.equal(mod('scripts/build.ts'), 'scripts');
    assert.equal(mod('index.ts'), '.');
  });
});

describe('tokens and tests', () => {
  it('normalises names and literals, drops imports and comments', () => {
    const toks = tokenize(sf(`import { x } from './x';\n// comment\nconst a = \`t\${b}\` + /re+/g.source + 1n + "s";\n`, 'a.ts'));
    assert.deepEqual(toks.map((t) => t.t).join(' '), 'const I = S I S + R . I + N + S ;');
    assert.ok(toks.every((t) => t.line === 3));
  });

  it('tokenises JSX', () => {
    const toks = tokenize(sf(`export const C = () => <div className="x">Hello {name}</div>;`));
    assert.ok(toks.some((t) => t.t === 'S'));
    assert.ok(toks.filter((t) => t.t === 'I').length >= 4);
  });

  it('counts test cases from the AST', () => {
    const code = `
import { test as nodeTest } from 'node:test';
describe('x', () => {
  it('a', () => {});
  test('b', () => {});
  it.only('c', () => {});
  test.concurrent('d', async () => {});
  it.each([[1], [2], [3]])('e %i', () => {});
  test.each\`a\${1}\`('f', () => {});
  it.skip('skipped', () => {});
  test.todo('later');
  test.describe('group', () => {});
});
Deno.test('g', () => {});
const re = /x/; re.test('y');
`;
    assert.equal(testCases(sf(code, 'a.ts')).length, 7);
  });
});

describe('duplication', () => {
  const toks = (s: string) => s.split(' ').map((t, i) => ({ t, line: i + 1 }));
  const block = Array.from({ length: 30 }, (_, i) => `t${i % 7} x${i % 3}`).join(' ');

  it('finds cross-unit windows and computes covered share', () => {
    const tokens = new Map([
      ['a.ts', toks(block)],
      ['b.ts', toks(block)],
      ['c.ts', toks(Array.from({ length: 60 }, (_, i) => `u${i}`).join(' '))],
    ]);
    const dups = findDuplicates(tokens, 20);
    assert.ok(dups.occurrences.size > 0);
    assert.equal(duplicationShare(tokens, dups, 20), 120 / 180);
  });

  it('ignores a window that only overlaps itself', () => {
    const tokens = new Map([['a.ts', toks(Array.from({ length: 30 }, (_, i) => `u${i}`).join(' '))]]);
    assert.equal(findDuplicates(tokens, 20).occurrences.size, 0);
  });
});
