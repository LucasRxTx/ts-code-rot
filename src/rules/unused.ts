import ts from 'typescript';
import type { ProjectRule } from './duplication.ts';

/** TS diagnostics for declared-but-unused symbols (these are reported by the binder/checker per file). */
const UNUSED_CODES = new Set([
  6133, // 'x' is declared but its value is never read.
  6138, // Property 'x' is declared but its value is never read.
  6192, // All imports in import declaration are unused.
  6196, // 'x' is declared but never used.
  6198, // All destructured elements are unused.
  6199, // All variables are unused.
  6205, // All type parameters are unused.
]);

export const unusedCode: ProjectRule = {
  meta: {
    id: 'unused-code',
    description: 'Unused imports, variables, functions, or parameters.',
    defaultSeverity: 'warning',
    weight: 1,
    defaults: { parameters: false },
    fix: 'Delete unused imports, variables, and functions. For an intentionally unused parameter, prefix it with `_`.',
  },
  checkProject(files, options, report) {
    const targets = files.filter((f) => f.isTarget);
    if (targets.length === 0) return;
    const byPath = new Map(targets.map((f) => [f.absPath, f]));
    const compilerOptions: ts.CompilerOptions = {
      noEmit: true,
      noResolve: true,
      noLib: true,
      types: [],
      allowJs: true,
      checkJs: false,
      jsx: ts.JsxEmit.Preserve,
      noUnusedLocals: true,
      noUnusedParameters: options['parameters'] === true,
      target: ts.ScriptTarget.Latest,
      module: ts.ModuleKind.ESNext,
      skipLibCheck: true,
    };
    const host = ts.createCompilerHost(compilerOptions, true);
    const originalGetSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
      byPath.get(fileName)?.sourceFile ?? originalGetSourceFile(fileName, languageVersion, onError, shouldCreate);
    const program = ts.createProgram({ rootNames: [...byPath.keys()], options: compilerOptions, host });

    for (const sf of program.getSourceFiles()) {
      const file = byPath.get(sf.fileName);
      if (!file) continue;
      for (const d of program.getSemanticDiagnostics(sf)) {
        if (!UNUSED_CODES.has(d.code) || d.start === undefined) continue;
        const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
        report(file, { start: d.start, end: d.start + (d.length ?? 1), message: text });
      }
    }
  },
};
