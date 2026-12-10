import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** A failure of the tool itself (bad revision, git missing, unparseable config). Exits 2, never 1. */
export class ToolError extends Error {}

export const WORKTREE = 'WORKTREE';

export interface TreeEntry {
  path: string;
  /** Blob hash, or undefined for working-tree files. */
  blob?: string;
}

function run(repo: string, args: string[], input?: string | Buffer): Buffer {
  const res = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: repo,
    input,
    maxBuffer: 1 << 30,
  });
  if (res.error) throw new ToolError(`could not run git: ${res.error.message}`);
  if (res.status !== 0) {
    throw new ToolError(`git ${args.join(' ')} failed: ${res.stderr.toString().trim()}`);
  }
  return res.stdout;
}

const splitZ = (buf: Buffer): string[] => buf.toString('utf8').split('\0').filter(Boolean);

export function repoRoot(dir: string): string {
  if (!fs.existsSync(dir)) throw new ToolError(`repository not found: ${dir}`);
  return fs.realpathSync(run(dir, ['rev-parse', '--show-toplevel']).toString().trim());
}

/** Resolve a revision to a commit hash, or throw a ToolError. */
export function resolveCommit(repo: string, rev: string): string {
  const res = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { cwd: repo });
  const sha = res.stdout?.toString().trim();
  if (res.status !== 0 || !sha) throw new ToolError(`unknown revision: ${rev}`);
  return sha;
}

/** Every file at a revision with its blob hash (`git ls-tree -r -z`). */
export function listTree(repo: string, rev: string): TreeEntry[] {
  // Each record: "<mode> <type> <hash>\t<path>"
  return splitZ(run(repo, ['ls-tree', '-r', '-z', rev])).flatMap((rec) => {
    const tab = rec.indexOf('\t');
    const [, type, blob] = rec.slice(0, tab).split(' ');
    return type === 'blob' ? [{ path: rec.slice(tab + 1), blob }] : [];
  });
}

/** Tracked and untracked (non-ignored) files in the working tree that still exist on disk. */
export function listWorktree(repo: string): TreeEntry[] {
  return splitZ(run(repo, ['ls-files', '-co', '--exclude-standard', '-z']))
    .filter((p) => fs.existsSync(path.join(repo, p)))
    .map((p) => ({ path: p }));
}

/** Read many blobs with a single `git cat-file --batch` process. */
export function readBlobs(repo: string, blobs: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (blobs.length === 0) return out;
  const buf = run(repo, ['cat-file', '--batch'], blobs.join('\n') + '\n');
  let pos = 0;
  for (const requested of blobs) {
    const nl = buf.indexOf(0x0a, pos);
    const header = buf.toString('utf8', pos, nl);
    pos = nl + 1;
    if (header.endsWith(' missing')) continue;
    const size = Number(header.split(' ')[2]);
    out.set(requested, buf.toString('utf8', pos, pos + size));
    pos += size + 1; // content is followed by a newline
  }
  return out;
}

export function readWorktreeFile(repo: string, rel: string): string {
  return fs.readFileSync(path.join(repo, rel), 'utf8');
}

export interface CommitInfo {
  sha: string;
  date: string;
  files: string[];
}

/** First-parent history, oldest first, with the files each commit changed relative to its first parent. */
export function firstParentLog(repo: string, rev = 'HEAD'): CommitInfo[] {
  const text = run(repo, [
    'log',
    '--first-parent',
    '--diff-merges=first-parent',
    '--reverse',
    '--name-only',
    '--format=%x01%H%x00%cI',
    rev,
  ]).toString('utf8');
  return text
    .split('\x01')
    .filter(Boolean)
    .map((chunk) => {
      const [head = '', ...rest] = chunk.split('\n');
      const [sha = '', date = ''] = head.split('\0');
      return { sha, date, files: rest.map((l) => l.trim()).filter(Boolean) };
    });
}
