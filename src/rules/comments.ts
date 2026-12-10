import ts from 'typescript';
import type { Rule } from '../types.ts';
import { collectComments, lineOf, num, walk, type CommentInfo } from './util.ts';

const TODO = /\b(TODO|FIXME|HACK|XXX)\b[:\s(]?/;

export const todoComment: Rule = {
  meta: {
    id: 'todo-comment',
    description: 'Unresolved TODO / FIXME / HACK / XXX marker.',
    defaultSeverity: 'info',
    weight: 1,
    fix: 'Resolve the TODO now if it is in scope for this change; otherwise delete it and track the work in the issue tracker.',
  },
  check(ctx) {
    for (const c of collectComments(ctx.sourceFile)) {
      const m = TODO.exec(c.text);
      if (m) ctx.report(c.start, c.end, `${m[1]} comment: ${truncate(c.text.trim().replace(/^\*+\s*/, ''), 80)}`);
    }
  },
};

/** Phrases LLMs emit in place of the code they were asked to write. */
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /\.{3}\s*(?:the\s+)?(?:rest|remaining|existing|previous|other|original|same|more)\b/i,
  /\b(?:rest|remainder) of (?:the |your )?(?:code|implementation|file|function|class|logic|component|methods?|props?)\b/i,
  /\b(?:existing|previous|original|other|unchanged) (?:code|implementation|logic|methods?|properties|fields|imports)\b.{0,25}\b(?:unchanged|stays?|remains?|omitted|as (?:is|before)|here|goes here)\b/i,
  /\b(?:implementation|logic|code) (?:goes|would go|will go) here\b/i,
  /\b(?:add|implement|insert|put|write) (?:your|the|actual|real|remaining) (?:code|implementation|logic)(?: here)?\b/i,
  /\b(?:omitted|elided|truncated|skipped) for (?:brevity|simplicity|clarity)\b/i,
  /\bin a (?:real|production|full|complete) (?:app|application|implementation|world|scenario|system|project|environment)\b/i,
  /\b(?:placeholder|stub|dummy|simplified|naive|mock) (?:implementation|logic|version|code)\b/i,
];

const NOT_IMPLEMENTED = /\b(?:not (?:yet )?implemented|implement (?:me|this|later)|todo|unimplemented|stub)\b/i;

export const placeholderCode: Rule = {
  meta: {
    id: 'placeholder-code',
    description: 'Elided, stubbed, or placeholder code (common in LLM output).',
    defaultSeverity: 'error',
    weight: 2,
    fix: 'Write the full implementation. Never leave elision comments like "... rest of code" or "implementation goes here", and never ship `throw new Error("Not implemented")` stubs. If the code was elided while editing, restore the original code verbatim.',
  },
  check(ctx) {
    const sf = ctx.sourceFile;
    for (const c of collectComments(sf)) {
      if (PLACEHOLDER_PATTERNS.some((p) => p.test(c.text))) {
        ctx.report(c.start, c.end, `Placeholder comment: "${truncate(c.text.trim(), 80)}"`);
      }
    }
    walk(sf, (node) => {
      if (!ts.isThrowStatement(node) || !node.expression) return;
      const expr = node.expression;
      if (!ts.isNewExpression(expr) && !ts.isCallExpression(expr)) return;
      const arg = expr.arguments?.[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && NOT_IMPLEMENTED.test(arg.text)) {
        ctx.report(node.getStart(sf), node.getEnd(), `Stub implementation: throws "${truncate(arg.text, 60)}".`);
      }
    });
  },
};

const CODE_KEYWORD = /^(?:import|export|const|let|var|return|if|else|for|while|function|class|await|async|throw|try|catch|switch|case|interface|type|new|yield|break|continue|delete)\b/;
const CODE_PUNCT = /[(){};=[\]]|=>/;

export function looksLikeCode(line: string): boolean {
  const s = line.trim();
  if (s.length < 2) return false;
  if (/^(?:@|eslint|prettier|istanbul|c8|@ts-|#region|#endregion|https?:)/.test(s)) return false;
  if (/^[})\]];?,?$/.test(s)) return true;
  if (/[;{]$/.test(s) && CODE_PUNCT.test(s)) return true;
  if (CODE_KEYWORD.test(s) && CODE_PUNCT.test(s)) return true;
  if (/^[\w$.[\]]+\s*\(.*\)\s*;?$/.test(s)) return true; // call: foo.bar(x)
  if (/^[\w$.[\]]+\s*(?:[+\-*/%]|\?\?|\|\||&&)?=\s*[^=].*;$/.test(s)) return true; // assignment ending in ;
  return false;
}

interface CommentGroup {
  lines: string[];
  start: number;
  end: number;
}

function groupComments(sf: ts.SourceFile, comments: CommentInfo[]): CommentGroup[] {
  const groups: CommentGroup[] = [];
  let current: (CommentGroup & { lastLine: number }) | undefined;
  for (const c of comments) {
    if (c.kind === 'block') {
      if (c.text.startsWith('*')) continue; // JSDoc: examples are expected there
      groups.push({ lines: c.text.split('\n').map((l) => l.replace(/^\s*\*\s?/, '')), start: c.start, end: c.end });
      current = undefined;
      continue;
    }
    const line = lineOf(sf, c.start);
    const ownLine = sf.text.slice(sf.getPositionOfLineAndCharacter(line - 1, 0), c.start).trim() === '';
    if (!ownLine) {
      current = undefined;
      continue;
    }
    if (current && line === current.lastLine + 1) {
      current.lines.push(c.text);
      current.end = c.end;
      current.lastLine = line;
    } else {
      current = { lines: [c.text], start: c.start, end: c.end, lastLine: line };
      groups.push(current);
    }
  }
  return groups;
}

export const commentedOutCode: Rule = {
  meta: {
    id: 'commented-out-code',
    description: 'Blocks of commented-out code.',
    defaultSeverity: 'warning',
    weight: 1,
    defaults: { minLines: 2 },
    fix: 'Delete commented-out code; version control keeps history. If it documents an alternative, replace it with a one-line prose explanation.',
  },
  check(ctx) {
    const minLines = num(ctx.options, 'minLines', 2);
    for (const g of groupComments(ctx.sourceFile, collectComments(ctx.sourceFile))) {
      const nonEmpty = g.lines.filter((l) => l.trim().length > 0);
      const code = nonEmpty.filter(looksLikeCode).length;
      if (code >= minLines && code / nonEmpty.length >= 0.5) {
        ctx.report(g.start, g.end, `${code} lines of commented-out code.`);
      }
    }
  },
};

function truncate(s: string, n: number): string {
  const oneLine = s.replace(/\s+/g, ' ');
  return oneLine.length > n ? oneLine.slice(0, n - 1) + '…' : oneLine;
}
