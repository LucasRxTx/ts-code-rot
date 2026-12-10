import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from './types.ts';

export const toPosix = (p: string): string => p.split(path.sep).join('/');

function isExcluded(rel: string, config: ResolvedConfig): boolean {
  return config.exclude.some((g) => path.matchesGlob(rel, g));
}

function isIncluded(rel: string, config: ResolvedConfig): boolean {
  return config.include.some((g) => path.matchesGlob(rel, g)) && !isExcluded(rel, config);
}

/** All analysable files under the root (or under the given paths), as absolute paths. */
export function discoverFiles(config: ResolvedConfig, paths: string[] = []): string[] {
  const out = new Set<string>();
  const roots = paths.length > 0 ? paths.map((p) => path.resolve(config.root, p)) : [config.root];
  for (const r of roots) {
    const stat = fs.statSync(r, { throwIfNoEntry: false });
    if (!stat) throw new Error(`Path not found: ${path.relative(config.root, r) || r}`);
    if (path.relative(config.root, r).startsWith('..')) {
      throw new Error(`Path is outside the project root (${config.root}): ${r}. Pass --root <dir> to analyse another project.`);
    }
    if (stat.isFile()) {
      // Explicitly named files are analysed even if they don't match `include`, but excludes still apply.
      const rel = toPosix(path.relative(config.root, r));
      if (!isExcluded(rel, config)) out.add(r);
      continue;
    }
    const matches = fs.globSync(config.include, {
      cwd: r,
      exclude: (name: string) => {
        const rel = toPosix(path.relative(config.root, path.resolve(r, name)));
        return isExcluded(rel, config) || isExcluded(rel + '/', config);
      },
    });
    for (const m of matches) {
      const abs = path.resolve(r, m);
      if (isIncluded(toPosix(path.relative(config.root, abs)), config)) out.add(abs);
    }
  }
  return [...out].sort();
}

function git(root: string, args: string[]): string[] {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new Error(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`, { cause: err });
  }
}

function gitTopLevel(root: string): string {
  return git(root, ['rev-parse', '--show-toplevel'])[0] ?? root;
}

/** Files staged for commit (added/copied/modified/renamed). */
export function stagedFiles(config: ResolvedConfig): string[] {
  const top = gitTopLevel(config.root);
  return filterGitPaths(top, git(config.root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']), config);
}

/** Files changed relative to `base` (committed, staged, or unstaged), plus untracked files. */
export function changedFiles(config: ResolvedConfig, base: string): string[] {
  const top = gitTopLevel(config.root);
  const changed = git(config.root, ['diff', '--name-only', '--diff-filter=ACMR', base]);
  const untracked = git(config.root, ['ls-files', '--others', '--exclude-standard', '--full-name']);
  return filterGitPaths(top, [...changed, ...untracked], config);
}

function filterGitPaths(top: string, rels: string[], config: ResolvedConfig): string[] {
  const out = new Set<string>();
  // git reports real paths; the root may be reached through a symlink (e.g. /var → /private/var on macOS).
  const realRoot = fs.realpathSync(config.root);
  const realTop = fs.realpathSync(top);
  for (const r of rels) {
    const rel = toPosix(path.relative(realRoot, path.resolve(realTop, r)));
    const abs = path.resolve(config.root, rel);
    if (rel.startsWith('../')) continue;
    if (isIncluded(rel, config) && fs.existsSync(abs)) out.add(abs);
  }
  return [...out].sort();
}
