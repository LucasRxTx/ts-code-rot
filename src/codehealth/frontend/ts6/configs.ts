import path from 'node:path';
import ts from 'typescript';
import { ToolError } from '../../git.ts';
import type { WorkspacePackage } from '../types.ts';
import type { SnapshotFs } from './snapshot-fs.ts';

declare module 'typescript' {
  // Internal but stable across 5.x/6.0; used so tsconfig include/exclude globbing runs over the snapshot.
  function matchFiles(
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (path: string) => { files: readonly string[]; directories: readonly string[] },
    realpath: (path: string) => string,
  ): string[];
}

/** Options for files that no tsconfig governs (plain JS projects, stray scripts). */
export const DEFAULT_OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  target: ts.ScriptTarget.Latest,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  resolveJsonModule: true,
  noEmit: true,
};

export interface ParsedConfig {
  /** Repo-relative path of the tsconfig file. */
  file: string;
  options: ts.CompilerOptions;
  fileNames: string[];
}

function parseJson(fsys: SnapshotFs, rel: string): unknown {
  try {
    return JSON.parse(fsys.readFile(fsys.abs(rel)) ?? 'null');
  } catch {
    return undefined; // a broken package.json is not ours to report; treat it as absent
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function declaresWorkspaces(files: ReadonlyMap<string, string>, fsys: SnapshotFs): boolean {
  const rootPkg = parseJson(fsys, 'package.json');
  if (isRecord(rootPkg) && rootPkg['workspaces'] !== undefined) return true;
  return files.has('pnpm-workspace.yaml') || files.has('lerna.json');
}

function packageName(fsys: SnapshotFs, rel: string): string | undefined {
  const pkg = parseJson(fsys, rel);
  return isRecord(pkg) && typeof pkg['name'] === 'string' ? pkg['name'] : undefined;
}

const isNestedPackageJson = (rel: string): boolean => rel.endsWith('/package.json') && !rel.includes('node_modules/');

/** Workspace packages (name → folder) when the snapshot is a monorepo; otherwise empty. */
export function findWorkspacePackages(files: ReadonlyMap<string, string>, fsys: SnapshotFs): WorkspacePackage[] {
  const packages = [...files.keys()].filter(isNestedPackageJson).flatMap((rel) => {
    const name = packageName(fsys, rel);
    return name === undefined ? [] : [{ name, dir: path.posix.dirname(rel) }];
  });
  const isMonorepo = packages.length > 1 || declaresWorkspaces(files, fsys);
  return isMonorepo ? packages.sort((a, b) => b.dir.length - a.dir.length) : [];
}

function parseConfig(fsys: SnapshotFs, rel: string): ParsedConfig & { references: string[] } {
  const abs = fsys.abs(rel);
  const raw = ts.readConfigFile(abs, fsys.readFile);
  if (raw.error) {
    throw new ToolError(`unparseable ${rel}: ${ts.flattenDiagnosticMessageText(raw.error.messageText, ' ')}`);
  }
  const parseHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: true,
    fileExists: fsys.fileExists,
    readFile: fsys.readFile,
    // code-rot-ignore-next-line max-params -- signature is fixed by ts.ParseConfigHost
    readDirectory: (dir, exts, excludes, includes, depth) =>
      ts.matchFiles(dir, exts, excludes, includes, true, fsys.root, depth, fsys.getFileSystemEntries, fsys.realpath),
  };
  const parsed = ts.parseJsonConfigFileContent(raw.config, parseHost, path.posix.dirname(abs), undefined, abs);
  const references = (parsed.projectReferences ?? []).map((r) => {
    const target = fsys.rel(r.path) ?? r.path;
    return target.endsWith('.json') ? target : path.posix.join(target, 'tsconfig.json');
  });
  return {
    file: rel,
    options: parsed.options,
    fileNames: parsed.fileNames.map((f) => fsys.rel(f)).filter((f): f is string => f !== undefined),
    references,
  };
}

/** Every `tsconfig.json` in the snapshot plus anything they reference, deepest first. */
export function loadConfigs(files: ReadonlyMap<string, string>, fsys: SnapshotFs, isExcluded: (p: string) => boolean): ParsedConfig[] {
  const queue = [...files.keys()].filter((f) => path.posix.basename(f) === 'tsconfig.json' && !isExcluded(f));
  const seen = new Set<string>();
  const configs: ParsedConfig[] = [];
  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (seen.has(rel) || !files.has(rel)) continue;
    seen.add(rel);
    const parsed = parseConfig(fsys, rel);
    configs.push(parsed);
    queue.push(...parsed.references);
  }
  const depth = (f: string) => f.split('/').length;
  return configs.sort((a, b) => depth(b.file) - depth(a.file) || a.file.localeCompare(b.file));
}

/**
 * Which compiler options govern each file: the deepest config whose `fileNames` include it, else the
 * nearest ancestor tsconfig.json, else DEFAULT_OPTIONS.
 */
export function optionsResolver(configs: ParsedConfig[]): (file: string) => ts.CompilerOptions {
  const byFile = new Map<string, ts.CompilerOptions>();
  for (const c of configs) for (const f of c.fileNames) if (!byFile.has(f)) byFile.set(f, c.options);
  const byDir = new Map(configs.map((c) => [path.posix.dirname(c.file), c.options]));
  return (file) => {
    const direct = byFile.get(file);
    if (direct) return direct;
    for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
      const found = byDir.get(dir);
      if (found) return found;
      if (dir === '.' || dir === '/' || dir === '') return byDir.get('.') ?? DEFAULT_OPTIONS;
    }
  };
}
