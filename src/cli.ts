#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createBaseline, writeBaseline } from './baseline.ts';
import { CONFIG_FILE, STARTER_CONFIG } from './config.ts';
import { runCodeRot, type RunOptions, type RunResult } from './index.ts';
import { format, FORMATS, type Format } from './reporters.ts';
import { allRuleMeta } from './rules/index.ts';
import type { Severity } from './types.ts';

const HELP = `code-rot — detect code rot in TypeScript/JavaScript

Usage
  code-rot [check] [paths...]     Analyse files (default: whole project)
  code-rot baseline [paths...]    Accept current findings into the baseline file
  code-rot rules                  List rules and their default severities
  code-rot init                   Write a starter ${CONFIG_FILE}
  code-rot install-hook           Install a git pre-commit hook running --staged

Options
  -f, --format <fmt>       pretty | json | llm | github | sarif   (default: pretty; llm when CODE_ROT_FORMAT=llm)
      --staged             Only files staged for commit
      --changed            Only files changed vs --base (incl. unstaged + untracked)
      --base <ref>         Git ref for --changed (default: HEAD)
      --fail-on <level>    error | warning | info | none          (default: config or "error")
      --min-score <n>      Fail if health score is below n (0-100)
  -c, --config <file>      Config file (default: ${CONFIG_FILE} or package.json "codeRot")
      --baseline <file>    Baseline file (default: .code-rot-baseline.json if present)
      --no-baseline        Ignore the baseline
      --max-findings <n>   Limit findings printed (llm default: 40)
  -o, --output <file>      Write the report to a file instead of stdout
      --root <dir>         Project root (default: cwd)
      --no-color           Disable colours
  -h, --help               Show help
  -v, --version            Show version

Exit codes: 0 = passed, 1 = rot threshold exceeded, 2 = usage/config error.
`;

const SEVERITY_LEVELS = ['error', 'warning', 'info', 'none'];

function fail(message: string): never {
  process.stderr.write(`code-rot: ${message}\n`);
  process.exit(2);
}

function intOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) fail(`--${name} must be a number`);
  return n;
}

function readVersion(): string {
  const pkgPath = new URL('../package.json', import.meta.url);
  return (JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string }).version;
}

const HOOK = `#!/bin/sh
# Installed by code-rot. Blocks commits that introduce code rot in staged files.
npx --no-install code-rot --staged
`;

function installHook(root: string, force: boolean): void {
  const gitDir = path.join(root, '.git');
  if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) fail('no .git directory found in the project root');
  const hooksDir = path.join(gitDir, 'hooks');
  const hookPath = path.join(hooksDir, 'pre-commit');
  if (fs.existsSync(hookPath) && !force) {
    fail(`${path.relative(root, hookPath)} already exists; add "npx --no-install code-rot --staged" to it, or re-run with --force to overwrite`);
  }
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(hookPath, HOOK, { mode: 0o755 });
  process.stdout.write(`Installed ${path.relative(root, hookPath)}\n`);
}

function listRules(): string {
  const width = Math.max(...allRuleMeta.map((m) => m.id.length));
  return (
    allRuleMeta.map((m) => `${m.id.padEnd(width)}  ${String(m.defaultSeverity).padEnd(7)}  ${m.description}`).join('\n') + '\n'
  );
}

const CLI_OPTIONS = {
  format: { type: 'string', short: 'f' },
  staged: { type: 'boolean' },
  changed: { type: 'boolean' },
  base: { type: 'string' },
  'fail-on': { type: 'string' },
  'min-score': { type: 'string' },
  config: { type: 'string', short: 'c' },
  baseline: { type: 'string' },
  'no-baseline': { type: 'boolean' },
  'max-findings': { type: 'string' },
  output: { type: 'string', short: 'o' },
  root: { type: 'string' },
  'no-color': { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

type CliValues = ReturnType<typeof parseArgs<{ options: typeof CLI_OPTIONS; allowPositionals: true }>>['values'];

const COMMANDS = ['check', 'baseline', 'rules', 'init', 'install-hook'] as const;
type Command = (typeof COMMANDS)[number];

interface Cli {
  command: Command;
  paths: string[];
  o: CliValues;
  root: string;
}

function parseCli(argv: string[]): Cli {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: CLI_OPTIONS });
  } catch (err) {
    fail(`${(err as Error).message}\nRun "code-rot --help" for usage.`);
  }
  const { values: o, positionals } = parsed;
  const first = positionals[0] as Command | undefined;
  const explicit = first !== undefined && COMMANDS.includes(first);
  return {
    command: explicit ? first : 'check',
    paths: explicit ? positionals.slice(1) : positionals,
    o,
    root: path.resolve(o.root ?? process.cwd()),
  };
}

function writeStarterConfig(root: string, force: boolean): void {
  const file = path.join(root, CONFIG_FILE);
  if (fs.existsSync(file) && !force) fail(`${CONFIG_FILE} already exists (use --force to overwrite)`);
  fs.writeFileSync(file, JSON.stringify(STARTER_CONFIG, null, 2) + '\n');
  process.stdout.write(`Wrote ${CONFIG_FILE}\n`);
}

function validate(o: CliValues): Format {
  const fmt = (o.format ?? process.env['CODE_ROT_FORMAT'] ?? 'pretty') as Format;
  if (!FORMATS.includes(fmt)) fail(`unknown format "${fmt}" (expected ${FORMATS.join(', ')})`);
  if (o['fail-on'] && !SEVERITY_LEVELS.includes(o['fail-on'])) fail(`--fail-on must be one of ${SEVERITY_LEVELS.join(', ')}`);
  if (o.staged && o.changed) fail('use either --staged or --changed, not both');
  return fmt;
}

function toRunOptions({ command, paths, o, root }: Cli): RunOptions {
  const config: RunOptions['config'] = {};
  if (o['fail-on']) config.failOn = o['fail-on'] as Severity | 'none';
  const minScore = intOption(o['min-score'], 'min-score');
  if (minScore !== undefined) config.minScore = minScore;
  return {
    root,
    paths,
    staged: o.staged,
    changed: o.changed,
    base: o.base,
    configPath: o.config,
    // `baseline` regenerates the file from scratch, so it must not filter by the old one.
    baseline: o['no-baseline'] || command === 'baseline' ? false : o.baseline,
    config,
  };
}

function analyse(cli: Cli): RunResult {
  try {
    return runCodeRot(toRunOptions(cli));
  } catch (err) {
    fail((err as Error).message);
  }
}

function saveBaseline(cli: Cli): void {
  const { report, config } = analyse(cli);
  const file = path.resolve(cli.root, cli.o.baseline ?? config.baseline);
  writeBaseline(file, createBaseline(report.findings));
  process.stdout.write(`Baselined ${report.findings.length} findings into ${path.relative(cli.root, file)}\n`);
}

function check(cli: Cli): void {
  const { o, root } = cli;
  const fmt = validate(o);
  const { report } = analyse(cli);
  const color = !o['no-color'] && !o.output && process.stdout.isTTY === true && !process.env['NO_COLOR'];
  const text = format(report, fmt, { color, maxFindings: intOption(o['max-findings'], 'max-findings') });
  if (o.output) fs.writeFileSync(path.resolve(root, o.output), text);
  else process.stdout.write(text);
  // Only the whole-project scan is suspicious when empty: --staged / --changed legitimately find nothing.
  if (report.filesAnalyzed === 0 && !o.staged && !o.changed) {
    process.stderr.write(`code-rot: warning: no files matched under ${root}; check --root, include and exclude\n`);
  }
  process.exitCode = report.passed ? 0 : 1;
}

const HANDLERS: Record<Command, (cli: Cli) => void> = {
  check,
  baseline: saveBaseline,
  rules: () => process.stdout.write(listRules()),
  init: (cli) => writeStarterConfig(cli.root, cli.o.force === true),
  'install-hook': (cli) => installHook(cli.root, cli.o.force === true),
};

function main(argv: string[]): void {
  const cli = parseCli(argv);
  if (cli.o.help) process.stdout.write(HELP);
  else if (cli.o.version) process.stdout.write(readVersion() + '\n');
  else HANDLERS[cli.command](cli);
}

main(process.argv.slice(2));
