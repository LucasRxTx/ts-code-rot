import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCodeRot, type RunOptions, type UserConfig } from '../src/index.ts';
import { allRuleMeta } from '../src/rules/index.ts';
import type { Finding } from '../src/types.ts';

export function tempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-rot-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

export function scan(files: Record<string, string>, config: UserConfig = {}, extra: Partial<RunOptions> = {}) {
  const root = tempProject(files);
  return runCodeRot({ root, config, baseline: false, ...extra }).report;
}

/** Scan a single file with only one rule enabled. */
export function only(ruleId: string, code: string, options: Record<string, unknown> = {}, file = 'a.ts'): Finding[] {
  const report = scan({ [file]: code }, { rules: allOffExcept(ruleId, options) });
  return report.findings;
}

export function allOffExcept(ruleId: string, options: Record<string, unknown> = {}): UserConfig['rules'] {
  const rules: NonNullable<UserConfig['rules']> = {};
  for (const m of allRuleMeta) rules[m.id] = 'off';
  const meta = allRuleMeta.find((m) => m.id === ruleId);
  if (!meta) throw new Error(`no rule ${ruleId}`);
  rules[ruleId] = { severity: meta.defaultSeverity === 'off' ? 'warning' : meta.defaultSeverity, ...options };
  return rules;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
}
