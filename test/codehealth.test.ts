import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, tempProject } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/codehealth/cli.ts', import.meta.url));

function cli(...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

interface GateJson {
  base: Record<string, number | null>;
  head: Record<string, number | null>;
  passed: boolean;
  not_checked: { metric: string; reason: string }[];
  findings: { kind: string; severity: string; [k: string]: unknown }[];
  diagnostics: { head: { parse_errors: number; unresolved_share: number } };
}

/** Filler units keep the graph big enough that one extra edge stays within the 0.01 propagation-cost tolerance. */
const FILLER = Object.fromEntries(
  Array.from({ length: 14 }, (_, i) => [`src/filler/f${i}.ts`, `export const value${i} = ${i};\n`]),
);
const TSCONFIG = JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', strict: true, jsx: 'preserve' }, include: ['src'] });

/** init, write files, commit, tag `base`; then apply `change` to the working tree. */
function scenario(baseFiles: Record<string, string>, change: Record<string, string | null> = {}, filler = true): string {
  const repo = tempProject({ 'tsconfig.json': TSCONFIG, ...(filler ? FILLER : {}), ...baseFiles });
  git(repo, 'init', '-q');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'tag', 'base');
  for (const [rel, content] of Object.entries(change)) {
    const abs = path.join(repo, rel);
    if (content === null) fs.rmSync(abs);
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
  }
  return repo;
}

function gateJson(repo: string, ...extra: string[]): { status: number | null; json: GateJson; stderr: string } {
  const res = cli('gate', repo, '--base', 'base', '--json', '--strict-resolution', ...extra);
  assert.notEqual(res.status, 2, `tool error: ${res.stderr}`);
  return { status: res.status, json: JSON.parse(res.stdout) as GateJson, stderr: res.stderr };
}

const kinds = (j: GateJson) => j.findings.map((f) => f.kind);
const A = `import { b } from './b';\nexport const a = () => b() + 1;\n`;
const B = `export const b = () => 2;\n`;

describe('ts-codehealth gate: acceptance', () => {
  it('1. no change → exit 0, no findings, identical metrics', () => {
    const { status, json } = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B }));
    assert.equal(status, 0);
    assert.deepEqual(json.findings, []);
    assert.deepEqual(json.base, json.head);
  });

  it('2. value import cycle → exit 1, new_cycle with both edges and lines', () => {
    const repo = scenario({ 'src/a.ts': A, 'src/b.ts': B }, { 'src/b.ts': `\nimport { a } from './a';\nexport const b = () => 2;\nexport const c = () => a();\n` });
    const { status, json } = gateJson(repo);
    assert.equal(status, 1);
    const cycle = json.findings.find((f) => f.kind === 'new_cycle')!;
    assert.deepEqual(cycle['units'], ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(cycle['edges'], [
      { from: 'src/a.ts', to: 'src/b.ts', kind: 'value', line: 1 },
      { from: 'src/b.ts', to: 'src/a.ts', kind: 'value', line: 2 },
    ]);
  });

  it('3. one side is `import type` → exit 0, no cycle, edge still counted', () => {
    const repo = scenario({ 'src/a.ts': A, 'src/b.ts': B }, { 'src/b.ts': `import type { a } from './a';\nexport const b = (): number => 2;\nexport type F = typeof a;\n` });
    const { status, json } = gateJson(repo);
    assert.equal(status, 0, JSON.stringify(json.findings));
    assert.equal(json.head['cycles'], 0);
    assert.equal(json.head['edges'], json.base['edges']! + 1);
  });

  it("4. one side is `import('./a')` → exit 0", () => {
    const repo = scenario({ 'src/a.ts': A, 'src/b.ts': B }, { 'src/b.ts': `export const b = () => 2;\nexport const later = () => import('./a');\n` });
    const { status, json } = gateJson(repo);
    assert.equal(status, 0, JSON.stringify(json.findings));
    assert.equal(json.head['cycles'], 0);
  });

  describe('5. cycle through a barrel', () => {
    const files = {
      'src/core/index.ts': `export { Mesh } from './mesh';\n`,
      'src/core/mesh.ts': `export class Mesh {}\n`,
      'src/app/scene.ts': `import { Mesh } from '../core';\nexport class Scene { mesh = new Mesh(); }\n`,
    };
    const change = { 'src/core/mesh.ts': `import { Scene } from '../app/scene';\nexport class Mesh { scene?: Scene; }\n` };

    it('syntactic: new_cycle includes the barrel', () => {
      const { status, json } = gateJson(scenario(files, change), '--no-semantic');
      assert.equal(status, 1);
      const cycle = json.findings.find((f) => f.kind === 'new_cycle')!;
      assert.deepEqual(cycle['units'], ['src/app/scene.ts', 'src/core/index.ts', 'src/core/mesh.ts']);
    });

    it('semantic: the cycle names the declaring files', () => {
      const { status, json } = gateJson(scenario(files, change));
      assert.equal(status, 1);
      const cycle = json.findings.find((f) => f.kind === 'new_cycle')!;
      const edges = cycle['edges'] as { from: string; to: string }[];
      assert.ok(edges.some((e) => e.from === 'src/app/scene.ts' && e.to === 'src/core/mesh.ts'), JSON.stringify(edges));
      assert.ok(edges.some((e) => e.from === 'src/core/mesh.ts' && e.to === 'src/app/scene.ts'));
    });
  });

  it('6. tsconfig `paths` alias resolves to the real file', () => {
    const tsconfig = JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', paths: { '@core/*': ['./src/core/*'] } }, include: ['src'] });
    const repo = scenario(
      { 'tsconfig.json': tsconfig, 'src/core/clock.ts': `export const now = () => Date.now();\n`, 'src/app/main.ts': `export const x = 1;\n` },
      { 'src/app/main.ts': `import { now } from '@core/clock';\nexport const x = now();\n` },
    );
    const { json } = gateJson(repo);
    const dep = json.findings.find((f) => f.kind === 'new_module_dependency')!;
    assert.deepEqual([dep['from'], dep['to']], ['app', 'core']);
    assert.deepEqual(dep['via'], [{ from: 'src/app/main.ts', to: 'src/core/clock.ts', kind: 'value', line: 1 }]);
  });

  it('7. monorepo: import by package name; modules are package names', () => {
    const repo = tempProject({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/a/package.json': JSON.stringify({ name: '@acme/a' }),
      'packages/a/src/main.ts': `export const x = 1;\n`,
      'packages/b/package.json': JSON.stringify({ name: '@acme/b', main: 'dist/index.js' }),
      'packages/b/src/index.ts': `export const y = 2;\n`,
    });
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'tag', 'base');
    fs.writeFileSync(path.join(repo, 'packages/a/src/main.ts'), `import { y } from '@acme/b';\nexport const x = y;\n`);
    const { json } = gateJson(repo);
    const dep = json.findings.find((f) => f.kind === 'new_module_dependency')!;
    assert.deepEqual([dep['from'], dep['to']], ['@acme/a', '@acme/b']);
    assert.deepEqual(dep['via'], [{ from: 'packages/a/src/main.ts', to: 'packages/b/src/index.ts', kind: 'value', line: 1 }]);
  });

  it('8. a 40-line function copied with renamed variables → new_duplicate_block, duplication rises', () => {
    const fn = (n: string) =>
      `export function ${n}(rows: { id: number; qty: number; price: number; tags: string[] }[]) {\n` +
      Array.from({ length: 19 }, (_, i) => `  const ${n}V${i} = rows.filter((r) => r.qty > ${i}).map((r) => r.price * ${i + 1});\n  if (${n}V${i}.length > ${i}) console.info('${n}', ${n}V${i}[0]);`).join('\n') +
      `\n}\n`;
    const repo = scenario({ 'src/report/a.ts': fn('alpha') }, { 'src/report/b.ts': fn('beta') });
    const { json } = gateJson(repo);
    const dup = json.findings.find((f) => f.kind === 'new_duplicate_block');
    assert.ok(dup, JSON.stringify(kinds(json)));
    const files = (dup['locations'] as string[]).map((l) => l.split(':')[0]);
    assert.deepEqual([...new Set(files)].sort(), ['src/report/a.ts', 'src/report/b.ts']);
    assert.ok(json.head['duplication']! > json.base['duplication']!);
  });

  it('9. forbid "ui -> db" → exit 1, forbidden_dependency', () => {
    const config = JSON.stringify({ modules: { 'src/ui/**': 'ui', 'src/db/**': 'db' }, forbid: ['ui -> db'] });
    const repo = scenario(
      { 'codehealth.config.json': config, 'src/db/query.ts': `export const q = () => [];\n`, 'src/ui/list.tsx': `export const List = () => <ul />;\n` },
      { 'src/ui/list.tsx': `import { q } from '../db/query';\nexport const List = () => <ul>{q().length}</ul>;\n` },
    );
    const { status, json } = gateJson(repo);
    assert.equal(status, 1);
    const f = json.findings.find((x) => x.kind === 'forbidden_dependency')!;
    assert.equal(f['rule'], 'ui !-> db');
    assert.deepEqual(f['via'], [{ from: 'src/ui/list.tsx', to: 'src/db/query.ts', kind: 'value', line: 1 }]);
  });

  it('10. node_modules imports and dist/ edits add no edges, units or findings', () => {
    const repo = scenario(
      { 'src/a.ts': A, 'src/b.ts': B, 'dist/bundle.js': `export const old = 1;\n` },
      { 'src/b.ts': `import _ from 'lodash';\nimport React from 'react';\nexport const b = () => _.identity(2) + String(React).length;\n`, 'dist/bundle.js': `import './x.js';\nexport const nu = 2;\n` },
    );
    const { status, json } = gateJson(repo);
    assert.equal(status, 0);
    assert.deepEqual(json.findings, []);
    assert.equal(json.head['units'], json.base['units']);
    assert.equal(json.head['edges'], json.base['edges']);
  });

  it('11. templates, regexes and JSX tokenise; identical TSX files are duplicates', () => {
    const tsx = `export function Card({ title, items }: { title: string; items: string[] }) {
  const re = /^[a-z]+\\d*$/gi;
  const label = \`\${title}: \${items.length} items (\${items.filter((i) => re.test(i)).length} valid)\`;
  return (
    <section className="card">
      <h2>{label}</h2>
      <ul>{items.map((i) => <li key={i}>{i.toUpperCase()}</li>)}</ul>
    </section>
  );
}
`;
    const repo = scenario({}, { 'src/ui/one/card.tsx': tsx, 'src/ui/two/card.tsx': tsx });
    const { json } = gateJson(repo);
    assert.equal(json.diagnostics.head.parse_errors, 0);
    assert.ok(kinds(json).includes('new_duplicate_block'), JSON.stringify(kinds(json)));
  });

  it('12. --head WORKTREE includes uncommitted and untracked files', () => {
    const repo = scenario({ 'src/a.ts': `export const a = 1;\n`, 'src/b.ts': B }, {
      'src/a.ts': `import { c } from './c';\nexport const a = c;\n`,
      'src/c.ts': `export const c = 3;\n`,
    });
    const { json } = gateJson(repo, '--head', 'WORKTREE');
    assert.equal(json.head['units'], json.base['units']! + 1);
    assert.equal(json.head['edges'], json.base['edges']! + 1);
  });

  it('13. a --base that does not exist → exit 2 with an error on stderr', () => {
    const repo = scenario({ 'src/a.ts': A, 'src/b.ts': B });
    const res = cli('gate', repo, '--base', 'no-such-ref', '--json');
    assert.equal(res.status, 2);
    assert.match(res.stderr, /unknown revision: no-such-ref/);
    assert.equal(res.stdout, '');
  });
});

describe('ts-codehealth history: acceptance', () => {
  it('14. 30 commits, --every 10 → rows for commits 1, 11, 21, 30 in the exact column order', () => {
    const repo = tempProject({ 'tsconfig.json': TSCONFIG });
    git(repo, 'init', '-q');
    for (let i = 1; i <= 30; i++) {
      const imp = i > 1 ? `import { v${i - 1} } from './m${i - 1}';\n` : '';
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, `src/m${i}.ts`), `${imp}export const v${i} = ${i > 1 ? `v${i - 1} + ` : ''}1;\n`);
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', `c${i}`);
    }
    const svg = path.join(repo, 'health.svg');
    const res = cli('history', repo, '--every', '10', '--plot', svg);
    assert.equal(res.status, 0, res.stderr);
    const [header, ...rows] = res.stdout.trim().split('\n');
    assert.equal(
      header,
      'commit,date,n_commits,units,edges,propagation_cost,cycles,units_in_cycles,modularity_q,cross_module_edges,mdl_bytes,tests,mdl_per_test,duplication,change_entropy,modules_per_commit',
    );
    assert.deepEqual(rows.map((r) => Number(r.split(',')[2])), [1, 11, 21, 30]);
    assert.deepEqual(rows.map((r) => Number(r.split(',')[3])), [1, 11, 21, 30]); // units
    assert.equal(res.stderr.trim().split('\n').length, 4); // one progress line per sample
    assert.match(fs.readFileSync(svg, 'utf8'), /^<svg[^>]*>[\s\S]*Propagation cost[\s\S]*Change entropy/);
  });
});

describe('ts-codehealth gate: not enough data', () => {
  const C = `export const c = () => 3;\n`;
  const SPLIT = { 'src/x/a.ts': A, 'src/x/b.ts': B, 'src/y/c.ts': C };
  const notChecked = (j: GateJson) => j.not_checked.map((n) => n.metric).sort();

  it('a tiny repo skips propagation cost and modularity instead of failing on one new import', () => {
    const change = { 'src/y/c.ts': `import { b } from '../x/b';\nexport const c = () => b() + 3;\n` };
    const repo = scenario(SPLIT, change, false);
    const { status, json } = gateJson(repo);
    assert.equal(status, 0);
    assert.deepEqual(notChecked(json), ['mdl_per_test', 'modularity_q', 'propagation_cost']);
    assert.match(json.not_checked[0]!.reason, /only 3 files \(minimum 10\)/);
    // Without the minimum, the same one-line change fails: it moves propagation cost by 1/9.
    const strict = gateJson(repo, '--min-units', '0');
    assert.equal(strict.status, 1);
    assert.ok(strict.json.findings.some((f) => f.kind === 'metric' && f['metric'] === 'propagation_cost'));
  });

  it('reports undefined metrics as null, not as a number', () => {
    const { json } = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B }, {}, false));
    assert.equal(json.head.mdl_per_test, null);
    assert.equal(json.head.tests, 0);
    assert.equal(json.head.modularity_q, null);
    assert.deepEqual(notChecked(json), ['mdl_per_test', 'modularity_q', 'propagation_cost']);
  });

  it('no tests on either side is a note; removing every test is a fail', () => {
    const TEST = `import { it } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { b } from './b';\nit('b', () => assert.equal(b(), 2));\n`;
    const none = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B }, { 'src/a.ts': A + '// edit\n' }));
    assert.equal(none.status, 0, JSON.stringify(none.json.findings));
    assert.deepEqual(notChecked(none.json), ['mdl_per_test']);
    assert.match(none.json.not_checked[0]!.reason, /no tests/);

    const removed = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B, 'src/b.test.ts': TEST }, { 'src/b.test.ts': null }));
    assert.equal(removed.status, 1);
    assert.deepEqual(removed.json.findings.filter((f) => f.kind === 'no_tests').map((f) => f['reason']), ['all_removed']);

    const added = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B }, { 'src/b.test.ts': TEST }));
    assert.equal(added.status, 0, JSON.stringify(added.json.findings));
    assert.match(added.json.not_checked.find((n) => n.metric === 'mdl_per_test')!.reason, /base has no tests/);
  });

  it('--require-tests fails a repo with no tests', () => {
    const { status, json } = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B }), '--require-tests');
    assert.equal(status, 1);
    assert.deepEqual(json.findings.map((f) => f['reason']), ['required']);
  });

  it('history leaves undefined metrics as empty CSV cells', () => {
    const repo = scenario({ 'src/a.ts': A, 'src/b.ts': B });
    const out = path.join(repo, '..', `${path.basename(repo)}.csv`);
    assert.equal(cli('history', repo, '--out', out).status, 0);
    const [header, row] = fs.readFileSync(out, 'utf8').trim().split('\n');
    const cell = (name: string) => row!.split(',')[header!.split(',').indexOf(name)];
    assert.equal(cell('mdl_per_test'), '');
    assert.equal(cell('tests'), '0');
  });
});

describe('ts-codehealth gate: tests stay out of the structure metrics', () => {
  const TEST = `import { it } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { b } from '../src/b';\nit('b', () => assert.equal(b(), 2));\n`;

  it("adding a repo's first test in test/ passes, with no module warning", () => {
    const { status, json } = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B }, { 'test/b.test.ts': TEST }));
    assert.equal(status, 0, JSON.stringify(json.findings));
    assert.deepEqual(json.findings, []);
    assert.equal(json.head.tests, 1);
    assert.equal(json.head.modularity_q, json.base.modularity_q);
  });

  it('counting tests in the structure is still available, and then the first test moves modularity', () => {
    const config = JSON.stringify({ excludeTestsFromStructure: false });
    const { status, json } = gateJson(scenario({ 'src/a.ts': A, 'src/b.ts': B, 'codehealth.config.json': config }, { 'test/b.test.ts': TEST }));
    assert.equal(status, 1);
    assert.deepEqual(kinds(json).sort(), ['metric', 'new_module_dependency']);
  });
});
