import ts from 'typescript';
import type { EdgeKind, Token } from '../types.ts';

export interface RawImport {
  specifier: string;
  kind: EdgeKind;
  line: number;
}

const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

function stringArg(node: ts.Expression | undefined): string | undefined {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

function importKind(node: ts.ImportDeclaration): EdgeKind {
  const clause = node.importClause;
  if (!clause) return 'value'; // side-effect import
  if (clause.isTypeOnly) return 'type';
  const named = clause.namedBindings;
  const allTypeOnly = !clause.name && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
  return allTypeOnly ? 'type' : 'value';
}

function exportKind(node: ts.ExportDeclaration): EdgeKind {
  if (node.isTypeOnly) return 'type';
  const named = node.exportClause;
  const allTypeOnly = named !== undefined && ts.isNamedExports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
  return allTypeOnly ? 'type' : 'reexport';
}

interface Candidate {
  expr: ts.Expression | undefined;
  kind: EdgeKind;
}

function declarationCandidate(node: ts.Node): Candidate | undefined {
  if (ts.isImportDeclaration(node)) return { expr: node.moduleSpecifier, kind: importKind(node) };
  if (ts.isExportDeclaration(node)) return { expr: node.moduleSpecifier, kind: exportKind(node) };
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return { expr: node.moduleReference.expression, kind: node.isTypeOnly ? 'type' : 'require' };
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return { expr: node.argument.literal as ts.Expression, kind: 'type' };
  }
  return undefined;
}

function callCandidate(node: ts.Node): Candidate | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return { expr: node.arguments[0], kind: 'dynamic' };
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1;
  return isRequire ? { expr: node.arguments[0], kind: 'require' } : undefined;
}

/** The import specifier a node introduces, if any. */
function importOf(node: ts.Node): { specifier: string; kind: EdgeKind } | undefined {
  const candidate = declarationCandidate(node) ?? callCandidate(node);
  const specifier = stringArg(candidate?.expr);
  return candidate && specifier !== undefined ? { specifier, kind: candidate.kind } : undefined;
}

export function extractImports(sf: ts.SourceFile): RawImport[] {
  const out: RawImport[] = [];
  const visit = (node: ts.Node): void => {
    const found = importOf(node);
    if (found) out.push({ ...found, line: lineOf(sf, node) });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const STRING_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.JsxText,
]);

/** The normalised symbol for one AST leaf: structure, not naming. */
export function normalise(node: ts.Node, sf: ts.SourceFile): string {
  const k = node.kind;
  if (k === ts.SyntaxKind.Identifier || k === ts.SyntaxKind.PrivateIdentifier) return 'I';
  if (k === ts.SyntaxKind.NumericLiteral || k === ts.SyntaxKind.BigIntLiteral) return 'N';
  if (STRING_KINDS.has(k)) return 'S';
  if (k === ts.SyntaxKind.RegularExpressionLiteral) return 'R';
  return ts.tokenToString(k) ?? node.getText(sf);
}

const isDropped = (node: ts.Node): boolean =>
  ts.isJSDoc(node) ||
  ts.isImportDeclaration(node) ||
  ts.isImportEqualsDeclaration(node) ||
  ts.isExportDeclaration(node) ||
  node.kind === ts.SyntaxKind.EndOfFileToken ||
  (node.kind === ts.SyntaxKind.JsxText && (node as ts.JsxText).containsOnlyTriviaWhiteSpaces);

/** Normalised tokens from the AST's leaves (the parser already re-scanned templates, regexes and JSX). */
export function tokenize(sf: ts.SourceFile): Token[] {
  const out: Token[] = [];
  const visit = (node: ts.Node): void => {
    if (isDropped(node)) return;
    const kids = node.getChildren(sf);
    if (kids.length === 0) {
      if (node.kind !== ts.SyntaxKind.SyntaxList) out.push({ t: normalise(node, sf), line: lineOf(sf, node) });
      return;
    }
    for (const k of kids) visit(k);
  };
  visit(sf);
  return out;
}

/** Names along a callee chain, root first: `it.each(t)('x')` → { root: 'it', names: ['each'] }. */
function calleeChain(expr: ts.Expression): { root: string | undefined; names: string[] } {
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

function isTestCase(call: ts.CallExpression): boolean {
  if (isInnerLink(call)) return false;
  const { root, names } = calleeChain(call.expression);
  if (names.some((n) => NOT_A_CASE.has(n))) return false;
  if (root === 'it' || root === 'test') return true;
  return root === 'Deno' && names[0] === 'test';
}

/** Test cases: `it`/`test` calls and chains (`it.each(t)(…)` counts once), `Deno.test`; skipped/todo excluded. */
export function countTests(sf: ts.SourceFile): number {
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isTestCase(node)) n++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}
