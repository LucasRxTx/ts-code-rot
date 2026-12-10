import fs from 'node:fs';
import type { Finding } from './types.ts';

export interface BaselineEntry {
  fingerprint: string;
  ruleId: string;
  file: string;
  message: string;
}

export interface Baseline {
  version: 1;
  entries: BaselineEntry[];
}

export function createBaseline(findings: Finding[]): Baseline {
  const entries = findings
    .map(({ fingerprint, ruleId, file, message }) => ({ fingerprint, ruleId, file, message }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.ruleId.localeCompare(b.ruleId) || a.fingerprint.localeCompare(b.fingerprint));
  return { version: 1, entries };
}

export function readBaseline(file: string): Baseline | undefined {
  if (!fs.existsSync(file)) return undefined;
  const json = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Baseline>;
  if (json.version !== 1 || !Array.isArray(json.entries)) throw new Error(`Unrecognised baseline format in ${file}`);
  return json as Baseline;
}

export function writeBaseline(file: string, baseline: Baseline): void {
  fs.writeFileSync(file, JSON.stringify(baseline, null, 2) + '\n');
}

/** Split findings into ones already accepted by the baseline and new ones. */
export function applyBaseline(findings: Finding[], baseline: Baseline): { fresh: Finding[]; matched: number } {
  const known = new Set(baseline.entries.map((e) => e.fingerprint));
  const fresh = findings.filter((f) => !known.has(f.fingerprint));
  return { fresh, matched: findings.length - fresh.length };
}
