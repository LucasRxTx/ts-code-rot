import ts from 'typescript';
import type { Rule } from '../types.ts';
import { collectComments, walk } from './util.ts';

const isAnyType = (t: ts.TypeNode): boolean => t.kind === ts.SyntaxKind.AnyKeyword;
const isUnknownType = (t: ts.TypeNode): boolean => t.kind === ts.SyntaxKind.UnknownKeyword;

export const noExplicitAny: Rule = {
  meta: {
    id: 'no-explicit-any',
    description: 'Explicit `any` disables type checking.',
    defaultSeverity: 'warning',
    weight: 1,
    fix: 'Replace `any` with the real type, a generic parameter, or `unknown` plus a type guard / schema validation at the boundary.',
  },
  check(ctx) {
    walk(ctx.sourceFile, (node) => {
      if (node.kind !== ts.SyntaxKind.AnyKeyword) return;
      const parent = node.parent;
      // `x as any` / `<any>x` are reported by unsafe-cast.
      if (parent && (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent))) return;
      ctx.report(node.getStart(ctx.sourceFile), node.getEnd(), 'Explicit `any` type.');
    });
  },
};

export const unsafeCast: Rule = {
  meta: {
    id: 'unsafe-cast',
    description: 'Type assertion that bypasses the type checker (`as any`, `as unknown as T`).',
    defaultSeverity: 'warning',
    weight: 1.5,
    fix: 'Fix the underlying type mismatch instead of casting: correct the declared types, narrow with a type guard, or validate untyped data at the boundary.',
  },
  check(ctx) {
    const sf = ctx.sourceFile;
    walk(sf, (node) => {
      if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) return;
      if (isAnyType(node.type)) {
        ctx.report(node.getStart(sf), node.getEnd(), 'Cast to `any`.');
        return;
      }
      const inner = ts.skipPartiallyEmittedExpressions(node.expression);
      const innerExpr = ts.isParenthesizedExpression(inner) ? inner.expression : inner;
      if ((ts.isAsExpression(innerExpr) || ts.isTypeAssertionExpression(innerExpr)) && isUnknownType(innerExpr.type)) {
        ctx.report(node.getStart(sf), node.getEnd(), 'Double cast through `unknown` forces an unrelated type.');
        return false;
      }
      return;
    });
  },
};

export const nonNullAssertion: Rule = {
  meta: {
    id: 'non-null-assertion',
    description: 'Non-null assertion (`!`) silences possible null/undefined.',
    defaultSeverity: 'info',
    weight: 1,
    fix: 'Handle the null/undefined case explicitly (guard, early return, default value, or throw a descriptive error) instead of asserting with `!`.',
  },
  check(ctx) {
    walk(ctx.sourceFile, (node) => {
      if (ts.isNonNullExpression(node)) {
        ctx.report(node.getStart(ctx.sourceFile), node.getEnd(), 'Non-null assertion.');
      }
    });
  },
};

const DIRECTIVE = /^\s*(?:\*\s*)?(@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable(?:-next-line|-line)?)\b(.*)$/;

function suppressionProblem(directive: string, rest: string): string | undefined {
  if (directive === '@ts-ignore' || directive === '@ts-nocheck') {
    return `\`${directive}\` suppresses type errors; fix them or use a justified \`@ts-expect-error\`.`;
  }
  if (directive === '@ts-expect-error') {
    return rest.replace(/^[-:–—\s]+/, '').length < 3 ? '`@ts-expect-error` without a justification.' : undefined;
  }
  if (rest.includes('--')) return undefined;
  return `\`${directive}\`${rest.length === 0 ? ' for all rules' : ''} without a \`-- reason\` justification.`;
}

export const tsSuppression: Rule = {
  meta: {
    id: 'ts-suppression',
    description: 'Compiler or linter errors are suppressed instead of fixed.',
    defaultSeverity: 'warning',
    weight: 2,
    fix: 'Remove the suppression comment and fix the underlying error. If a suppression is truly required, use `@ts-expect-error <reason>` or `eslint-disable-next-line <rule> -- <reason>` so the justification is reviewable.',
  },
  check(ctx) {
    for (const c of collectComments(ctx.sourceFile)) {
      for (const line of c.text.split('\n')) {
        const m = DIRECTIVE.exec(line);
        if (!m) continue;
        const problem = suppressionProblem(m[1] ?? '', (m[2] ?? '').trim());
        if (problem) ctx.report(c.start, c.end, problem);
        break;
      }
    }
  },
};
