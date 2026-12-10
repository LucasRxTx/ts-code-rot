import fs from 'node:fs';
import path from 'node:path';
import { ruleMetaById } from './rules/index.ts';
import type { ResolvedConfig, RuleSetting, Severity, SeverityOrOff } from './types.ts';

export type UserRuleSetting = SeverityOrOff | ({ severity?: SeverityOrOff } & Record<string, unknown>);

export interface UserConfig {
  include?: string[];
  exclude?: string[];
  failOn?: Severity | 'none';
  minScore?: number;
  baseline?: string;
  rules?: Record<string, UserRuleSetting>;
}

export const CONFIG_FILE = 'code-rot.config.json';

export const DEFAULT_INCLUDE = ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts', '**/*.js', '**/*.jsx', '**/*.mjs', '**/*.cjs'];

export const DEFAULT_EXCLUDE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/out/**',
  '**/coverage/**',
  '**/.git/**',
  '**/.next/**',
  '**/vendor/**',
  '**/*.d.ts',
  '**/*.d.mts',
  '**/*.d.cts',
  '**/*.min.js',
];

const SEVERITIES = new Set(['error', 'warning', 'info', 'off']);

export class ConfigError extends Error {}

function isSeverity(v: unknown): v is SeverityOrOff {
  return typeof v === 'string' && SEVERITIES.has(v);
}

export function loadUserConfig(root: string, explicitPath?: string): { config: UserConfig; source?: string } {
  if (explicitPath) {
    const abs = path.resolve(root, explicitPath);
    return { config: readJson(abs) as UserConfig, source: abs };
  }
  const file = path.join(root, CONFIG_FILE);
  if (fs.existsSync(file)) return { config: readJson(file) as UserConfig, source: file };
  const pkg = path.join(root, 'package.json');
  if (fs.existsSync(pkg)) {
    const json = readJson(pkg) as { codeRot?: UserConfig };
    if (json.codeRot) return { config: json.codeRot, source: `${pkg}#codeRot` };
  }
  return { config: {} };
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Could not read config ${file}: ${(err as Error).message}`, { cause: err });
  }
}

function applyRuleSetting(current: RuleSetting, id: string, setting: UserRuleSetting): void {
  if (isSeverity(setting)) {
    current.severity = setting;
    return;
  }
  if (!setting || typeof setting !== 'object') {
    throw new ConfigError(`Invalid setting for rule "${id}": expected a severity or an object.`);
  }
  const { severity, ...options } = setting;
  if (severity !== undefined && !isSeverity(severity)) {
    throw new ConfigError(`Invalid severity "${String(severity)}" for rule "${id}".`);
  }
  if (severity !== undefined) current.severity = severity;
  Object.assign(current.options, options);
}

function resolveRules(user: UserConfig): Record<string, RuleSetting> {
  const rules: Record<string, RuleSetting> = {};
  for (const meta of ruleMetaById.values()) {
    rules[meta.id] = { severity: meta.defaultSeverity, options: { ...meta.defaults } };
  }
  for (const [id, setting] of Object.entries(user.rules ?? {})) {
    const current = rules[id];
    if (!current) {
      throw new ConfigError(`Unknown rule "${id}" in config. Known rules: ${[...ruleMetaById.keys()].join(', ')}`);
    }
    applyRuleSetting(current, id, setting);
  }
  return rules;
}

export function resolveConfig(root: string, user: UserConfig): ResolvedConfig {
  const failOn = user.failOn ?? 'error';
  if (!['error', 'warning', 'info', 'none'].includes(failOn)) throw new ConfigError(`Invalid failOn "${failOn}".`);
  return {
    root,
    include: user.include ?? DEFAULT_INCLUDE,
    exclude: [...DEFAULT_EXCLUDE, ...(user.exclude ?? [])],
    failOn,
    minScore: user.minScore ?? 0,
    baseline: user.baseline ?? '.code-rot-baseline.json',
    rules: resolveRules(user),
  };
}

export const STARTER_CONFIG: UserConfig = {
  failOn: 'error',
  minScore: 0,
  exclude: [],
  rules: {
    complexity: { severity: 'warning', max: 10 },
    'function-length': { severity: 'warning', max: 60 },
    'max-nesting': { severity: 'warning', max: 4 },
    'max-params': { severity: 'warning', max: 4 },
    'file-length': { severity: 'warning', max: 400 },
    'duplicate-code': { severity: 'warning', minTokens: 70, minLines: 6 },
    'console-statement': { severity: 'info', allow: ['error', 'warn'] },
  },
};
