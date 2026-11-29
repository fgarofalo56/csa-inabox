# `scripts/measure` — measurements that cannot silently return a fake zero

## Why this exists

On 2026-08-23, three separate "clean" results turned out to be **queries that never ran**, and
every one was indistinguishable from a real answer:

| # | What was reported | What was true |
|---|---|---|
| 1 | Seven container apps at **0 requests, rc=0** | `R=$(az … \| tr -d '\r'); RC=$?` read **`tr`'s** status. az had failed. |
| 2 | Metric values of **`null`**, read as zero | Git Bash rewrote the leading-slash ARM id into a Windows path; az answered *"usage error"* |
| 3 | Twenty PRs at **`0/0/0` checks** | `gh api` returned **HTTP 403** (secondary rate limit) and a jq default produced zeros |

A fourth shape showed up in a mutation harness: `spawnSync(shell:true)` with a forward-slash
`.CMD` **returned rc=1 without launching anything**, so two mutations read as "CAUGHT" over a
suite that never executed.

**Every one was caught only by a positive control.** Without one, *"no data"* and *"no activity"*
are the same string — and the wrong reading is always the more convenient one.

Discipline does not fix this; a type does.

## The rules the library enforces

| | Rule |
|---|---|
| **R1** | A failed command **never yields a value**. It throws. There is no default. |
| **R2** | Exit status comes from the **subject process**, never a pipeline. Nothing here pipes. |
| **R3** | **No shell**, so no MSYS path mangling. ARM ids pass through untouched. |
| **R4** | `null` / missing / unparseable is **`UNKNOWN`**, a distinct state from `0`. |
| **R5** | A **zero is refused** unless a positive control proves the query path works. |
| **R6** | A **saturated page is not a complete set.** `checkRuns` paginates and refuses to report counts from a short read against a known `total_count`. |
| **R7** | A **green check may have executed nothing.** `checkRunHollowness` answers that separately from the conclusion. |

R5 is the load-bearing one. `measureWithControl` will not return a number at all if the control
is zero, `UNKNOWN`, or throws:

```js
import { measureWithControl, metricTotal, UNKNOWN } from './measure.mjs';

measureWithControl({
  label: 'loom-activator requests',
  subject: () => metricTotal(activatorId, 'Requests', since),
  control: () => metricTotal(consoleId,   'Requests', since),  // known-live
  controlLabel: 'loom-console requests',
});
// -> { value: 0, control: { value: 2766 } }   a zero you can quote
// -> throws                                    if the control is also 0
```

## Files

| File | Purpose |
|---|---|
| `measure.mjs` | The library. `run`, `runJson`, `az`, `gh`, `metricTotal`, `checkRuns`, `measureWithControl`, `UNKNOWN`. |
| `cmd-quote.mjs` | Pure quoting for a `cmd.exe` command line. No process execution, so it is testable without spawning anything — and keeping it out of the module holding the `spawnSync` sink is deliberate (see the note in the file). |
| `measure.test.mjs` | Proves each rule fires. Carries positive controls so it cannot pass vacuously. |
| `cmd-quote.test.mjs` | The quoting rules: what gets quoted, what is REFUSED (`%`, CR/LF), and the trailing-backslash doubling that stops a path swallowing later arguments. |
| `measurement-guard.test.mjs` | Tests the PreToolUse hook (see below). |
| `__tests__/measure-injection.test.mjs` | The executable half of the CodeQL alert 983 triage (`js/indirect-command-line-injection`). Runs the injection matrix through the real code path, drives the exported `run` end to end to pin that the spawned executable is the allowlist's literal and not the caller's string (#3985), and carries nine `SHAPE:` assertions for properties no behavioural test can see — a frozen vocabulary for `spawnPlan`, a single top-level ORIGIN for every name it calls, and zero ambient globals plus a frozen `process.<member>` population across `measure.mjs` **and** `cmd-quote.mjs`. **Read its header before trusting it, and read the "what these guards cannot do" section in particular: they catch regression and decay, not a deliberate reintroduction, and four rounds of review each defeated the previous round by moving one scope outward. 4 of its 25 tests are win32-only and SKIP on every CI lane this repo has.** The `__tests__/` location is the one thing here that breaks the flat `*.test.mjs` convention — it was mandated by the lane brief that added the file, not chosen. Discovery does not care (see below). |
| `mutate.mjs` | Breaks each guard and asserts the suite goes RED. **Not** named `*.test.mjs` on purpose — it rewrites files, so CI must not discover it as a suite. Its `SUITE` is `measure.test.mjs` only; the injection suite's arms live in `__tests__/injection-arms.mjs`. |
| `__tests__/injection-arms.mjs` | The same idea for the injection suite, and the reason its header's arm table is now checkable rather than quotable. 34 arms, each carrying the verdict the table claims, per column; the run **fails if reality diverges in either direction** — a documented CAUGHT that survives *and* a documented SURVIVED that starts failing both go red. Eight of the arms mutate the GUARDS rather than the subject — two of which found real vacuity holes in the round-4 tests, closed before the arms were recorded. Copies to `mkdtemp` instead of rewriting the tree, which is what lets the SUITE itself be a subject. **Refuses to run on a non-win32 host** rather than compare a linux column against `win32` expectations. Also not `*.test.mjs`, for the same reason as `mutate.mjs`. |
| `drain-status.mjs` | Worked example: PR merge-readiness. A failed read prints `QUERY-FAILED` **with the reason** and exits non-zero, so it cannot be quoted as a state. The bash version it replaced reported `0/0/0` for twenty PRs during an HTTP 403. |
| `red-tally.mjs` | Names the red checks across PRs to expose a shared cause. Reports `cancelled` **separately** from `failed` — a cancelled check did not finish, so it is UNKNOWN, not a verdict. Flattening them made a one-file docs PR look broken. |
| `estate-resume.mjs` | Undoes the 2026-08-23 **Commercial** pause. `--dry-run` by default; `--apply` to act. Scope is a **fixed list**, never discovered — only 1 of the 13 Container App environments in these subscriptions is Loom's. Every action verifies its own outcome and it is idempotent. **It REFUSES to run unless `az account show` reports `environmentName == AzureCloud`** (#4149) — see below. |
| `apiplane/` | Instruments for the Loom API & AI Gateway Plane W0 spike (PRP `loom-api-gateway-plane`, `apigw-W00`). `w0-apim-probe.mjs` plus its `_w0-*.mjs` modules measure APIM telemetry categories, policy authoring, the MCP API type, Entra Agent ID and Graph, named-value propagation latency and Foundry model availability; the `apiplane-w0-gov-probe` and `apiplane-w0-commercial-probe` workflows run it in GCC-High and Commercial. `retail-prices-coverage.mjs` counts Azure Retail Prices rows for Government against Commercial. Every cell is `measured`, `not-measured:<reason>` or `unknown:<reason>`, each family carries positive controls, and a failed query is never printed as 0 (R1, R5). |

## Launching `az` / `gh` on Windows — three ways to get a fake result

The library exists for `az` and `gh`, which are `.cmd` shims. Getting them launched is fiddly
enough that it shipped **broken**, and the tests did not catch it because they all spawn
`node.exe`:

| approach | what happens |
|---|---|
| `shell:false` on a `.cmd` | Node ≥ 20 throws **EINVAL** (CVE-2024-27980 mitigation) |
| `shell:true` with a **forward-slash** path | fails to launch and **still returns rc=1** — reads as a genuine non-zero verdict |
| `shell:true` with args | Node **DEP0190**: args are concatenated, not escaped, so a value with a space silently changes the command |

The working form is `cmd.exe /d /s /c` with a hand-quoted command line and
`windowsVerbatimArguments`. The quoting lives in `cmd-quote.mjs` — a pure module with no
process execution — so this path has coverage that does not depend on `az` being installed,
or on running Windows at all. `spawnPlan` is deliberately **not** exported: exporting it made
the parameter an external taint source and was itself a defect.

The outer quote pair around the command line is **structurally pinned** by
`SHAPE: the cmd.exe command line keeps its outer quote pair`. Be precise about what that
buys: it holds the documented structure in place, it does **not** prove cmd.exe misbehaves
without it. Nothing in this repo measures that, because nothing in this repo runs on Windows.

```bash
node --test scripts/measure/measure.test.mjs \
             scripts/measure/cmd-quote.test.mjs \
             scripts/measure/measurement-guard.test.mjs \
             scripts/measure/__tests__/measure-injection.test.mjs
node scripts/measure/mutate.mjs      # every arm must report CAUGHT
node scripts/measure/__tests__/injection-arms.mjs   # every arm must match its documented verdict
```

On Windows that is **162 tests, 0 skipped** — MEASURED, `rc=0`, with the exact command
block above, at the commit that added this line: 96 `measurement-guard` + 32 `measure`
+ 25 `measure-injection` + 9 `cmd-quote`. It was 94 before the `python-dash-repl`
rule landed.

**Treat that number as a re-measurement instruction, not a fact.** It has moved
94 → 152 → 156 → 160 → 162, and **twice it was stale before the commit that wrote it
had finished** — the 152, and then the 156, which a reviewer re-derived as 160 with the
drift introduced by a later commit **on this same branch**. Run the block above rather
than trusting the figure; if they disagree, the block is right. A stale count in a file
whose subject is false measurement is the defect it documents, and it has now been that
defect three times.

The per-suite breakdown is given above for the same reason the guards assert row sets
rather than bare counts: a total that drifts tells you nothing about WHERE, and the four
numbers fail separately.

On a Linux CI runner it is four fewer, with the win32-only cmd.exe tests skipped — derived
from the measured total and the measured skip set, not observed on a Linux host. Forcing
`process.platform` to `'linux'` on a Windows box reports 5 skipped, because the one test
that spawns a real child refuses to run under a forged platform — see the injection suite's
header for exactly which properties survive the Linux lane and which do not.

> An earlier revision corrected the headline count and left two figures DERIVED from it
> behind: "derived from the measured 94", and "89 pass / 5 skipped", which sums to the old
> total. Correcting a number without correcting what was derived from it leaves the
> arithmetic pointing at the retracted value, which is harder to spot than the original
> error — so the derived figures here are stated as relationships rather than as numbers.

`injection-arms.mjs` **refuses to run on a non-win32 host** (`rc=2`). Its `win32` column
means "the un-forced column on this host", which on an ubuntu runner would silently be
linux — so every `win32` verdict would be compared against the wrong column. That is
also why it is not wired into `guardrails`, where every lane is Linux: a gate that
reports verdicts it never measured is worse than no gate. Closing it needs an ubuntu
host to derive a second expectation set from, which this lane has never had.

## The boundary guard in `estate-resume.mjs` (#4149)

`estate-resume.mjs` is **Commercial-only, by construction**: `rg-csa-loom-admin-centralus`,
`rg-csa-loom-dlz-default-centralus` and `adx-csa-loom-z52x3p` are that estate's resources
and nothing else. It used to resolve each one's subscription *by resource name* against
whatever cloud the ambient `az` session happened to be on, with **nothing reading the active
cloud before the first mutation**. An operator who had run `az cloud set --name
AzureUSGovernment`, intending to resume Gov, got one of two outcomes and could not tell them
apart from the report: every row failing for a reason that looks like RBAC, or — with both
credential sets cached — the **Commercial** estate silently mutated while the transcript said
nothing about which boundary it had acted on.

Three properties close it, and each is proved by
`scripts/ci/__tests__/estate-resume-boundary-guard.test.mjs`:

1. **Fail closed before the first mutation.** `az account show` is read and
   `environmentName` must be exactly `AzureCloud`. A sovereign cloud, an empty answer, or an
   `az` that would not run all refuse — and refuse **on `--dry-run` too**, because a dry-run
   report about the wrong boundary is the report the operator would then act on.
   UNKNOWN is a refusal, never a pass.
2. **Every line names the boundary and the subscription**, so a pasted transcript is
   self-describing. The cloud in that tag is the **measured** value, not the constant.
3. **`subFor` refuses an ambiguous or unexpected resolution.** It no longer takes `limit 1`
   from a name-only query. The row's resource group must be the one the script is about to
   pass to `-g`; a name resolving to more than one subscription, to a different resource
   group, or to nothing is refused with the reason — and "nothing found" is reported as *not
   visible to this session*, never as *does not exist* (deploy-integrity.md R7).

**It does not generalise to a cloud selector, deliberately.** Resuming Gov is not this script
with a different environment name — the resource names differ, and per this repo's standing
rule Gov is never touched from a workstation `az` at all: Gov facts come from a GitHub Actions
run inside the boundary. `scripts/ci/estate-pause-declaration.json` records the GCC-High
cluster as one the operator resumes by hand for exactly that reason.

The suite lives under `scripts/ci/__tests__/`, which `loom-guardrails.yml` covers through
the tree-wide discovery runner (`check-node-test-suites.mjs`); the explicit glob step
that also ran it was removed as a pure duplicate (#5529).

A correction worth recording, because the premise was carried into the work item and would
otherwise propagate: the reason given for that placement was that *"nothing in CI runs
`scripts/measure/*.test.mjs`"*. **That is FALSE at head.** Measured:

```
$ node scripts/ci/check-node-test-suites.mjs --list
… 145 suites, including
  - scripts/ci/__tests__/estate-resume-boundary-guard.test.mjs
  - scripts/measure/__tests__/measure-injection.test.mjs
  - scripts/measure/cmd-quote.test.mjs
  - scripts/measure/measure.test.mjs
  - scripts/measure/measurement-guard.test.mjs
```

The discovery runner (#2856) picks up every `node:test` suite in the tree and `guardrails`
runs it, so a suite beside the script would have had teeth too. The placement is still the
right one — belt and braces — but not for the reason claimed.

## The hook

`.claude/hooks/measurement-guard.mjs` is a **PreToolUse** hook (wired in `.claude/settings.json`)
that **denies** Bash commands carrying four shapes — `$?` after a pipeline, a leading-slash ARM
id passed to az/gh from Git Bash, a discarded stderr on a measurement, and `python -` at command
position — naming the fix in each case. ("the four shapes above" previously had no antecedent
matching those rules; they are enumerated here instead.) It
denies rather than warns because the entire failure mode is that the wrong answer looks fine —
a warning in a tool result is easy to skim past.

Note the scope: wiring it in `.claude/settings.json` means it runs on **every** Bash call for
anyone who clones this repo, not only its author. That is intentional — the failure modes it
catches are repo-wide — but it is an operational change, not a personal preference.

Detection matches by **shape**, not by spelling. An earlier version tested the literal
`2>/dev/null` and nothing else, so `&>/dev/null` (which discards both streams and is strictly
worse), the canonical `>/dev/null 2>&1`, `2>>/dev/null`, and `2>&-` all passed. A guard keyed to
one spelling is one keystroke from useless. The suite's **negative** cases carry equal weight —
a plain `>/dev/null`, which silences stdout while leaving stderr readable, must stay allowed;
a false denial is the pressure that gets a guard deleted.

It earned its keep within two minutes of being wired: it blocked a `2>/dev/null` on a `gh api`
call, and the un-discarded stderr then revealed an HTTP 403 that would otherwise have looked like
an empty file.

## What this module learned about itself

- Its own self-test **caught a real bug on first run** — an early `resolveExe` searched `PATH`
  and never handled an absolute path, so a binary that plainly existed reported "could not
  resolve". That function no longer exists: the allowlist rewrite removed path handling
  entirely, which is a better answer than fixing the resolution.
- The hook's first version used `require()` inside an ESM module. It threw, a `catch` swallowed
  it, and the hook **silently allowed everything**. The unit tests passed, because they call
  `evaluate()` directly; only an end-to-end run through the real stdin path caught it.
- **Fail-open is split by case — and MORE cases fail open than this file used to admit.** An
  unreadable fd 0 means no command arrived, so there is nothing to judge: that path allows, and
  says so loudly on stderr, because denying every Bash call on a harness fault is worse than the
  guard being absent. A payload that arrives but does not parse is a different thing: that is an
  anomaly, and it **denies**. A rule that throws mid-evaluation also denies — a crashing
  rule produced no verdict, and treating that as a pass is the gate-that-cannot-fail shape.
- **Six of its arms proved six things and nothing else.** An independent review wrote fifteen
  fresh mutation arms and eleven survived: every fake-zero refusal in `checkRuns` and
  `metricTotal` could be deleted with the suite still green, because the tests asserted against
  local *re-implementations* of those parsers rather than importing them — and the copies had
  already drifted from production in both directions. The parsers are now exported
  (`parseMetricSeries`, `parseCheckRuns`, `parseHollowness`, `canonicalBinary`) and tested
  directly, with arms holding each one shut.

## Discovery

All four suites are named `*.test.mjs` and live under `scripts/` so that
`scripts/ci/check-node-test-suites.mjs` — the tree-wide `node:test` discovery that runs inside the
**required** `guardrails` check — actually executes them. Discovery is a filesystem walk keyed to
the FILENAME, so `__tests__/measure-injection.test.mjs` is picked up exactly like its flat
siblings; the nested directory costs nothing and needs no wiring line. Verified with
`node scripts/ci/check-node-test-suites.mjs --list`.

This was measured, not assumed. The original names (`selftest.mjs`, and one file under
`.claude/hooks/`) matched **neither** `TEST_FILE_RE` (`/\.test\.(mjs|cjs|js)$/`, which needs a
literal dot before `test`) **nor** the walker, since `.claude` is in `SKIP_DIRS`. They would have
rotted unrun — the same failure mode as a dispatch-only runbook nobody dispatches.

**Discovered is not the same as executed.** Every lane that runs these suites is
`ubuntu-latest` — `runs-on: windows` appears in zero workflows in this repo — so any test
guarded by a win32 check is discovered, reported, and skipped. The injection suite has four
of those. Closing that gap needs a `windows-latest` job; until one exists, its cmd.exe
evidence is local-only and its header says so.
