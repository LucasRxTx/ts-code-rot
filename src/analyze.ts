import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { applyBaseline, type Baseline } from './baseline.ts';
import { toPosix } from './files.ts';
import { fileRules, projectRules, ruleMetaById, type ProjectFile } from './rules/index.ts';
import { countLoc } from './rules/misc.ts';
import { collectComments } from './rules/util.ts';
import { computeHealth, severityPoints } from './score.ts';
import { isGenerated } from './shared/generated.ts';
import { SEVERITY_RANK, type FileContext, type Finding, type RawFinding, type Report, type ResolvedConfig, type Severity } from './types.ts';

export interface AnalyzeInput {
  config: ResolvedConfig;
  /** Absolute paths of files to report on. */
  targets: string[];
  /** Extra absolute paths used only as a comparison corpus (e.g. for duplicate detection). */
  corpus?: string[];
  baseline?: Baseline;
}

function scriptKind(file: string): ts.ScriptKind {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function parseFile(absPath: string, root: string, text = fs.readFileSync(absPath, 'utf8')): Omit<ProjectFile, 'isTarget'> {
  const sourceFile = ts.createSourceFile(absPath, text, ts.ScriptTarget.Latest, true, scriptKind(absPath));
  return { file: toPosix(path.relative(root, absPath)), absPath, text, sourceFile };
}

interface Suppressions {
  file: Set<string> | 'all' | undefined;
  /** line (1-based) → rule ids, or 'all' */
  lines: Map<number, Set<string> | 'all'>;
}

const SUPPRESS = /code-rot-ignore(-file|-next-line|-line)?\b([^\n]*)/;

function parseSuppressions(sf: ts.SourceFile): Suppressions {
  const result: Suppressions = { file: undefined, lines: new Map() };
  for (const c of collectComments(sf)) {
    const m = SUPPRESS.exec(c.text);
    if (!m) continue;
    const ids = (m[2] ?? '').split('--')[0]!.split(/[\s,]+/).filter((s) => ruleMetaById.has(s));
    const scope: Set<string> | 'all' = ids.length > 0 ? new Set(ids) : 'all';
    const line = sf.getLineAndCharacterOfPosition(c.start).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(c.end).line + 1;
    if (m[1] === '-file') result.file = scope;
    else if (m[1] === '-line') result.lines.set(line, scope);
    else result.lines.set(endLine + 1, scope); // default & -next-line
  }
  return result;
}

const covers = (scope: Set<string> | 'all' | undefined, ruleId: string): boolean =>
  scope === 'all' || (scope !== undefined && scope.has(ruleId));

function toFindings(pf: ProjectFile, raw: RawFinding[]): Finding[] {
  const sf = pf.sourceFile;
  const sup = parseSuppressions(sf);
  const seen = new Map<string, number>();
  const out: Finding[] = [];
  for (const r of raw.sort((a, b) => a.start - b.start || a.ruleId.localeCompare(b.ruleId))) {
    const startLc = sf.getLineAndCharacterOfPosition(r.start);
    const endLc = sf.getLineAndCharacterOfPosition(Math.max(r.start, r.end));
    const line = startLc.line + 1;
    if (covers(sup.file, r.ruleId) || covers(sup.lines.get(line), r.ruleId)) continue;
    const lineStart = sf.getPositionOfLineAndCharacter(startLc.line, 0);
    const lineEnd = sf.text.indexOf('\n', lineStart);
    const snippet = sf.text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim();
    // Location references inside messages (e.g. "duplicated at a.ts:12") are dropped so baselines survive line moves.
    const stableMessage = r.message.replace(/(?:\bline |:)\d+/g, '');
    const key = `${r.ruleId}\0${pf.file}\0${snippet.replace(/\s+/g, ' ')}\0${stableMessage}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    out.push({
      ruleId: r.ruleId,
      severity: r.severity,
      file: pf.file,
      line,
      column: startLc.character + 1,
      endLine: endLc.line + 1,
      message: r.message,
      snippet: snippet.length > 160 ? snippet.slice(0, 159) + '…' : snippet,
      fingerprint: createHash('sha1').update(`${key}\0${n}`).digest('hex').slice(0, 16),
    });
  }
  return out;
}

function enabledSeverity(config: ResolvedConfig, ruleId: string): Severity | undefined {
  const severity = config.rules[ruleId]?.severity;
  return severity === 'off' ? undefined : severity;
}

function runFileRules(config: ResolvedConfig, pf: ProjectFile, bucket: RawFinding[]): void {
  for (const rule of fileRules) {
    const severity = enabledSeverity(config, rule.meta.id);
    if (!severity || !rule.check) continue;
    rule.check({
      file: pf.file,
      absPath: pf.absPath,
      text: pf.text,
      sourceFile: pf.sourceFile,
      options: config.rules[rule.meta.id]!.options,
      severity,
      report: (start, end, message, sev = severity) => bucket.push({ ruleId: rule.meta.id, severity: sev, start, end, message }),
    } satisfies FileContext);
  }
}

function runProjectRules(config: ResolvedConfig, files: ProjectFile[], raw: Map<ProjectFile, RawFinding[]>): void {
  for (const rule of projectRules) {
    const severity = enabledSeverity(config, rule.meta.id);
    if (!severity) continue;
    rule.checkProject(files, config.rules[rule.meta.id]!.options, (pf, f) => {
      raw.get(pf)?.push({ ruleId: rule.meta.id, severity: f.severity ?? severity, start: f.start, end: f.end, message: f.message });
    });
  }
}

export function analyze(input: AnalyzeInput): Report {
  const { config } = input;
  const targetSet = new Set(input.targets);
  const allPaths = [...new Set([...input.targets, ...(input.corpus ?? [])])].sort();
  const files: ProjectFile[] = allPaths
    .map((p) => ({ ...parseFile(p, config.root), isTarget: targetSet.has(p) }))
    .filter((f) => !isGenerated(f.text));
  const raw = new Map<ProjectFile, RawFinding[]>(files.filter((f) => f.isTarget).map((f) => [f, []]));

  for (const [pf, bucket] of raw) runFileRules(config, pf, bucket);
  runProjectRules(config, files, raw);

  const all = [...raw].flatMap(([pf, list]) => toFindings(pf, list));
  const { fresh, matched } = input.baseline ? applyBaseline(all, input.baseline) : { fresh: all, matched: 0 };
  fresh.sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.file.localeCompare(b.file) || a.line - b.line,
  );
  return buildReport(config, [...raw.keys()], fresh, matched);
}

function buildReport(config: ResolvedConfig, targets: ProjectFile[], findings: Finding[], baselined: number): Report {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  const perFile = new Map(targets.map((f) => [f.file, { file: f.file, loc: countLoc(f.text), points: 0, findings: 0 }]));
  const rules: Report['rules'] = {};
  let points = 0;
  for (const f of findings) {
    counts[f.severity]++;
    const p = severityPoints(f);
    points += p;
    const s = perFile.get(f.file);
    if (s) {
      s.points += p;
      s.findings++;
    }
    const meta = ruleMetaById.get(f.ruleId);
    if (meta && !rules[f.ruleId]) rules[f.ruleId] = { id: meta.id, description: meta.description, fix: meta.fix };
  }
  const loc = [...perFile.values()].reduce((n, f) => n + f.loc, 0);
  const { health, rotIndex } = computeHealth(points, loc);

  const failReasons: string[] = [];
  if (config.failOn !== 'none') {
    const threshold = SEVERITY_RANK[config.failOn];
    const blocking = findings.filter((f) => SEVERITY_RANK[f.severity] >= threshold).length;
    if (blocking > 0) failReasons.push(`${blocking} finding${blocking > 1 ? 's' : ''} at or above "${config.failOn}" severity`);
  }
  if (health < config.minScore) failReasons.push(`health ${health} is below the minimum of ${config.minScore}`);

  return {
    version: 1,
    root: config.root,
    filesAnalyzed: targets.length,
    loc,
    health,
    rotIndex,
    counts,
    findings,
    baselined,
    files: [...perFile.values()].filter((f) => f.findings > 0).sort((a, b) => b.points - a.points),
    passed: failReasons.length === 0,
    failReasons,
    rules,
  };
}
