import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { only } from './helpers.ts';

const ids = (fs: { ruleId: string }[]) => fs.map((f) => f.ruleId);

describe('placeholder-code', () => {
  it('flags LLM elision comments', () => {
    const code = `
export function a() {
  // ... rest of the code remains the same
  return 1;
}
export class B {
  // ... existing methods ...
  /* implementation goes here */
  m() {}
}
// In a real application, you would validate this
`;
    const f = only('placeholder-code', code);
    assert.equal(f.length, 4);
    assert.ok(f.every((x) => x.severity === 'error'));
  });

  it('flags not-implemented stubs', () => {
    const f = only('placeholder-code', `export function a(): number { throw new Error('Not implemented'); }`);
    assert.equal(f.length, 1);
    assert.match(f[0]!.message, /Stub implementation/);
  });

  it('ignores ordinary comments and strings', () => {
    const code = `
// Compute the rest of the payload after the header.
const s = "// ... rest of the code";
export const x = s.length; // existing customers keep their plan
throw new Error('Invalid input');
`;
    assert.deepEqual(only('placeholder-code', code), []);
  });
});

describe('empty-catch', () => {
  it('flags empty catch and swallowing .catch()', () => {
    const code = `
try { run(); } catch (e) {}
promise.catch(() => {});
promise.catch(() => undefined);
declare const promise: Promise<void>; declare function run(): void;
`;
    assert.deepEqual(ids(only('empty-catch', code)), ['empty-catch', 'empty-catch', 'empty-catch']);
  });

  it('allows a commented catch by default, but not when configured strictly', () => {
    const code = `try { run(); } catch { /* best effort cleanup */ }\ndeclare function run(): void;`;
    assert.equal(only('empty-catch', code).length, 0);
    assert.equal(only('empty-catch', code, { allowWithComment: false }).length, 1);
  });

  it('does not flag handled errors', () => {
    const code = `try { run(); } catch (e) { report(e); }\np.catch((e) => report(e));\ndeclare const p: Promise<void>; declare function run(): void; declare function report(e: unknown): void;`;
    assert.equal(only('empty-catch', code).length, 0);
  });
});

describe('type safety', () => {
  it('no-explicit-any flags annotations but not casts', () => {
    const f = only('no-explicit-any', `export function f(a: any): any[] { return [a as any]; }`);
    assert.equal(f.length, 2);
  });

  it('unsafe-cast flags `as any` and double casts', () => {
    const f = only('unsafe-cast', `declare const v: string; export const a = v as any; export const b = v as unknown as number; export const c = v as const;`);
    assert.equal(f.length, 2);
    assert.match(f[1]!.message, /Double cast/);
  });

  it('ts-suppression requires justification', () => {
    const code = `
// @ts-ignore
export const a: number = 'x';
// @ts-expect-error
export const b: number = 'x';
// @ts-expect-error legacy API returns a string here
export const c: number = 'x';
/* eslint-disable */
// eslint-disable-next-line no-console -- CLI output
console.log(1);
`;
    const f = only('ts-suppression', code);
    assert.equal(f.length, 3);
    assert.deepEqual(f.map((x) => x.line), [2, 4, 8]);
  });

  it('non-null-assertion is info', () => {
    const f = only('non-null-assertion', `declare const m: Map<string, number>; export const v = m.get('a')!;`);
    assert.equal(f.length, 1);
    assert.equal(f[0]!.severity, 'info');
  });
});

describe('function metrics', () => {
  const branches = (n: number) => Array.from({ length: n }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');

  it('complexity counts branches and escalates far over the limit', () => {
    assert.equal(only('complexity', `export function f(x: number) {\n${branches(9)}\n  return -1;\n}`).length, 0);
    const over = only('complexity', `export function f(x: number) {\n${branches(10)}\n  return -1;\n}`);
    assert.equal(over.length, 1);
    assert.match(over[0]!.message, /complexity 11/);
    assert.equal(over[0]!.severity, 'warning');
    const way = only('complexity', `export function f(x: number) {\n${branches(25)}\n  return -1;\n}`);
    assert.equal(way[0]!.severity, 'error');
  });

  it('complexity counts logical operators and does not leak into nested functions', () => {
    const code = `export function outer(a: boolean, b: boolean) {
  const inner = () => { if (a) {} if (b) {} if (a && b) {} if (a || b) {} if (a ?? b) {} };
  return inner;
}`;
    assert.equal(only('complexity', code, { max: 5 }).length, 1); // inner: 1 + 5 ifs + 3 ops = 9
    assert.match(only('complexity', code, { max: 5 })[0]!.message, /'inner'/);
  });

  it('max-nesting ignores else-if chains', () => {
    const elseIf = `export function f(x: number) { if (x===1) {} else if (x===2) {} else if (x===3) {} else if (x===4) {} else if (x===5) {} }`;
    assert.equal(only('max-nesting', elseIf, { max: 1 }).length, 0);
    const deep = `export function f(xs: number[][]) { for (const a of xs) { for (const b of a) { if (b) { while (b > 1) { if (b) { return; } } } } } }`;
    const f = only('max-nesting', deep);
    assert.equal(f.length, 1);
    assert.match(f[0]!.message, /5 levels/);
  });

  it('function-length and max-params', () => {
    const body = Array.from({ length: 70 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    assert.equal(only('function-length', `export function f() {\n${body}\n}`).length, 1);
    assert.equal(only('max-params', `export function f(a: 1, b: 2, c: 3, d: 4, e: 5) {}`).length, 1);
    assert.equal(only('max-params', `export function f(this: Window, a: 1, b: 2, c: 3, d: 4) {}`).length, 0);
  });
});

describe('comments', () => {
  it('commented-out-code finds code blocks but not prose or JSDoc examples', () => {
    const code = `
// const old = compute(a, b);
// if (old > 3) {
//   return old;
// }
export const x = 1;

// We return early here if the user is missing, because
// the caller already handles that case.
export const y = 2;

/**
 * @example
 * const v = f(1);
 * if (v) { run(); }
 */
export function f(n: number) { return n; }
`;
    const f = only('commented-out-code', code);
    assert.equal(f.length, 1);
    assert.equal(f[0]!.line, 2);
  });

  it('todo-comment', () => {
    const f = only('todo-comment', `// TODO: handle retries\nexport const a = 1; // FIXME later\nexport const todoList = [];`);
    assert.equal(f.length, 2);
  });
});

describe('misc rules', () => {
  it('unreachable-code ignores hoisted declarations', () => {
    const code = `export function f() {
  return g();
  function g() { return 1; }
}
export function h(x: number) {
  if (x) { throw new Error('x'); console.error('never'); }
  switch (x) { case 1: return 1; x++; }
  return 0;
}`;
    const f = only('unreachable-code', code);
    assert.deepEqual(f.map((x) => x.line), [6, 7]);
  });

  it('nested-ternary reports the outermost only', () => {
    const f = only('nested-ternary', `declare const a: number; export const s = a > 2 ? 'big' : a > 1 ? 'mid' : a > 0 ? 'small' : 'none';`);
    assert.equal(f.length, 1);
  });

  it('console-statement respects the allow list', () => {
    const code = `console.log(1); console.debug(2); console.error(3); console.warn(4);`;
    assert.equal(only('console-statement', code).length, 2);
    assert.equal(only('console-statement', code, { allow: [] }).length, 4);
  });

  it('debugger-statement and file-length', () => {
    assert.equal(only('debugger-statement', `export function f() { debugger; }`).length, 1);
    const long = Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    assert.equal(only('file-length', long, { max: 20 }).length, 1);
  });
});

describe('duplicate-code', () => {
  const block = (name: string) => `export function ${name}(items: { price: number; qty: number; taxable: boolean }[]) {
  let total = 0;
  for (const item of items) {
    const line = item.price * item.qty;
    if (item.taxable) {
      total += line * 1.2;
    } else {
      total += line;
    }
  }
  return Math.round(total * 100) / 100;
}
`;

  it('finds copies across files and within a file', () => {
    const f = only('duplicate-code', block('a') + '\n' + block('b'), { minTokens: 40 });
    assert.equal(f.length, 2);
    assert.match(f[0]!.message, /duplicated at line/);
  });

  it('does not flag structurally similar code with different identifiers by default', () => {
    const renamed = block('b').replace(/total/g, 'sum').replace(/item/g, 'row');
    assert.equal(only('duplicate-code', block('a') + '\n' + renamed, { minTokens: 40 }).length, 0);
    assert.equal(only('duplicate-code', block('a') + '\n' + renamed, { minTokens: 40, normalizeIdentifiers: true }).length, 2);
  });
});

describe('unused-code', () => {
  it('flags unused imports and locals without resolving modules', () => {
    const code = `import { readFile, writeFile } from 'node:fs';
import path from 'node:path';
export function f() {
  const unused = 1;
  return writeFile;
}`;
    const f = only('unused-code', code);
    const messages = f.map((x) => x.message).join('\n');
    assert.match(messages, /readFile/);
    assert.match(messages, /path/);
    assert.match(messages, /unused/);
    assert.equal(f.length, 3);
  });
});
