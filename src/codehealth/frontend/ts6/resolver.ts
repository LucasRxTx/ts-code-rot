import path from 'node:path';
import ts from 'typescript';
import type { ResolutionStats, WorkspacePackage } from '../types.ts';
import type { SnapshotFs } from './snapshot-fs.ts';

const CODE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const PROBE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const isRelative = (s: string): boolean => s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../');

/** Specifiers like './styles.css' or './logo.svg' are assets, not modules; their failures don't count. */
function isAsset(specifier: string): boolean {
  const ext = path.posix.extname(specifier);
  return ext !== '' && !CODE_EXTS.includes(ext) && !/^\.\w*\d/.test(ext);
}

function matchesPathAlias(specifier: string, options: ts.CompilerOptions): boolean {
  return Object.keys(options.paths ?? {}).some((key) => {
    const star = key.indexOf('*');
    if (star < 0) return key === specifier;
    return specifier.startsWith(key.slice(0, star)) && specifier.endsWith(key.slice(star + 1));
  });
}

const EXTENSIONS: Record<string, ts.Extension> = {
  '.ts': ts.Extension.Ts,
  '.tsx': ts.Extension.Tsx,
  '.mts': ts.Extension.Mts,
  '.cts': ts.Extension.Cts,
  '.js': ts.Extension.Js,
  '.jsx': ts.Extension.Jsx,
  '.mjs': ts.Extension.Mjs,
  '.cjs': ts.Extension.Cjs,
};

function resolvedModule(file: string): ts.ResolvedModuleWithFailedLookupLocations {
  const extension = EXTENSIONS[path.posix.extname(file)] ?? ts.Extension.Ts;
  return { resolvedModule: { resolvedFileName: file, extension, isExternalLibraryImport: false } };
}

/**
 * ts.resolveModuleName over the snapshot, with one fallback for workspace packages whose package.json
 * points at build output (`dist/…`) that is not in the snapshot: probe `<pkg>/src/<subpath>` and `<pkg>/<subpath>`.
 */
export class Resolver {
  readonly stats: ResolutionStats = { attempted: 0, failed: 0, failures: [] };
  private readonly fsys: SnapshotFs;
  private readonly packages: WorkspacePackage[];
  private readonly caches = new Map<ts.CompilerOptions, ts.ModuleResolutionCache>();

  constructor(fsys: SnapshotFs, packages: WorkspacePackage[]) {
    this.fsys = fsys;
    this.packages = [...packages].sort((a, b) => b.name.length - a.name.length);
  }

  private cache(options: ts.CompilerOptions): ts.ModuleResolutionCache {
    let c = this.caches.get(options);
    if (!c) {
      c = ts.createModuleResolutionCache(this.fsys.root, (f) => f, options);
      this.caches.set(options, c);
    }
    return c;
  }

  private workspaceFor(specifier: string): { pkg: WorkspacePackage; subpath: string } | undefined {
    const pkg = this.packages.find((p) => specifier === p.name || specifier.startsWith(p.name + '/'));
    return pkg ? { pkg, subpath: specifier.slice(pkg.name.length + 1) } : undefined;
  }

  private probe(base: string): string | undefined {
    for (const candidate of [...PROBE_EXTS.map((e) => base + e), ...PROBE_EXTS.map((e) => `${base}/index${e}`)]) {
      if (this.fsys.hasProjectFile(candidate)) return candidate;
    }
    return undefined;
  }

  private workspaceFallback(specifier: string): ts.ResolvedModuleWithFailedLookupLocations | undefined {
    const ws = this.workspaceFor(specifier);
    if (!ws) return undefined;
    const dir = this.fsys.abs(ws.pkg.dir);
    const sub = ws.subpath || 'index';
    const found = this.probe(`${dir}/src/${sub}`) ?? this.probe(`${dir}/${sub}`);
    return found ? resolvedModule(found) : undefined;
  }

  /** Raw resolution, as a compiler host's resolveModuleNameLiterals needs it. */
  resolveRaw(specifier: string, containingAbs: string, options: ts.CompilerOptions): ts.ResolvedModuleWithFailedLookupLocations {
    const res = ts.resolveModuleName(specifier, containingAbs, options, this.fsys.resolutionHost, this.cache(options));
    if (res.resolvedModule) return res;
    return this.workspaceFallback(specifier) ?? res;
  }

  /** Resolve to a repo-relative path inside the snapshot, recording stats for specifiers that should resolve. */
  resolve(specifier: string, from: string, line: number, options: ts.CompilerOptions): string | undefined {
    const counted = !isAsset(specifier) && (isRelative(specifier) || matchesPathAlias(specifier, options) || this.workspaceFor(specifier) !== undefined);
    const res = this.resolveRaw(specifier, this.fsys.abs(from), options).resolvedModule;
    if (counted) this.stats.attempted++;
    if (!res) {
      if (counted) {
        this.stats.failed++;
        this.stats.failures.push({ from, specifier, line });
      }
      return undefined;
    }
    // External packages are not part of the graph. Workspace packages reached through a (virtual)
    // node_modules link are, because their real path is a project file.
    const real = this.fsys.realpath(res.resolvedFileName);
    if (real.includes('/node_modules/') || !this.fsys.hasProjectFile(real)) return undefined;
    return this.fsys.rel(real);
  }
}
