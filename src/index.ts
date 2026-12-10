import path from 'node:path';
import { analyze } from './analyze.ts';
import { readBaseline, type Baseline } from './baseline.ts';
import { loadUserConfig, resolveConfig, type UserConfig } from './config.ts';
import { changedFiles, discoverFiles, stagedFiles } from './files.ts';
import type { Report, ResolvedConfig } from './types.ts';

export interface RunOptions {
  /** Project root; defaults to process.cwd(). */
  root?: string;
  /** Files or directories to analyse (relative to root). Defaults to the whole root. */
  paths?: string[];
  /** Only analyse files staged in git. */
  staged?: boolean;
  /** Only analyse files changed relative to `base` (plus untracked files). */
  changed?: boolean;
  /** Git ref for `changed`; defaults to HEAD. */
  base?: string;
  /** Explicit config file path. */
  configPath?: string;
  /** Inline config merged over the loaded config file. */
  config?: UserConfig;
  /** Baseline file path, or `false` to ignore any baseline. Defaults to the configured baseline if it exists. */
  baseline?: string | false;
}

export interface RunResult {
  report: Report;
  config: ResolvedConfig;
  targets: string[];
}

export function loadConfig(root: string, configPath?: string, inline: UserConfig = {}): ResolvedConfig {
  const { config } = loadUserConfig(root, configPath);
  return resolveConfig(root, {
    ...config,
    ...inline,
    exclude: [...(config.exclude ?? []), ...(inline.exclude ?? [])],
    rules: { ...config.rules, ...inline.rules },
  });
}

/** Targets to report on, plus (in git modes) the whole project as a comparison corpus for duplicate detection. */
function resolveTargets(config: ResolvedConfig, options: RunOptions): { targets: string[]; corpus?: string[] } {
  if (!options.staged && !options.changed) return { targets: discoverFiles(config, options.paths) };
  const fromGit = options.staged ? stagedFiles(config) : changedFiles(config, options.base ?? 'HEAD');
  const scope = options.paths?.length ? new Set(discoverFiles(config, options.paths)) : undefined;
  const targets = scope ? fromGit.filter((f) => scope.has(f)) : fromGit;
  return { targets, corpus: targets.length > 0 ? discoverFiles(config) : [] };
}

function loadBaselineFor(root: string, config: ResolvedConfig, option: RunOptions['baseline']): Baseline | undefined {
  if (option === false) return undefined;
  const baseline = readBaseline(path.resolve(root, option ?? config.baseline));
  if (option && !baseline) throw new Error(`Baseline file not found: ${option}`);
  return baseline;
}

/** Resolve target files, analyse them, and return the report. This is what the CLI runs. */
export function runCodeRot(options: RunOptions = {}): RunResult {
  const root = path.resolve(options.root ?? process.cwd());
  const config = loadConfig(root, options.configPath, options.config);
  const { targets, corpus } = resolveTargets(config, options);
  const baseline = loadBaselineFor(root, config, options.baseline);
  return { report: analyze({ config, targets, corpus, baseline }), config, targets };
}

export { analyze, parseFile } from './analyze.ts';
export { createBaseline, readBaseline, writeBaseline, applyBaseline, type Baseline, type BaselineEntry } from './baseline.ts';
export { resolveConfig, loadUserConfig, DEFAULT_EXCLUDE, DEFAULT_INCLUDE, type UserConfig, type UserRuleSetting } from './config.ts';
export { discoverFiles, stagedFiles, changedFiles } from './files.ts';
export { format, FORMATS, type Format, type FormatOptions } from './reporters.ts';
export { allRuleMeta, fileRules, projectRules } from './rules/index.ts';
export { computeHealth, severityPoints } from './score.ts';
export type * from './types.ts';
