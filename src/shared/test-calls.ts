import ts from 'typescript';

// Static detection of test cases, shared by ts-codehealth (counting) and code-rot (hollow-test rule).
// Works from naming conventions common to Jest, Vitest, Mocha, Jasmine, node:test, Bun, Playwright,
// AVA, tape and uvu (`it` / `test`), plus `Deno.test`. It never runs tests or resolves the callee.

/** Names along a callee chain, root first: `it.each(t)('x')` → { root: 'it', names: ['each'] }. */
export function calleeChain(expr: ts.Expression): { root: string | undefined; names: string[] } {
  const names: string[] = [];
  let e: ts.Expression = expr;
  for (;;) {
    if (ts.isPropertyAccessExpression(e)) {
      names.unshift(e.name.text);
      e = e.expression;
    } else if (ts.isCallExpression(e)) e = e.expression;
    else if (ts.isTaggedTemplateExpression(e)) e = e.tag;
    else if (ts.isParenthesizedExpression(e)) e = e.expression;
    else break;
  }
  return { root: ts.isIdentifier(e) ? e.text : undefined, names };
}

/** True when `call` is itself the callee/receiver of a longer chain (only the outermost call counts). */
function isInnerLink(call: ts.CallExpression): boolean {
  const p = call.parent;
  return (
    (ts.isCallExpression(p) && p.expression === call) ||
    (ts.isPropertyAccessExpression(p) && p.expression === call) ||
    (ts.isTaggedTemplateExpression(p) && p.tag === call)
  );
}

/** Chain members that make a call something other than a runnable test case (`test.describe`, `test.beforeEach`, …). */
const NOT_A_CASE = new Set(['skip', 'todo', 'describe', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'step', 'use', 'extend']);

/** `it(…)`, `test(…)`, chains such as `it.each(t)(…)` (counted once), and `Deno.test(…)`; skip/todo excluded. */
export function isTestCase(call: ts.CallExpression): boolean {
  if (isInnerLink(call)) return false;
  const { root, names } = calleeChain(call.expression);
  if (names.some((n) => NOT_A_CASE.has(n))) return false;
  if (root === 'it' || root === 'test') return true;
  return root === 'Deno' && names[0] === 'test';
}

/** Every test-case call in a file, in source order. */
export function testCases(sf: ts.SourceFile): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isTestCase(node)) out.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export type TestFunction = ts.ArrowFunction | ts.FunctionExpression;

/** The test body: the last function argument (`it('x', fn)`, `test('x', opts, fn)`, `Deno.test(fn)`). */
export function testCallback(call: ts.CallExpression): TestFunction | undefined {
  for (let i = call.arguments.length - 1; i >= 0; i--) {
    const arg = call.arguments[i]!;
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return arg;
  }
  return undefined;
}

/** Paths that hold tests or test support code rather than production code. */
const TEST_PATH = /(^|\/)(tests?|__tests__|__mocks__|spec|e2e|fixtures?)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
export const isTestPath = (file: string): boolean => TEST_PATH.test(file);
