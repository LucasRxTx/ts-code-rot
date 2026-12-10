import { allRuleMeta } from './rules/index.ts';
import type { Finding, Report, Severity } from './types.ts';

export const FORMATS = ['pretty', 'json', 'llm', 'github', 'sarif'] as const;
export type Format = (typeof FORMATS)[number];

export interface FormatOptions {
  color?: boolean;
  /** Cap on findings listed (all are still counted). */
  maxFindings?: number;
}

export function format(report: Report, fmt: Format, opts: FormatOptions = {}): string {
  switch (fmt) {
    case 'json':
      return JSON.stringify(report, null, 2) + '\n';
    case 'llm':
      return formatLlm(report, opts.maxFindings ?? 40);
    case 'github':
      return formatGithub(report);
    case 'sarif':
      return JSON.stringify(toSarif(report), null, 2) + '\n';
    default:
      return formatPretty(report, opts);
  }
}

function groupByFile(findings: Finding[]): Map<string, Finding[]> {
  const map = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = map.get(f.file);
    if (list) list.push(f);
    else map.set(f.file, [f]);
  }
  for (const list of map.values()) list.sort((a, b) => a.line - b.line || a.column - b.column);
  return map;
}

function countsLine(report: Report): string {
  const { error, warning, info } = report.counts;
  return `${error} error${error === 1 ? '' : 's'}, ${warning} warning${warning === 1 ? '' : 's'}, ${info} info`;
}

// ---------------------------------------------------------------- pretty

function formatPretty(report: Report, opts: FormatOptions): string {
  const c = opts.color ? colors : noColors;
  const sevColor: Record<Severity, (s: string) => string> = { error: c.red, warning: c.yellow, info: c.blue };
  const shown = report.findings.slice(0, opts.maxFindings ?? Infinity);
  const out: string[] = [];
  for (const [file, list] of groupByFile(shown)) {
    out.push(c.underline(file));
    for (const f of list) {
      const loc = `${f.line}:${f.column}`.padEnd(8);
      out.push(`  ${c.dim(loc)} ${sevColor[f.severity](f.severity.padEnd(7))} ${f.message} ${c.dim(f.ruleId)}`);
    }
    out.push('');
  }
  if (shown.length < report.findings.length) out.push(c.dim(`… ${report.findings.length - shown.length} more findings not shown`), '');
  const healthColor = healthColorFor(report.health, c);
  out.push(
    `${c.bold('code-rot')}  health ${healthColor(c.bold(String(report.health)))}/100  ·  ${countsLine(report)}  ·  ${report.filesAnalyzed} files, ${report.loc} loc` +
      (report.baselined > 0 ? c.dim(`  ·  ${report.baselined} baselined`) : ''),
  );
  out.push(report.passed ? c.green('✔ passed') : c.red(`✖ failed: ${report.failReasons.join('; ')}`));
  return out.join('\n') + '\n';
}

function healthColorFor(health: number, c: typeof colors): (s: string) => string {
  if (health >= 80) return c.green;
  if (health >= 50) return c.yellow;
  return c.red;
}

const wrap = (open: number, close: number) => (s: string) => `\u001b[${open}m${s}\u001b[${close}m`;
const colors = {
  red: wrap(31, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  green: wrap(32, 39),
  dim: wrap(2, 22),
  bold: wrap(1, 22),
  underline: wrap(4, 24),
};
const identity = (s: string): string => s;
const noColors: typeof colors = { red: identity, yellow: identity, blue: identity, green: identity, dim: identity, bold: identity, underline: identity };

// ---------------------------------------------------------------- llm

/**
 * Compact markdown written as instructions for a coding agent: verdict first, then findings worst-first,
 * then one remediation note per rule (instead of repeating it on every finding).
 */
function formatLlm(report: Report, maxFindings: number): string {
  if (report.findings.length === 0) {
    return `# code-rot: PASS (health ${report.health}/100)\n\nNo code rot found in ${report.filesAnalyzed} files.\n`;
  }
  const shown = report.findings.slice(0, maxFindings);
  const out = [...llmHeader(report), ...llmFindings(shown)];
  if (shown.length < report.findings.length) {
    out.push(`(${report.findings.length - shown.length} more findings omitted; fix these first and re-run.)`, '');
  }
  out.push('## How to fix');
  for (const id of new Set(shown.map((f) => f.ruleId))) {
    const r = report.rules[id];
    if (r) out.push(`- **${id}**: ${r.fix}`);
  }
  return out.join('\n') + '\n';
}

function llmHeader(report: Report): string[] {
  const out = [
    `# code-rot: ${report.passed ? 'PASS (with findings)' : 'FAIL'} — health ${report.health}/100`,
    '',
    `${countsLine(report)} across ${report.files.length} of ${report.filesAnalyzed} files.`,
  ];
  if (!report.passed) out.push(`Blocking: ${report.failReasons.join('; ')}.`);
  out.push(
    '',
    'Fix the findings below, starting with errors. Change the code itself — do not add suppression comments, ' +
      'disable rules, or delete tests to make findings disappear. Preserve existing behaviour.',
    '',
  );
  return out;
}

function llmFindings(findings: Finding[]): string[] {
  const out: string[] = [];
  for (const [file, list] of groupByFile(findings)) {
    out.push(`## ${file}`);
    for (const f of list) {
      out.push(`- L${f.line} [${f.severity}] ${f.ruleId}: ${f.message}`);
      if (f.snippet && f.ruleId !== 'file-length') out.push(`  \`${f.snippet.replace(/`/g, "'")}\``);
    }
    out.push('');
  }
  return out;
}

// ---------------------------------------------------------------- github

const GH_LEVEL: Record<Severity, string> = { error: 'error', warning: 'warning', info: 'notice' };

const ghEscapeData = (s: string): string => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const ghEscapeProp = (s: string): string => ghEscapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

function formatGithub(report: Report): string {
  const lines = report.findings.map(
    (f) =>
      `::${GH_LEVEL[f.severity]} file=${ghEscapeProp(f.file)},line=${f.line},endLine=${f.endLine},col=${f.column},title=${ghEscapeProp(`code-rot/${f.ruleId}`)}::${ghEscapeData(f.message)}`,
  );
  lines.push(`code-rot: health ${report.health}/100 · ${countsLine(report)} · ${report.passed ? 'passed' : 'failed: ' + report.failReasons.join('; ')}`);
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------- sarif

const SARIF_LEVEL: Record<Severity, string> = { error: 'error', warning: 'warning', info: 'note' };

function toSarif(report: Report): unknown {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'code-rot',
            rules: allRuleMeta.map((m) => ({
              id: m.id,
              shortDescription: { text: m.description },
              help: { text: m.fix },
            })),
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: SARIF_LEVEL[f.severity],
          message: { text: f.message },
          partialFingerprints: { codeRot: f.fingerprint },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: { startLine: f.line, startColumn: f.column, endLine: f.endLine },
              },
            },
          ],
        })),
      },
    ],
  };
}
