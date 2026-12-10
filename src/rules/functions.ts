import ts from 'typescript';
import type { FileContext, Rule, RuleMeta } from '../types.ts';
import { functionHeadSpan, functionName, isFunctionNode, lineOf, num, walk, walkOwnBody, type FunctionNode } from './util.ts';

const BRANCH_KINDS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.CaseClause,
]);

const LOGICAL_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

export function cyclomaticComplexity(fn: FunctionNode): number {
  let complexity = 1;
  walkOwnBody(fn, (node) => {
    if (BRANCH_KINDS.has(node.kind)) complexity++;
    else if (ts.isBinaryExpression(node) && LOGICAL_OPERATORS.has(node.operatorToken.kind)) complexity++;
  });
  return complexity;
}

const NESTING_KINDS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.TryStatement,
]);

const isElseIf = (node: ts.Node): boolean =>
  ts.isIfStatement(node) && ts.isIfStatement(node.parent) && node.parent.elseStatement === node;

export function maxNesting(fn: FunctionNode): { depth: number; node: ts.Node | undefined } {
  let best: { depth: number; node: ts.Node | undefined } = { depth: 0, node: undefined };
  const recurse = (node: ts.Node, depth: number): void => {
    const next = NESTING_KINDS.has(node.kind) && !isElseIf(node) ? depth + 1 : depth;
    if (next > best.depth) best = { depth: next, node };
    ts.forEachChild(node, (child) => {
      if (!isFunctionNode(child) && !ts.isClassLike(child)) recurse(child, next);
    });
  };
  if (fn.body) recurse(fn.body, 0);
  return best;
}

interface Measurement {
  value: number;
  /** Where to point the finding; defaults to the function signature. */
  at?: ts.Node;
}

interface MetricRuleSpec {
  meta: RuleMeta;
  defaultMax: number;
  measure(fn: FunctionNode, sf: ts.SourceFile): Measurement;
  describe(name: string, value: number, max: number): string;
}

/** A rule that measures every function and reports those over `max`, escalating to error at `max × errorFactor`. */
function metricRule(spec: MetricRuleSpec): Rule {
  return {
    meta: spec.meta,
    check(ctx: FileContext) {
      const sf = ctx.sourceFile;
      const max = num(ctx.options, 'max', spec.defaultMax);
      const factor = num(ctx.options, 'errorFactor', 0);
      walk(sf, (node) => {
        if (!isFunctionNode(node) || !node.body) return;
        const { value, at } = spec.measure(node, sf);
        if (value <= max) return;
        const [start, end] = at ? [at.getStart(sf), at.getStart(sf) + 1] : functionHeadSpan(node, sf);
        const severity = ctx.severity === 'warning' && factor > 0 && value >= max * factor ? 'error' : ctx.severity;
        ctx.report(start, end, spec.describe(functionName(node, sf), value, max), severity);
      });
    },
  };
}

export const complexity = metricRule({
  meta: {
    id: 'complexity',
    description: 'Function has too many independent paths (cyclomatic complexity).',
    defaultSeverity: 'warning',
    weight: 1.5,
    defaults: { max: 10, errorFactor: 2 },
    fix: 'Split the function: extract each distinct branch or loop body into a well-named helper, replace flag-driven branching with early returns or a lookup table, and keep one level of abstraction per function.',
  },
  defaultMax: 10,
  measure: (fn) => ({ value: cyclomaticComplexity(fn) }),
  describe: (name, value, max) => `Function '${name}' has cyclomatic complexity ${value} (max ${max}).`,
});

export const functionLength = metricRule({
  meta: {
    id: 'function-length',
    description: 'Function body is too long to reason about at once.',
    defaultSeverity: 'warning',
    weight: 1,
    defaults: { max: 60, errorFactor: 2 },
    fix: 'Extract cohesive chunks into named helper functions so the top-level function reads as a short sequence of steps. Do not just remove blank lines or comments.',
  },
  defaultMax: 60,
  measure: (fn, sf) => ({ value: lineOf(sf, fn.getEnd()) - lineOf(sf, fn.getStart(sf)) + 1 }),
  describe: (name, value, max) => `Function '${name}' is ${value} lines long (max ${max}).`,
});

export const maxNestingRule = metricRule({
  meta: {
    id: 'max-nesting',
    description: 'Control flow is nested too deeply.',
    defaultSeverity: 'warning',
    weight: 1.5,
    defaults: { max: 4 },
    fix: 'Flatten with guard clauses / early returns or `continue`, invert conditions, and move inner loop bodies into helper functions.',
  },
  defaultMax: 4,
  measure: (fn) => {
    const { depth, node } = maxNesting(fn);
    return { value: depth, at: node };
  },
  describe: (name, value, max) => `Function '${name}' nests control flow ${value} levels deep (max ${max}).`,
});

export const maxParams = metricRule({
  meta: {
    id: 'max-params',
    description: 'Function takes too many positional parameters.',
    defaultSeverity: 'warning',
    weight: 1,
    defaults: { max: 4 },
    fix: 'Group related parameters into a single typed options object, or split the function so each part needs fewer inputs.',
  },
  defaultMax: 4,
  measure: (fn) => ({ value: fn.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this')).length }),
  describe: (name, value, max) => `Function '${name}' has ${value} parameters (max ${max}).`,
});
