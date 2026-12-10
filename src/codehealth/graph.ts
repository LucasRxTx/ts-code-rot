import path from 'node:path';
import type { Edge, WorkspacePackage } from './frontend/types.ts';

export interface ModuleRules {
  /** Explicit glob → module name map (first match wins, in object order). */
  modules?: Record<string, string>;
  /** Folder prefixes stripped before taking the module folder (`*` matches one path segment). */
  prefixes: string[];
  /** How many folders after the prefix make up a module name. */
  depth: number;
  /** Workspace packages; when present each package is a module. */
  packages: WorkspacePackage[];
}

export const DEFAULT_PREFIXES = ['src/', 'app/', 'lib/', 'packages/*/src/'];

function prefixRegex(prefix: string): RegExp {
  const body = prefix
    .replace(/\/?$/, '/')
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]+');
  return new RegExp(`^${body}`);
}

/** Returns `mod(u)`, following the spec's precedence: explicit map, workspace package, prefix + depth. */
export function moduleResolver(rules: ModuleRules): (file: string) => string {
  const explicit = Object.entries(rules.modules ?? {});
  const packages = [...rules.packages].sort((a, b) => b.dir.length - a.dir.length);
  const prefixes = rules.prefixes.map((p) => ({ raw: p, re: prefixRegex(p) }));
  const cache = new Map<string, string>();

  const byPrefix = (file: string): string => {
    const dirs = path.posix.dirname(file).split('/').filter((s) => s !== '.');
    for (const p of prefixes) {
      const m = p.re.exec(file);
      if (!m) continue;
      const rest = path.posix.dirname(file.slice(m[0].length)).split('/').filter((s) => s !== '.');
      return rest.length > 0 ? rest.slice(0, rules.depth).join('/') : m[0].replace(/\/$/, '');
    }
    return dirs.length > 0 ? dirs.slice(0, rules.depth).join('/') : '.';
  };

  return (file) => {
    let mod = cache.get(file);
    if (mod === undefined) {
      mod =
        explicit.find(([glob]) => path.matchesGlob(file, glob))?.[1] ??
        packages.find((p) => p.dir !== '' && file.startsWith(p.dir + '/'))?.name ??
        byPrefix(file);
      cache.set(file, mod);
    }
    return mod;
  };
}

export interface ModuleEdgeIndex {
  /** "from\0to" module pair → the unit edges that create it. */
  pairs: Map<string, Edge[]>;
}

export const pairKey = (a: string, b: string): string => `${a}\0${b}`;

export function moduleEdges(edges: Edge[], moduleOf: (f: string) => string): ModuleEdgeIndex {
  const pairs = new Map<string, Edge[]>();
  for (const e of edges) {
    const a = moduleOf(e.from);
    const b = moduleOf(e.to);
    if (a === b) continue;
    const key = pairKey(a, b);
    const list = pairs.get(key);
    if (list) list.push(e);
    else pairs.set(key, [e]);
  }
  return { pairs };
}
