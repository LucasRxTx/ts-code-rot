import ts from 'typescript';
import { testCases } from '../../../shared/test-calls.ts';

// Which test cases actually exercise production code? A test counts only if its body references a name
// that leads to production: an import from a unit that reaches production, a local variable/function
// derived from one, or an `import()` / `require()` of such a unit. Padding like
// `it('x', () => assert.equal(1, 1))` references nothing and is not counted.

export interface ImportBinding {
  name: string;
  specifier: string;
}

/** Marker used in reference sets for `import('x')` / `require('x')` calls. */
export const specifierRef = (specifier: string): string => `\0spec:${specifier}`;

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : boundNames(el.name)));
}

function stringArg(call: ts.CallExpression): string | undefined {
  const arg = call.arguments[0];
  return arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) ? arg.text : undefined;
}

/** `import('x')` or `require('x')` → 'x'. */
function loadedSpecifier(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  return isImport || isRequire ? stringArg(node) : undefined;
}

function clauseBindings(decl: ts.ImportDeclaration, specifier: string): ImportBinding[] {
  const clause = decl.importClause;
  if (!clause || clause.isTypeOnly) return [];
  const names = clause.name ? [clause.name.text] : [];
  const nb = clause.namedBindings;
  if (nb && ts.isNamespaceImport(nb)) names.push(nb.name.text);
  if (nb && ts.isNamedImports(nb)) names.push(...nb.elements.filter((e) => !e.isTypeOnly).map((e) => e.name.text));
  return names.map((name) => ({ name, specifier }));
}

/** Value bindings introduced by imports: `import a, { b } from`, `import * as c`, `import d = require()`, `const e = require()`. */
function importEqualsBinding(node: ts.ImportEqualsDeclaration): ImportBinding[] {
  if (node.isTypeOnly || !ts.isExternalModuleReference(node.moduleReference)) return [];
  const expr = node.moduleReference.expression;
  return ts.isStringLiteral(expr) ? [{ name: node.name.text, specifier: expr.text }] : [];
}

function bindingsOf(node: ts.Node): ImportBinding[] {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) return clauseBindings(node, node.moduleSpecifier.text);
  if (ts.isImportEqualsDeclaration(node)) return importEqualsBinding(node);
  if (!ts.isVariableDeclaration(node) || !node.initializer) return [];
  const init = ts.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
  const specifier = loadedSpecifier(init);
  return specifier === undefined ? [] : boundNames(node.name).map((name) => ({ name, specifier }));
}

export function importBindings(sf: ts.SourceFile): ImportBinding[] {
  const out: ImportBinding[] = [];
  const visit = (node: ts.Node): void => {
    out.push(...bindingsOf(node));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Identifiers a node reads (property names after `.` and object keys excluded), plus loaded specifiers. */
export function references(node: ts.Node): Set<string> {
  const refs = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isMemberName = (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n);
      if (!isMemberName) refs.add(n.text);
    }
    const loaded = loadedSpecifier(n);
    if (loaded !== undefined) refs.add(specifierRef(loaded));
    ts.forEachChild(n, visit);
  };
  visit(node);
  return refs;
}

/** Local names and the code that gives them their value (initialisers, assignments, function/class bodies). */
function definitions(sf: ts.SourceFile): Map<string, ts.Node[]> {
  const defs = new Map<string, ts.Node[]>();
  const add = (name: string, node: ts.Node): void => {
    const list = defs.get(name);
    if (list) list.push(node);
    else defs.set(name, [node]);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) boundNames(node.name).forEach((n) => add(n, node.initializer!));
    else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) add(node.name.text, node);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      add(node.left.text, node.right);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return defs;
}

/** Names declared by top-level statements (production files treat their own code as production). */
export function topLevelNames(sf: ts.SourceFile): string[] {
  return sf.statements.flatMap((s) => {
    if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) return [s.name.text];
    if (ts.isVariableStatement(s)) return s.declarationList.declarations.flatMap((d) => boundNames(d.name));
    return [];
  });
}

const intersects = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => [...a].some((x) => b.has(x));

/** Grow `seeds` through local definitions until nothing new is reached. */
function taint(sf: ts.SourceFile, seeds: ReadonlySet<string>): Set<string> {
  const tainted = new Set(seeds);
  const defs = [...definitions(sf)].map(([name, nodes]) => ({ name, refs: new Set(nodes.flatMap((n) => [...references(n)])) }));
  for (let changed = true; changed; ) {
    changed = false;
    for (const d of defs) {
      if (!tainted.has(d.name) && intersects(d.refs, tainted)) {
        tainted.add(d.name);
        changed = true;
      }
    }
  }
  return tainted;
}

export interface TestReach {
  counted: number;
  /** 1-based lines of test cases that reference no production code. */
  ignored: number[];
}

/** Split a file's test cases into ones that reference production (via `seeds`) and ones that don't. */
export function testReach(sf: ts.SourceFile, seeds: ReadonlySet<string>): TestReach {
  const cases = testCases(sf);
  if (cases.length === 0) return { counted: 0, ignored: [] };
  const tainted = taint(sf, seeds);
  const result: TestReach = { counted: 0, ignored: [] };
  for (const call of cases) {
    if (intersects(references(call), tainted)) result.counted++;
    else result.ignored.push(sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1);
  }
  return result;
}
