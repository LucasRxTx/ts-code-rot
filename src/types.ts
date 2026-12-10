import type ts from 'typescript';

export type Severity = 'error' | 'warning' | 'info';
export type SeverityOrOff = Severity | 'off';

export const SEVERITY_RANK: Record<Severity, number> = { info: 1, warning: 2, error: 3 };

export interface Finding {
  ruleId: string;
  severity: Severity;
  /** Path relative to the analysis root, always using forward slashes. */
  file: string;
  line: number;
  column: number;
  endLine: number;
  message: string;
  /** Trimmed source text of the first offending line. */
  snippet: string;
  /** Stable id used by baselines; survives line moves. */
  fingerprint: string;
}

export interface RuleMeta {
  id: string;
  description: string;
  defaultSeverity: SeverityOrOff;
  /** Multiplier applied to severity points when computing the health score. */
  weight: number;
  /** Concrete remediation guidance; surfaced to LLMs in the `llm` format. */
  fix: string;
  /** Default options; users may override any key in config. */
  defaults?: Record<string, unknown>;
}

export interface RawFinding {
  ruleId: string;
  severity: Severity;
  /** 0-based character offsets into the file text. */
  start: number;
  end: number;
  message: string;
}

export interface FileContext {
  /** Relative path (posix) used in findings. */
  file: string;
  absPath: string;
  text: string;
  sourceFile: ts.SourceFile;
  options: Record<string, unknown>;
  severity: Severity;
  report(start: number, end: number, message: string, severity?: Severity): void;
}

export interface Rule {
  meta: RuleMeta;
  /** Per-file check. Project-level rules (duplication, unused code) implement `checkProject` instead. */
  check?(ctx: FileContext): void;
}

export interface RuleSetting {
  severity: SeverityOrOff;
  options: Record<string, unknown>;
}

export interface ResolvedConfig {
  root: string;
  include: string[];
  exclude: string[];
  failOn: Severity | 'none';
  minScore: number;
  baseline: string;
  rules: Record<string, RuleSetting>;
}

export interface FileSummary {
  file: string;
  loc: number;
  points: number;
  findings: number;
}

export interface Report {
  version: 1;
  root: string;
  filesAnalyzed: number;
  loc: number;
  /** 0–100, higher is healthier. Computed from new (non-baselined) findings. */
  health: number;
  /** Severity points per 100 lines of code. */
  rotIndex: number;
  counts: Record<Severity, number>;
  findings: Finding[];
  /** Findings that matched the baseline and are therefore not counted. */
  baselined: number;
  files: FileSummary[];
  passed: boolean;
  failReasons: string[];
  /** Metadata for every rule that produced a finding. */
  rules: Record<string, Pick<RuleMeta, 'id' | 'description' | 'fix'>>;
}
