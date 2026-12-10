# ts-code-rot

Two gates for TypeScript/JavaScript codebases, built to give LLM-written code a fast, machine-checkable signal to improve against in **pre-commit hooks**, **agent loops** and **CI**:

| Bin | Looks at | Answers |
|---|---|---|
| `code-rot` | each file on its own | "Is this code rotten?" Elided or stubbed code, swallowed errors, `any`, complexity, dead code, copy-paste… Gives a 0–100 health score and a pass/fail result. |
| `ts-codehealth` | the dependency graph across git history | "Is this change eroding the architecture?" New cycles, new cross-module edges, forbidden dependencies, duplication, and code growing faster than its tests. It's a ratchet: base vs head. |

They complement each other: `code-rot` catches local mess, `ts-codehealth` catches structural drift, and neither one's checks can be met by gaming the other's. Both exit 0 on pass, 1 when the code fails a check, and 2 when the tool itself errors.

> **Local only.** The package is `"private": true` and `prepublishOnly` refuses to publish. Install it from this folder or from a tarball (see below).

# code-rot

## What it detects

| Rule | Default | Catches |
|---|---|---|
| `placeholder-code` | error | LLM elisions such as `// ... rest of the code`, `// implementation goes here`, "In a real application…", and `throw new Error("Not implemented")` stubs |
| `empty-catch` | error | `catch {}`, `.catch(() => {})`, and other code that silently swallows errors |
| `debugger-statement` | error | leftover `debugger` |
| `hollow-test` | error | test cases that can't fail: assertions on constants (`assert.equal(1, 1)`, `expect(true).toBe(true)`) or on a value against itself; tests with no assertion at all are a warning. Custom assertion helpers are found by name (`assert*`, `expect*`, `verify*`, `check*`…) or by calling an assertion, or list them in `assertionFunctions` |
| `ts-suppression` | warning | `@ts-ignore`, `@ts-nocheck`, and `@ts-expect-error` or `eslint-disable` without a written reason |
| `unsafe-cast` | warning | `as any`, `as unknown as T` |
| `no-explicit-any` | warning | `any` annotations |
| `complexity` | warning | cyclomatic complexity > 10 (error at 2×) |
| `max-nesting` | warning | control flow nested more than 4 deep |
| `function-length` | warning | functions > 60 lines (error at 2×) |
| `max-params` | warning | more than 4 positional params |
| `file-length` | warning | files > 400 non-blank lines |
| `unreachable-code` | warning | statements after `return` / `throw` / `break` / `continue` |
| `nested-ternary` | warning | `a ? b : c ? d : e` |
| `commented-out-code` | warning | blocks of commented-out code (JSDoc examples are ignored) |
| `duplicate-code` | warning | copy-pasted blocks within and across files (Rabin–Karp over AST tokens) |
| `unused-code` | warning | unused imports, locals, and functions (TS checker, no module resolution needed) |
| `todo-comment` | info | TODO / FIXME / HACK / XXX |
| `console-statement` | info | `console.log` / `debug` / … (`error` and `warn` are allowed) |
| `non-null-assertion` | info | `foo!` |

Run `code-rot rules` to see this list from the CLI. Parsing uses the TypeScript compiler API, so strings, regexes, and templates never cause false matches. A 200k-line file takes about 4 seconds on a laptop.

### Score

Each finding is worth points: error = 10, warning = 3, info = 1, multiplied by the rule's weight. `rotIndex` is points per 100 lines of code, and `health = 100·e^(−rotIndex/10)`: 100 is clean, ~60 is noticeable rot, and under ~35 is heavy rot. Baselined findings don't count toward the score.

A run **fails** (exit code 1) when any new finding is at or above `failOn` (default `error`) or when health is below `minScore` (default 0, which turns the score check off). Exit code 2 means a usage or config error.

## Install (local)

```bash
cd ~/src/ts-code-rot && npm install && npm run build
```

Then, in the project you want to check, pick one:

```bash
npm install --save-dev ~/src/ts-code-rot
```

```bash
cd ~/src/ts-code-rot && npm run pack:local   # produces ts-code-rot-0.1.0.tgz
cd ~/my-app && npm install --save-dev ~/src/ts-code-rot/ts-code-rot-0.1.0.tgz
```

Installing from the folder creates a symlink, so a rebuild (`npm run build`) shows up right away. Installing from the tarball gives you a fixed snapshot. Requires Node ≥ 22.18.

## CLI

```text
code-rot [check] [paths...]     Analyse files (default: whole project)
code-rot baseline [paths...]    Accept current findings into the baseline file
code-rot rules                  List rules
code-rot init                   Write a starter code-rot.config.json
code-rot install-hook           Install .git/hooks/pre-commit running --staged

-f, --format <fmt>       pretty | json | llm | github | sarif   (or env CODE_ROT_FORMAT)
    --staged             Only files staged for commit
    --changed            Only files changed vs --base (default HEAD), incl. unstaged + untracked
    --base <ref>         e.g. origin/main
    --fail-on <level>    error | warning | info | none
    --min-score <n>      Fail if health < n
    --baseline <file> / --no-baseline
    --max-findings <n>   Limit printed findings (llm default 40)
-o, --output <file>
    --root <dir>         Project root (default: cwd); paths must be inside it
```

To analyse another project, pass `--root` (`code-rot --root ../other-repo`). A path outside the root is an error, and a whole-project run that matches no files prints a warning, so a misconfigured CI job can't pass silently.

In `--staged` and `--changed` modes, only the changed files are reported. Duplicate detection still compares them against the whole project, so code copied from an existing file is caught.

## Using it in a pre-commit hook

```bash
npx code-rot install-hook
```

This writes a `.git/hooks/pre-commit` that runs `npx --no-install code-rot --staged`. If you use husky or lefthook, add that command to your existing hook instead. The check reads files from the working tree.

## Using it in an LLM loop

The `llm` format starts with a verdict, lists findings worst-first with snippets, and ends with a short fix instruction for each rule that appeared. It also tells the agent not to "fix" findings by suppressing them.

A generic loop:

```bash
until npx code-rot --changed --format llm > rot.md; do
  your-agent "Fix the code rot described below.\n\n$(cat rot.md)"
done
```

**Claude Code Stop hook.** This blocks the agent from finishing while the code it changed has rot, and feeds the report back to it. In `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "npx --no-install code-rot --changed --format llm 1>&2 || exit 2" }
        ]
      }
    ]
  }
}
```

The hook exits with code 2 and prints the report on stderr, so Claude Code passes it to the model as feedback.

**As a library**:

```ts
import { runCodeRot, format } from 'ts-code-rot';

const { report } = runCodeRot({ root: repoDir, changed: true, baseline: false });
if (!report.passed) await agent.send(format(report, 'llm'));
```

`report` contains `health`, `rotIndex`, `counts`, `findings[]` (with `ruleId`, `severity`, `file`, `line`, `message`, `snippet`, and `fingerprint`), `passed`, and `failReasons`.

## Using it in CI

GitHub Actions with inline annotations:

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }   # --changed needs the base branch history
- run: npm ci
- run: npx code-rot --format github --changed --base origin/${{ github.base_ref }}
```

For code-scanning, use SARIF: `npx code-rot --format sarif -o code-rot.sarif`, then upload the file with `github/codeql-action/upload-sarif`.

### Adopting on an existing codebase

```bash
npx code-rot baseline           # writes .code-rot-baseline.json; commit it
```

Findings already in the baseline are hidden, and only new rot fails the run. Fingerprints are built from the rule, file, offending line text, and message, so they still match when code moves to a different line. Re-run `code-rot baseline` whenever you pay down debt.

## Configuration

Put the config in `code-rot.config.json`, or under `"codeRot"` in `package.json`:

```json
{
  "failOn": "error",
  "minScore": 60,
  "exclude": ["**/generated/**", "**/*.test.ts"],
  "rules": {
    "complexity": { "severity": "error", "max": 12 },
    "console-statement": "off",
    "duplicate-code": { "minTokens": 50, "minLines": 5, "normalizeIdentifiers": true },
    "empty-catch": { "allowWithComment": false },
    "unused-code": { "parameters": true }
  }
}
```

Each rule takes either a severity (`"error" | "warning" | "info" | "off"`) or an object with `severity` plus options. Unknown rule names cause an error, so typos don't go unnoticed. `node_modules`, `dist`, `build`, `out`, `coverage`, `.d.ts`, and `*.min.js` are always excluded.

### Inline suppression

```ts
// code-rot-ignore-next-line no-explicit-any -- third-party payload is untyped
const raw: any = await res.json();
legacyCall(); // code-rot-ignore-line console-statement
// code-rot-ignore-file duplicate-code
```

Without rule ids, a suppression covers every rule.

# ts-codehealth

This implements the "TypeScript Code-Health Gate" handoff spec. It measures the structural health of a codebase at any git revision and gates changes against a ratchet. Its metric names, CLI shape and JSON findings match the Python prototype `codehealth.py`.

```text
ts-codehealth history <repo> [--every 10] [--out health.csv] [--plot health.svg]
                             [--semantic] [--exclude ...] [--depth 1] [--config path]
ts-codehealth gate <repo> --base <rev> [--head WORKTREE|<rev>] [--json | --llm]
                          [--no-semantic] [--tol-pc 0.01] [--tol-dup 0.005]
                          [--tol-q 0.02] [--tol-mdl 0.05] [--max-dups 10] [--strict-resolution]
```

It reads every revision straight from git (`ls-tree` plus one `cat-file --batch` per snapshot) into an in-memory compiler host and never checks anything out. Module resolution uses that revision's own `tsconfig` files, including `paths` aliases, project references and workspace packages. `--head WORKTREE` (the default) reads uncommitted and untracked files, so an agent can gate a change before committing it.

### Metrics

| Metric | Meaning | Better |
|---|---|---|
| `units`, `edges` | source files after exclusions; resolved import edges (kinds: value, type, dynamic, reexport, require) | n/a |
| `propagation_cost` | mean share of the system reachable from a file (MacCormack) | lower |
| `cycles`, `units_in_cycles` | runtime-only dependency cycles (`import type` and `import()` don't count) | lower |
| `modularity_q` | Newman Q of the module partition | higher |
| `cross_module_edges` | distinct module → module pairs | lower |
| `mdl_bytes`, `tests`, `mdl_per_test` | brotli size of the normalised token stream, test cases that reach production code (see below), and their ratio | lower |
| `duplication` | share of tokens covered by a 60-token window that appears elsewhere | lower |
| `change_entropy`, `modules_per_commit` | (history only) how scattered the work between two samples was | lower |

**How tests are counted.** A test case is an `it(…)` / `test(…)` call or chain (`it.each(t)(…)` counts once) or `Deno.test(…)`, minus `skip`, `todo`, `describe` and hooks. It is found by name, so it works for Jest, Vitest, Mocha, node:test, Bun, Playwright and similar without configuration. A case is only *counted* if its body references production code: a value imported (directly or renamed) from a non-test file, or from a test helper that itself imports production code; a local variable or function derived from one; or an `import()` / `require()` of such a file. Type-only imports and test fixtures don't count. This stops an agent lowering `mdl_per_test` by padding with tests like `assert.equal(1, 1)`. Uncounted cases are listed in `--json` diagnostics (`ignored_tests`), and the gate notes on stderr when head has more of them than base. Paths under `test/`, `tests/`, `__tests__/`, `__mocks__/`, `spec/`, `e2e/`, `fixtures/`, and `*.test.*` / `*.spec.*` files are test code.

A module is, in order: an entry in the config's `modules` map; else the workspace package name in a monorepo; else the first folder after `src/`, `app/`, `lib/` or `packages/*/src/` (`--depth` folders deep).

### The gate

| Check | Fails when (head vs base) | Default | Severity |
|---|---|---|---|
| Propagation cost | rises by more than the tolerance (needs `minUnits` files) | 0.01 | fail |
| Units in cycles | rises at all | 0 | fail |
| New cycle | a runtime cycle contains a unit that wasn't in a cycle at base | n/a | fail |
| Duplication | rises by more than the tolerance | 0.005 | fail |
| Modularity Q | falls by more than the tolerance (needs `minUnits` files and two modules) | 0.02 | fail |
| MDL per test | rises by more than 5% (needs tests on both sides) | 5% | fail |
| All tests removed | base had counted tests, head has none | n/a | fail |
| No tests | head has no counted tests, with `--require-tests` | off | fail |
| Forbidden dependency | an edge matches a `forbid` rule | n/a | fail |
| New module dependency | a module → module pair is new | n/a | warn |
| New duplicate block | a duplicated block is new | up to `--max-dups` | warn |

There are no absolute thresholds, so it works on a messy legacy codebase from day one. Every finding carries file and line locations, for example:

```json
{ "kind": "new_cycle", "severity": "fail", "units": ["src/a.ts", "src/b.ts"],
  "edges": [{ "from": "src/a.ts", "to": "src/b.ts", "kind": "value", "line": 3 }, …] }
```

**Tests and structure.** Test files (`test/`, `tests/`, `__tests__/`, `spec/`, `e2e/`, `fixtures/`, `*.test.*`, `*.spec.*`) are left out of propagation cost, cycles, modularity and module dependencies, because tests import across modules by design. They still count for duplication, MDL and the test count.

**Not enough data is not a fail.** Some checks can't say anything useful, so the gate skips them and lists them as `not checked` (a `NOTE` line, a `not_checked` list in `--json`, a "Not checked" section in `--llm`) instead of passing silently or failing:

- **Fewer than `minUnits` files (default 10):** propagation cost and modularity are shares of all file pairs, so in a 4-file repo one new import moves propagation cost by about 0.06, six times the tolerance. Below the minimum they're skipped. New cycles, forbidden dependencies and new duplicate blocks are still checked at any size.
- **Fewer than two modules:** modularity is 0 by definition, so it's reported as `null` / `n/a`.
- **No tests:** `mdl_per_test` is `null` / `n/a` (an empty CSV cell), not a made-up ratio. No tests on either side is a note; base having tests and head having none is a fail, so deleting every test can't switch the check off. Use `--require-tests` (or `"requireTests": true`) to fail any head without tests, for example in an LLM loop.

The exit code stays 0 / 1 / 2, so `not checked` never breaks CI on its own.

`--json` is the machine-readable form (it adds `passed`, `not_checked` and resolver `diagnostics`). `--llm` is markdown with fix advice for each finding kind.

### Config: `codehealth.config.json`

The config is read from the working tree, so base and head are judged by the same rules.

```json
{
  "modules": { "src/ui/**": "ui", "src/domain/**": "domain", "src/db/**": "db" },
  "forbid": ["ui -> db", "domain -> ui", "domain -> db"],
  "exclude": ["src/legacy/**", "**/*.generated.ts"],
  "excludeTestsFromStructure": true,
  "tolerances": { "pc": 0.01, "dup": 0.005, "q": 0.02, "mdl": 0.05 },
  "maxDups": 10,
  "minUnits": 10,
  "requireTests": false
}
```

Files whose header carries a generated-code marker (`// Code generated … DO NOT EDIT.` or `@generated`) are skipped by both tools, wherever they live; they still take part in import resolution.

The config's `exclude` and `--exclude` add to the defaults (`node_modules`, `dist`, `build`, `out`, `coverage`, `.next`, `.nuxt`, `.turbo`, `.vercel`, `*.d.ts`, `__generated__`, `*.generated.*`, `vendor`, `*.min.js`). Each glob matches at any depth.

### Combining both tools

In a pre-commit hook or a Claude Code Stop hook:

```bash
npx --no-install code-rot --changed --format llm 1>&2 && npx --no-install ts-codehealth gate . --base HEAD --llm 1>&2 || exit 2
```

In CI:

```bash
npx ts-codehealth gate . --base origin/main --head HEAD --json > codehealth.json
```

Run `history` weekly to chart drift, and to tune the tolerances to your repo's normal per-commit noise:

```bash
npx ts-codehealth history . --every 10 --out health.csv --plot health.svg
```

### Performance

Measured on a laptop:
- On a synthetic 2,000-file repo, gating two snapshots takes about 7s in either mode (the spec's target is under 10s per snapshot).
- On a real 511-file repo, `history` with 5 samples takes about 4s.

Files that don't change between history samples are cached (by blob, and by parsed `SourceFile`).

### Where this deviates from the spec

- **Node ≥ 22.18**, not 20: Node 20 is end-of-life. The CLI uses `node:util` `parseArgs` instead of an argument-parser dependency, so the only runtime dependency is `typescript@~6.0.3`.
- **`export type { … } from`** counts as a `type` edge rather than `reexport`, because it's erased at runtime.
- **`--exclude` and config excludes add to the defaults** instead of replacing them, and they match at any depth (`dist/**` also covers `packages/x/dist/**`).
- **Workspace packages whose `main` points at build output** (`dist/…`, which isn't in git) fall back to `<pkg>/src/<subpath>`.
- **Semantic mode** passes every unit as a root with `noResolve`. That's faster, and it avoids TypeScript's recursive loader overflowing the stack on very large cycles. If the checker fails anyway, the gate keeps the syntactic edges and warns on stderr.
- **Extensions:** `--llm`, `--strict-resolution` (exit 2 if more than 2% of relative or aliased imports fail to resolve; the acceptance tests use it), plus `passed` and `diagnostics` in `--json`.
- **Test counting** also skips `test.describe` and hooks (`test.beforeEach`, …), not only `skip` and `todo`, and only counts cases that reference production code, so `tests` can be lower than your test runner's count.
- **Tests are left out of the structure metrics by default** (`excludeTestsFromStructure: true`): propagation cost, cycles, modularity, cross-module edges, new module dependencies and `forbid` rules look only at production code. Tests import across modules by design, so counting them made a repo's first test in `test/` a modularity regression. Duplication, MDL and test counts still include tests. Set it to `false` to get the spec's behaviour; propagation cost is then lower, because test files dilute it.
- **Undefined metrics are `null`** (empty CSV cells) where the spec's schema always has a number: `mdl_per_test` with no tests, `modularity_q` with one module. Small repos and missing tests produce `not checked` notes rather than findings, and removing every test is a new fail.
- **Open questions from the spec** are left as written: semantic edges are *added* to barrel edges, the window is 60 tokens, and there's no `layers` shorthand yet.

## Development

```bash
npm run check      # typecheck + tests (node --test, runs .ts natively)
npm run rot        # run code-rot on its own source
npm run build      # emit dist/
```

TypeScript is pinned to `~6.0.3` on purpose: TypeScript 7 (the native Go port) doesn't ship the classic JS compiler API. Everything that touches the compiler in `ts-codehealth` sits behind the `Frontend` interface (`src/codehealth/frontend/`), so a future TS 7 frontend is a single new implementation.

The tests include the spec's 14 acceptance scenarios (`test/codehealth.test.ts`), which build scripted git repos in temp directories, plus metric unit tests on hand-built graphs.
