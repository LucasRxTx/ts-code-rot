import ts from 'typescript';

export type FunctionNode =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration;

export function isFunctionNode(node: ts.Node): node is FunctionNode {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** Depth-first walk over every node. Return `false` from the visitor to skip a subtree. */
export function walk(node: ts.Node, visit: (node: ts.Node) => boolean | void): void {
  if (visit(node) === false) return;
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** Walk a function body without descending into nested functions or classes. */
export function walkOwnBody(fn: FunctionNode, visit: (node: ts.Node) => void): void {
  if (!fn.body) return;
  const recurse = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, (child) => {
      if (isFunctionNode(child) || ts.isClassLike(child)) return;
      recurse(child);
    });
  };
  recurse(fn.body);
}

export function functionName(fn: FunctionNode, sf: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(fn)) return 'constructor';
  if (fn.name) return fn.name.getText(sf);
  const parent = fn.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
    return parent.name.getText(sf);
  }
  if (ts.isCallExpression(parent)) {
    const callee = parent.expression.getText(sf);
    return `<callback to ${callee.length > 40 ? callee.slice(0, 40) + '…' : callee}>`;
  }
  return '<anonymous>';
}

/** Span that points at a function's signature rather than its whole body. */
export function functionHeadSpan(fn: FunctionNode, sf: ts.SourceFile): [number, number] {
  const start = fn.getStart(sf);
  const end = fn.body ? fn.body.getStart(sf) : fn.getEnd();
  return [start, Math.max(start + 1, end)];
}

export function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

export function num(options: Record<string, unknown>, key: string, fallback: number): number {
  const v = options[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function strArray(options: Record<string, unknown>, key: string, fallback: string[]): string[] {
  const v = options[key];
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : fallback;
}

export interface CommentInfo {
  kind: 'line' | 'block';
  /** Comment text without delimiters. */
  text: string;
  start: number;
  end: number;
}

/** Every comment in the file, found from real tokens so strings/regexes/templates never produce false hits. */
export function collectComments(sf: ts.SourceFile): CommentInfo[] {
  const out: CommentInfo[] = [];
  const seen = new Set<number>();
  const addRanges = (ranges: ts.CommentRange[] | undefined): void => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos)) continue;
      seen.add(r.pos);
      const raw = sf.text.slice(r.pos, r.end);
      const isLine = r.kind === ts.SyntaxKind.SingleLineCommentTrivia;
      out.push({ kind: isLine ? 'line' : 'block', text: isLine ? raw.slice(2) : raw.slice(2, -2), start: r.pos, end: r.end });
    }
  };
  // getChildren() includes punctuation tokens (e.g. the `}` of an empty block), so trivia before every token is covered.
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.JsxText) return;
    addRanges(ts.getLeadingCommentRanges(sf.text, node.getFullStart()));
    addRanges(ts.getTrailingCommentRanges(sf.text, node.getEnd()));
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return out.sort((a, b) => a.start - b.start);
}
