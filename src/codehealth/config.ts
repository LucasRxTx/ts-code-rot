import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PREFIXES } from './graph.ts';
import { ToolError } from './git.ts';

export const CONFIG_FILE = 'codehealth.config.json';

export const DEFAULT_EXCLUDES = [
  'node_modules/**',
  'dist/**',
  'build/**',
  'out/**',
  'coverage/**',
  '.next/**',
  '.nuxt/**',
  '.turbo/**',
  '.vercel/**',
  '**/*.d.ts',
  '**/__generated__/**',
  '**/*.generated.*',
  '**/vendor/**',
  '**/*.min.js',
];

export interface Tolerances {
  /** Propagation cost, absolute. */
  pc: number;
  /** Duplication share, absolute. */
  dup: number;
  /** Modularity Q, absolute (fall). */
  q: number;
  /** MDL per test, relative. */
  mdl: number;
}

export const DEFAULT_TOLERANCES: Tolerances = { pc: 0.01, dup: 0.005, q: 0.02, mdl: 0.05 };

export interface HealthConfig {
  modules?: Record<string, string>;
  /** Forbidden module dependencies: "ui -> db". */
  forbid: string[];
  exclude: string[];
  excludeTestsFromStructure: boolean;
  prefixes: string[];
  depth: number;
  tolerances: Tolerances;
  maxDups: number;
  /** Below this many units, propagation cost and modularity are not gated: one import moves them by ~1/n². */
  minUnits: number;
  /** Fail when head has no counted tests (by default that is only a warning). */
  requireTests: boolean;
}

interface FileConfig {
  modules?: Record<string, string>;
  forbid?: string[];
  exclude?: string[];
  excludeTestsFromStructure?: boolean;
  prefixes?: string[];
  depth?: number;
  tolerances?: Partial<Tolerances>;
  maxDups?: number;
  minUnits?: number;
  requireTests?: boolean;
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function validate(json: unknown, source: string): FileConfig {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new ToolError(`${source}: expected a JSON object`);
  const c = json as Record<string, unknown>;
  for (const key of ['forbid', 'exclude', 'prefixes']) {
    if (c[key] !== undefined && !isStringArray(c[key])) throw new ToolError(`${source}: "${key}" must be an array of strings`);
  }
  if (c['modules'] !== undefined && (typeof c['modules'] !== 'object' || c['modules'] === null)) {
    throw new ToolError(`${source}: "modules" must map globs to module names`);
  }
  return c as FileConfig;
}

function readConfigFile(file: string): FileConfig {
  try {
    return validate(JSON.parse(fs.readFileSync(file, 'utf8')), file);
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`could not read ${file}: ${(err as Error).message}`);
  }
}

/** Read the config from the working tree (not from each revision), so base and head are judged by the same rules. */
export function loadHealthConfig(repo: string, explicit?: string): HealthConfig {
  const file = explicit ? path.resolve(explicit) : path.join(repo, CONFIG_FILE);
  if (explicit && !fs.existsSync(file)) throw new ToolError(`config not found: ${explicit}`);
  return withDefaults(fs.existsSync(file) ? readConfigFile(file) : {});
}

export const DEFAULT_MIN_UNITS = 10;

function withDefaults(json: FileConfig): HealthConfig {
  return {
    modules: json.modules,
    forbid: json.forbid ?? [],
    exclude: [...DEFAULT_EXCLUDES, ...(json.exclude ?? [])],
    // Tests are leaves that import across modules by design; counting them makes a repo's first test
    // (in test/) a modularity regression and every test → src import a "new module dependency".
    excludeTestsFromStructure: json.excludeTestsFromStructure ?? true,
    prefixes: json.prefixes ?? DEFAULT_PREFIXES,
    depth: json.depth ?? 1,
    tolerances: { ...DEFAULT_TOLERANCES, ...json.tolerances },
    maxDups: json.maxDups ?? 10,
    minUnits: json.minUnits ?? DEFAULT_MIN_UNITS,
    requireTests: json.requireTests ?? false,
  };
}

/** Exclusion globs match at any depth: `dist/**` also excludes `packages/x/dist/**`. */
export function excluder(globs: string[]): (file: string) => boolean {
  const all = globs.flatMap((g) => (g.startsWith('**/') || g.startsWith('/') ? [g.replace(/^\//, '')] : [g, `**/${g}`]));
  const cache = new Map<string, boolean>();
  return (file) => {
    let hit = cache.get(file);
    if (hit === undefined) {
      hit = all.some((g) => path.matchesGlob(file, g));
      cache.set(file, hit);
    }
    return hit;
  };
}

export { isTestPath as isTestFile } from '../shared/test-calls.ts';
export { isGenerated } from '../shared/generated.ts';
