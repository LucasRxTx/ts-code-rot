import ts from 'typescript';
import type { RuleMeta, Severity } from '../types.ts';
import { MAX_TOKEN_ID, windowHashes } from '../shared/rolling-hash.ts';
import { lineOf, num } from './util.ts';

export interface ProjectFile {
  file: string;
  absPath: string;
  text: string;
  sourceFile: ts.SourceFile;
  /** Findings are only reported for target files; non-targets are still used as a comparison corpus. */
  isTarget: boolean;
}

export interface ProjectFinding {
  start: number;
  end: number;
  message: string;
  severity?: Severity;
}

export type ProjectReport = (file: ProjectFile, finding: ProjectFinding) => void;

export interface ProjectRule {
  meta: RuleMeta;
  checkProject(files: ProjectFile[], options: Record<string, unknown>, report: ProjectReport): void;
}

interface Token {
  id: number;
  start: number;
  end: number;
}

const LITERAL_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.JsxText,
]);

const IDENT_BASE = 1000;

/** Imports and re-export lists are boilerplate, and JSDoc is prose: none of them count as duplicated logic. */
const isSkipped = (node: ts.Node): boolean =>
  ts.isJSDoc(node) ||
  ts.isImportDeclaration(node) ||
  ts.isImportEqualsDeclaration(node) ||
  (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined);

const isIdentifierToken = (node: ts.Node): boolean =>
  node.kind === ts.SyntaxKind.Identifier || node.kind === ts.SyntaxKind.PrivateIdentifier;

class TokenIds {
  private readonly idents = new Map<string, number>();
  private readonly normalizeIdentifiers: boolean;
  constructor(normalizeIdentifiers: boolean) {
    this.normalizeIdentifiers = normalizeIdentifiers;
  }

  /** Keywords/punctuation keep their syntax kind, all literals collapse to one id, identifiers are interned. */
  of(node: ts.Node, sf: ts.SourceFile): number {
    if (LITERAL_KINDS.has(node.kind)) return ts.SyntaxKind.StringLiteral;
    if (!isIdentifierToken(node) || this.normalizeIdentifiers) return node.kind;
    const text = node.getText(sf);
    let id = this.idents.get(text);
    if (id === undefined) {
      id = IDENT_BASE + (this.idents.size % (MAX_TOKEN_ID - IDENT_BASE));
      this.idents.set(text, id);
    }
    return id;
  }
}

function tokenize(sf: ts.SourceFile, ids: TokenIds): Token[] {
  const tokens: Token[] = [];
  const visit = (node: ts.Node): void => {
    if (isSkipped(node) || node.kind === ts.SyntaxKind.EndOfFileToken) return;
    const children = node.getChildren(sf);
    if (children.length === 0 && node.kind !== ts.SyntaxKind.SyntaxList) {
      tokens.push({ id: ids.of(node, sf), start: node.getStart(sf), end: node.getEnd() });
    }
    for (const child of children) visit(child);
  };
  visit(sf);
  return tokens;
}

interface Occurrence {
  fileIndex: number;
  tokenIndex: number;
}

export const duplicateCode: ProjectRule = {
  meta: {
    id: 'duplicate-code',
    description: 'Copy-pasted blocks of code.',
    defaultSeverity: 'warning',
    weight: 2,
    defaults: { minTokens: 70, minLines: 6, normalizeIdentifiers: false },
    fix: 'Extract the duplicated logic into one shared function/module and call it from both places, parameterising whatever differs. Do not leave near-identical copies.',
  },
  checkProject(files, options, report) {
    const n = Math.max(10, num(options, 'minTokens', 70));
    const minLines = num(options, 'minLines', 6);
    const ids = new TokenIds(options['normalizeIdentifiers'] === true);
    const tokens = files.map((f) => tokenize(f.sourceFile, ids));

    const index = new Map<string, Occurrence[]>();
    tokens.forEach((toks, fileIndex) => {
      windowHashes(toks.map((t) => t.id), n).forEach((h, tokenIndex) => {
        const list = index.get(h);
        if (list) list.push({ fileIndex, tokenIndex });
        else index.set(h, [{ fileIndex, tokenIndex }]);
      });
    });

    // For every target window that also occurs elsewhere, remember one partner location.
    const marks = files.map(() => new Map<number, Occurrence>());
    for (const occs of index.values()) {
      if (occs.length < 2) continue;
      for (const o of occs) {
        if (!files[o.fileIndex]!.isTarget) continue;
        const partner = occs.find(
          (p) => p !== o && (p.fileIndex !== o.fileIndex || Math.abs(p.tokenIndex - o.tokenIndex) >= n),
        );
        if (partner) marks[o.fileIndex]!.set(o.tokenIndex, partner);
      }
    }

    marks.forEach((m, fileIndex) => {
      if (m.size === 0) return;
      const file = files[fileIndex]!;
      const toks = tokens[fileIndex]!;
      const starts = [...m.keys()].sort((a, b) => a - b);
      let runStart = starts[0]!;
      let prev = runStart;
      const flush = (first: number, last: number): void => {
        const startTok = toks[first]!;
        const endTok = toks[last + n - 1]!;
        const sf = file.sourceFile;
        const lines = lineOf(sf, endTok.end) - lineOf(sf, startTok.start) + 1;
        if (lines < minLines) return;
        const partner = m.get(first)!;
        const pf = files[partner.fileIndex]!;
        const pLine = lineOf(pf.sourceFile, tokens[partner.fileIndex]![partner.tokenIndex]!.start);
        const where = pf === file ? `line ${pLine}` : `${pf.file}:${pLine}`;
        report(file, { start: startTok.start, end: endTok.end, message: `${lines}-line block duplicated at ${where}.` });
      };
      for (const s of starts.slice(1)) {
        if (s !== prev + 1) {
          flush(runStart, prev);
          runStart = s;
        }
        prev = s;
      }
      flush(runStart, prev);
    });
  },
};
