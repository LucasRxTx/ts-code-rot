import ts from 'typescript';
import { calleeChain, testCallback, testCases, type TestFunction } from '../shared/test-calls.ts';
import type { Rule } from '../types.ts';
import { isFunctionNode, strArray } from './util.ts';

/** Call roots that are assertion libraries: `expect(…)`, `assert.equal(…)`, `sinon.assert…`, `td.verify(…)`. */
const ASSERT_ROOTS = new Set(['expect', 'assert', 'expectTypeOf', 'assertType', 'should', 'sinon', 'td', 'chai']);
/** Chain members that make any call an assertion: `x.should.equal(…)`, `t.assert.ok(…)`. */
const ASSERT_MEMBERS = new Set(['should', 'assert', 'expect', 'verify']);
/** Custom helpers are recognised by name: `assertValid(…)`, `expectRows(…)`, `verifyOutput(…)`. */
const ASSERT_NAME = /^(assert|expect|verify|check|ensure|should)([A-Z_0-9]|$)/;
/** Two-argument comparisons whose first two arguments must differ to be meaningful. */
const COMPARISONS = /^(equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual|is|not|same|match|doesNotMatch|equals|eql|toBe|toEqual|toStrictEqual)$/;

function isConstant(e: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(e)) return isConstant(e.expression);
  if (ts.isLiteralExpression(e) || ts.isNoSubstitutionTemplateLiteral(e)) return true;
  if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind)) return true;
  if (ts.isIdentifier(e)) return e.text === 'undefined';
  if (ts.isPrefixUnaryExpression(e)) return isConstant(e.operand);
  if (ts.isArrayLiteralExpression(e)) return e.elements.every((x) => isConstant(x));
  if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => ts.isPropertyAssignment(p) && isConstant(p.initializer));
  return false;
}

const sameText = (a: ts.Expression, b: ts.Expression, sf: ts.SourceFile): boolean =>
  a.getText(sf).replace(/\s+/g, '') === b.getText(sf).replace(/\s+/g, '');

interface AssertionContext {
  sf: ts.SourceFile;
  /** Name of the test callback's context parameter (`t` in `test('x', (t) => …)`), if any. */
  param: string | undefined;
  /** Local and configured functions that perform assertions. */
  asserters: ReadonlySet<string>;
}

function isAssertionCall(call: ts.CallExpression, ctx: AssertionContext): boolean {
  const { root, names } = calleeChain(call.expression);
  if (root === undefined) return names.some((n) => ASSERT_MEMBERS.has(n));
  if (ASSERT_ROOTS.has(root) || ctx.asserters.has(root) || ASSERT_NAME.test(root)) return true;
  if (ctx.param !== undefined && root === ctx.param) return true;
  return names.some((n) => ASSERT_MEMBERS.has(n));
}

/** The `x` in `expect(x)` at the root of a matcher chain such as `expect(x).not.toBe(y)`. */
function expectSubject(call: ts.CallExpression): ts.Expression | undefined {
  let e: ts.Expression = call.expression;
  while (ts.isPropertyAccessExpression(e) || ts.isCallExpression(e)) {
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'expect') return e.arguments[0];
    e = e.expression;
  }
  return undefined;
}

const TRUTHINESS = new Set(['ok', 'truthy', 'true', 'assert']);

/**
 * `expect(subject).matcher(...args)`: a constant subject checked against constants (`expect(true).toBe(true)`,
 * `expect(1).toBeTruthy()`), or a subject compared with itself. `expect([..]).toContain(x)` is a real check.
 */
function matcherTautology(call: ts.CallExpression, subject: ts.Expression, method: string | undefined, sf: ts.SourceFile): string | undefined {
  const a = call.arguments[0];
  if (isConstant(subject) && call.arguments.every((x) => isConstant(x))) return 'expect() is given a constant';
  const compares = a !== undefined && method !== undefined && COMPARISONS.test(method);
  return compares && sameText(subject, a, sf) ? 'compares a value with itself' : undefined;
}

/** `assert.equal(a, b)` / `assert.ok(a)` / `assert(a)` style. */
function comparisonTautology(a: ts.Expression, b: ts.Expression, sf: ts.SourceFile): string | undefined {
  if (isConstant(a) && isConstant(b)) return 'compares two constants';
  return sameText(a, b, sf) ? 'compares a value with itself' : undefined;
}

function assertTautology(method: string | undefined, a: ts.Expression | undefined, b: ts.Expression | undefined, sf: ts.SourceFile): string | undefined {
  if (!a) return undefined;
  const isComparison = method !== undefined && COMPARISONS.test(method);
  if (b) return isComparison ? comparisonTautology(a, b, sf) : undefined;
  const truthiness = method === undefined || TRUTHINESS.has(method);
  return truthiness && isConstant(a) ? 'asserts a constant' : undefined;
}

/** Why an assertion call can never fail, or undefined if it can. */
export function tautology(call: ts.CallExpression, sf: ts.SourceFile): string | undefined {
  const subject = expectSubject(call);
  const method = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : undefined;
  if (subject) return matcherTautology(call, subject, method, sf);
  // A bare call is only judged when it is `assert(x)`: custom helpers (`load({...})`) take arbitrary arguments.
  const bare = method === undefined;
  if (bare && !(ts.isIdentifier(call.expression) && call.expression.text === 'assert')) return undefined;
  const [a, b] = call.arguments;
  return assertTautology(method, a, b, sf);
}

/** Functions (by name) in the file whose bodies assert, found to a fixpoint so helpers calling helpers count. */
function localAsserters(sf: ts.SourceFile, configured: string[]): Set<string> {
  const fns: { name: string; body: ts.Node }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) fns.push({ name: node.name.text, body: node.body });
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isFunctionNode(node.initializer)) {
      fns.push({ name: node.name.text, body: node.initializer });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const asserters = new Set(configured);
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of fns) {
      if (!asserters.has(f.name) && assertionsIn(f.body, { sf, param: undefined, asserters }).count > 0) {
        asserters.add(f.name);
        changed = true;
      }
    }
  }
  return asserters;
}

interface Assertions {
  count: number;
  tautologies: { call: ts.CallExpression; reason: string }[];
}

/** Assertion calls (and `throw`s, which are hand-written assertions) under a node. */
function assertionsIn(root: ts.Node, ctx: AssertionContext): Assertions {
  const out: Assertions = { count: 0, tautologies: [] };
  const visit = (node: ts.Node): void => {
    if (ts.isThrowStatement(node)) out.count++;
    if (ts.isCallExpression(node) && isAssertionCall(node, ctx)) {
      out.count++;
      const reason = tautology(node, ctx.sf);
      if (reason) out.tautologies.push({ call: node, reason });
      // A matcher chain (`expect(x).toBe(y)`) is one assertion: don't descend into its inner calls.
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return out;
}

function testName(call: ts.CallExpression): string {
  const first = call.arguments[0];
  return first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) ? first.text : '<unnamed>';
}

const contextParam = (fn: TestFunction): string | undefined => {
  const p = fn.parameters[0];
  return p && ts.isIdentifier(p.name) ? p.name.text : undefined;
};

export const hollowTest: Rule = {
  meta: {
    id: 'hollow-test',
    description: 'Test cases that cannot fail: no assertions, or assertions on constants / a value against itself.',
    defaultSeverity: 'error',
    weight: 2,
    defaults: { assertionFunctions: [] },
    fix: 'Make every test assert on the behaviour of the code under test: call the production function and compare its result with an independently written expected value. Remove tests that only assert constants (`assert.equal(1, 1)`, `expect(true).toBe(true)`) or compare an expression with itself. Do not add tests just to raise the test count.',
  },
  check(ctx) {
    const sf = ctx.sourceFile;
    const cases = testCases(sf);
    if (cases.length === 0) return;
    const asserters = localAsserters(sf, strArray(ctx.options, 'assertionFunctions', []));
    for (const call of cases) {
      const fn = testCallback(call);
      if (!fn) continue;
      const found = assertionsIn(fn.body, { sf, param: contextParam(fn), asserters });
      for (const t of found.tautologies) {
        ctx.report(t.call.getStart(sf), t.call.getEnd(), `Assertion can't fail (${t.reason}) in test '${testName(call)}'.`);
      }
      if (found.count === 0) {
        const severity = ctx.severity === 'error' ? 'warning' : ctx.severity;
        ctx.report(call.getStart(sf), fn.getStart(sf), `Test '${testName(call)}' has no assertions.`, severity);
      }
    }
  },
};
