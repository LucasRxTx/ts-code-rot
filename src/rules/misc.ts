import ts from 'typescript';
import type { Rule } from '../types.ts';
import { num, strArray, walk } from './util.ts';

function blockHasComment(sf: ts.SourceFile, block: ts.Block): boolean {
  const inner = sf.text.slice(block.getStart(sf) + 1, block.getEnd() - 1);
  return /\/\/|\/\*/.test(inner);
}

function isEmptyFunction(fn: ts.Expression): boolean {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
  const body = fn.body;
  if (ts.isBlock(body)) return body.statements.length === 0;
  // `() => undefined`, `() => null`, `() => void 0`
  return (
    body.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(body) && body.text === 'undefined') ||
    ts.isVoidExpression(body)
  );
}

export const emptyCatch: Rule = {
  meta: {
    id: 'empty-catch',
    description: 'Errors are silently swallowed.',
    defaultSeverity: 'error',
    weight: 2,
    defaults: { allowWithComment: true },
    fix: 'Handle the error: recover meaningfully, rethrow with context (`throw new Error("…", { cause: err })`), or log it through the project logger. If ignoring is truly correct, add a comment explaining why.',
  },
  check(ctx) {
    const sf = ctx.sourceFile;
    const allowWithComment = ctx.options['allowWithComment'] !== false;
    walk(sf, (node) => {
      if (ts.isCatchClause(node) && node.block.statements.length === 0) {
        if (allowWithComment && blockHasComment(sf, node.block)) return;
        ctx.report(node.getStart(sf), node.block.getStart(sf) + 1, 'Empty catch block swallows errors.');
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'catch' &&
        node.arguments.length === 1 &&
        isEmptyFunction(node.arguments[0]!)
      ) {
        ctx.report(node.expression.name.getStart(sf), node.getEnd(), '`.catch()` handler swallows errors.');
      }
    });
  },
};

export const consoleStatement: Rule = {
  meta: {
    id: 'console-statement',
    description: 'Leftover debug logging.',
    defaultSeverity: 'info',
    weight: 1,
    defaults: { allow: ['error', 'warn'] },
    fix: 'Remove debug `console.*` calls, or route intentional output through the project logger.',
  },
  check(ctx) {
    const allow = new Set(strArray(ctx.options, 'allow', ['error', 'warn']));
    const sf = ctx.sourceFile;
    walk(sf, (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'console' &&
        !allow.has(node.expression.name.text)
      ) {
        ctx.report(node.getStart(sf), node.getEnd(), `\`console.${node.expression.name.text}\` call.`);
      }
    });
  },
};

export const debuggerStatement: Rule = {
  meta: {
    id: 'debugger-statement',
    description: '`debugger` statement left in code.',
    defaultSeverity: 'error',
    weight: 2,
    fix: 'Delete the `debugger` statement.',
  },
  check(ctx) {
    walk(ctx.sourceFile, (node) => {
      if (node.kind === ts.SyntaxKind.DebuggerStatement) {
        ctx.report(node.getStart(ctx.sourceFile), node.getEnd(), '`debugger` statement.');
      }
    });
  },
};

const TERMINATORS = new Set([
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.ThrowStatement,
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ContinueStatement,
]);

function isHoistedOrTypeOnly(s: ts.Statement): boolean {
  return (
    ts.isFunctionDeclaration(s) ||
    ts.isInterfaceDeclaration(s) ||
    ts.isTypeAliasDeclaration(s) ||
    ts.isEmptyStatement(s) ||
    (ts.isVariableStatement(s) && s.declarationList.flags === ts.NodeFlags.None && s.declarationList.declarations.every((d) => !d.initializer))
  );
}

export const unreachableCode: Rule = {
  meta: {
    id: 'unreachable-code',
    description: 'Statements after return/throw/break/continue never run.',
    defaultSeverity: 'warning',
    weight: 1.5,
    fix: 'Delete the unreachable statements, or fix the control flow if they were meant to run.',
  },
  check(ctx) {
    const sf = ctx.sourceFile;
    walk(sf, (node) => {
      let statements: ts.NodeArray<ts.Statement> | undefined;
      if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) statements = node.statements;
      if (!statements) return;
      const idx = statements.findIndex((s) => TERMINATORS.has(s.kind));
      if (idx < 0) return;
      const dead = statements.slice(idx + 1).filter((s) => !isHoistedOrTypeOnly(s));
      if (dead.length > 0) {
        const first = dead[0]!;
        const last = dead[dead.length - 1]!;
        ctx.report(first.getStart(sf), last.getEnd(), `${dead.length} unreachable statement${dead.length > 1 ? 's' : ''}.`);
      }
    });
  },
};

const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e);

export const nestedTernary: Rule = {
  meta: {
    id: 'nested-ternary',
    description: 'Nested conditional (ternary) expressions.',
    defaultSeverity: 'warning',
    weight: 1,
    fix: 'Replace nested ternaries with if/else, early returns, a switch, or a lookup object.',
  },
  check(ctx) {
    const sf = ctx.sourceFile;
    walk(sf, (node) => {
      if (!ts.isConditionalExpression(node)) return;
      if (ts.isConditionalExpression(unwrapParent(node))) return; // report only the outermost
      if (ts.isConditionalExpression(unwrap(node.whenTrue)) || ts.isConditionalExpression(unwrap(node.whenFalse))) {
        ctx.report(node.getStart(sf), node.getEnd(), 'Nested ternary expression.');
      }
    });
  },
};

function unwrapParent(node: ts.Node): ts.Node {
  let p = node.parent;
  while (p && ts.isParenthesizedExpression(p)) p = p.parent;
  return p;
}

export const fileLength: Rule = {
  meta: {
    id: 'file-length',
    description: 'File has grown too large to be a single cohesive module.',
    defaultSeverity: 'warning',
    weight: 1,
    defaults: { max: 400 },
    fix: 'Split the file by responsibility into smaller modules with clear exports.',
  },
  check(ctx) {
    const max = num(ctx.options, 'max', 400);
    const loc = countLoc(ctx.text);
    if (loc > max) ctx.report(0, 0, `File has ${loc} lines of code (max ${max}).`);
  },
};

/** Non-blank lines. */
export function countLoc(text: string): number {
  let n = 0;
  for (const line of text.split('\n')) if (line.trim().length > 0) n++;
  return n;
}
