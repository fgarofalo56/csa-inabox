#!/usr/bin/env node
/**
 * #4277 — the eval DELTA baseline fetch may not fail open.
 *
 * WHAT WAS WRONG. `.github/workflows/copilot-quality-evals.yml`'s baseline step
 * ran under `set +e` and ended in `exit 0`. Three distinct outcomes collapsed
 * into one green step whose loudest output was a `::notice`:
 *
 *   (a) there is genuinely no prior successful run on main   — no delta to run
 *   (b) `gh run list` itself failed (token / API / rate)     — (a) NOT established
 *   (c) a prior run exists, its artifact would not download  — pipeline broken
 *
 * In (b) and (c) the gate quietly degraded to FLOORS ONLY and reported success.
 * Downstream, `check-eval-regression.mjs` enabled the delta half on the mere
 * existence of `prev/eval-run.json`, and its summary markdown said nothing at
 * all about the delta — so nothing the reader opens distinguished "the delta
 * passed" from "the delta never ran".
 *
 * The two halves of the ratchet:
 *   1. SCRIPT — with no baseline the summary carries a `Delta: NOT evaluated`
 *      line, and it never renders an absence the caller did not assert.
 *   2. WORKFLOW SHAPE — the step has no `set +e`/`exit 0` pair, captures `$?`
 *      on the line after `gh run list`, and turns (b) and (c) into `::error` +
 *      exit 1.
 *
 * Run: node --test scripts/ci/__tests__/eval-baseline-fetch-shape.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const GATE = join(REPO, 'scripts', 'csa-loom', 'check-eval-regression.mjs');
const WORKFLOW = join(REPO, '.github', 'workflows', 'copilot-quality-evals.yml');

/** A minimal run artifact in the shape the E2 HTTP trigger returns. */
function runArtifact(passRate) {
  return {
    ok: true,
    surfaces: [
      {
        surface: 'help',
        startedAt: '2026-09-01T00:00:00Z',
        totals: {
          questions: 10,
          rowsAttempted: 10,
          judged: 10,
          retrievalHitRate: 0.9,
          groundingAvg: 4.2,
          passRate,
        },
      },
    ],
  };
}

/** Run the real gate over a temp artifact and return its summary markdown. */
function gate(extraArgs, { withPrevious = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eval-baseline-'));
  const artifact = join(dir, 'eval-run.json');
  const summary = join(dir, 'eval-summary.md');
  const floors = join(dir, 'floors.json');
  writeFileSync(artifact, JSON.stringify(runArtifact(0.9)));
  // No floors declared, so the FLOOR half cannot fail the run and the assertions
  // below are about the DELTA half alone.
  writeFileSync(floors, JSON.stringify({ floors: {} }));
  const args = ['--artifact', artifact, '--summary', summary, '--floors', floors];
  if (withPrevious) {
    const prev = join(dir, 'prev.json');
    writeFileSync(prev, JSON.stringify(runArtifact(0.88)));
    args.push('--previous', prev);
  }
  const r = spawnSync(process.execPath, [GATE, ...args, ...extraArgs], { encoding: 'utf8' });
  let md = '';
  try {
    md = readFileSync(summary, 'utf8');
  } catch {
    md = '';
  }
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', md };
}

/* ── 1. the script says, in the artifact the reader opens, whether it ran ─── */

test('#4277 with a stated-ABSENT baseline the summary says Delta: NOT evaluated, and why', () => {
  const r = gate(['--delta-status', 'absent']);
  assert.equal(r.code, 0);
  assert.match(r.md, /Delta: NOT evaluated/);
  assert.match(r.md, /no prior successful main run/);
  // and it must say what that COSTS, not merely that it did not happen
  assert.match(r.md, /Only the FLOOR half of this gate ran/);
});

test('#4277 with NO --delta-status the summary says UNSTATED, never asserts absence', () => {
  const r = gate([]);
  assert.equal(r.code, 0);
  assert.match(r.md, /Delta: NOT evaluated/);
  assert.match(r.md, /did not state whether a baseline exists/);
  assert.doesNotMatch(
    r.md,
    /no prior successful main run/,
    'the gate cannot know there is no prior run — only the caller can (deploy-integrity R7)',
  );
});

test('#4277 with a real baseline the summary says the delta WAS evaluated', () => {
  const r = gate([], { withPrevious: true });
  assert.equal(r.code, 0);
  assert.match(r.md, /Delta: evaluated/);
  assert.doesNotMatch(r.md, /Delta: NOT evaluated/);
});

test('#4277 --previous is ground truth: a stated-absent status cannot mute a real delta', () => {
  const r = gate(['--delta-status', 'absent'], { withPrevious: true });
  assert.match(r.md, /Delta: evaluated/);
});

test('#4277 a --previous that does not exist is a REFUSAL, not a silent floor-only run', () => {
  // The path must not exist AND must not be pre-creatable by another local user,
  // so it is a name under a private mkdtemp dir rather than a constant under the
  // world-writable temp root (check-temp-artifact-safety.mjs).
  const scratch = mkdtempSync(join(tmpdir(), 'eval-baseline-4277-'));
  const r = gate(['--previous', join(scratch, 'no-such-baseline.json')]);
  assert.equal(r.code, 2, 'exit 2 = usage; running floors-only here would disable half the gate silently');
  assert.match(r.stderr, /does not exist/);
  assert.match(r.stderr, /FLOOR-ONLY/);
});

test('#4277 an unknown --delta-status is rejected rather than silently treated as unstated', () => {
  const r = gate(['--delta-status', 'skipped']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--delta-status must be one of/);
});

/* ── 1b. `evaluated` may never come from the caller's word alone ──────────── */

test('#4277 --delta-status evaluated with NO baseline is REFUSED, never rendered as a comparison', () => {
  // The regression this pins: `previous ? 'evaluated' : (arg ?? 'unstated')`
  // made --previous SUFFICIENT but not NECESSARY, so this exact invocation
  // exited 0 and wrote "**Delta: evaluated** against the previous run." while
  // the delta half had not run — the same R7 shape #4277 exists to remove.
  const r = gate(['--delta-status', 'evaluated']);
  assert.equal(r.code, 2, 'a claim the process cannot corroborate is a refusal, not a render');
  assert.match(r.stderr, /no baseline was loaded/);
  assert.match(r.stderr, /did NOT run/);
  assert.doesNotMatch(r.md, /Delta: evaluated/, 'the false claim must not reach the summary at all');
});

test('#4277 --delta-status evaluated WITH a real baseline is still accepted', () => {
  // The refusal above must be narrow: it fires on the contradiction, not on the
  // word. The workflow passes `evaluated` alongside `--previous` on every
  // healthy run, and that path must stay green.
  const r = gate(['--delta-status', 'evaluated'], { withPrevious: true });
  assert.equal(r.code, 0);
  assert.match(r.md, /Delta: evaluated/);
});

test('#4277 the refusal names which of the two evidence gaps applies', () => {
  // R7 in the refusal itself: "no --previous was given" and "--previous yielded
  // nothing" are different operator actions and must not share a sentence.
  const r = gate(['--delta-status', 'evaluated']);
  assert.match(r.stderr, /no --previous argument was given/);
  assert.doesNotMatch(r.stderr, /yielded nothing/);
});

/* ── 2. the workflow shape that made the above reachable ─────────────────── */

/** Extract one `- name: …` step block from the workflow YAML, verbatim. */
function stepBlock(yaml, nameFragment) {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => /^\s*-\s+name:/.test(l) && l.includes(nameFragment));
  assert.ok(start >= 0, `no step whose name contains ${JSON.stringify(nameFragment)}`);
  const indent = lines[start].match(/^(\s*)-/)[1].length;
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*-\s+name:/.test(lines[i]) && lines[i].match(/^(\s*)-/)[1].length <= indent) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

test('#4277 the baseline step has NO set +e, and no TERMINAL exit 0 swallowing the verdict', () => {
  const step = stepBlock(readFileSync(WORKFLOW, 'utf8'), 'Fetch the previous run artifact');
  assert.doesNotMatch(step, /^\s*set \+e\s*$/m, '`set +e` is what let both failure modes pass');
  const body = step.split('\n').filter((l) => l.trim() !== '');
  assert.doesNotMatch(
    body[body.length - 1],
    /^\s*exit 0\s*$/,
    'a TERMINAL `exit 0` discards every verdict above it; the absent-baseline path must exit 0 '
    + 'from its own branch, leaving the failure branches able to exit 1',
  );
  assert.match(step, /set -uo pipefail/);
});

test('#4277 the baseline step captures $? on the line AFTER gh run list', () => {
  const step = stepBlock(readFileSync(WORKFLOW, 'utf8'), 'Fetch the previous run artifact');
  const lines = step.split('\n');
  const i = lines.findIndex((l) => l.includes('gh run list'));
  assert.ok(i >= 0, 'expected the baseline step to still list previous runs');
  assert.match(
    lines[i + 1],
    /RC=\$\?/,
    'the exit code must be captured on the NEXT line — anywhere later and it belongs to a different command',
  );
  // …and the captured code must actually be acted on.
  assert.match(step, /if \[ "\$RC" -ne 0 \]/);
});

test('#4277 an OBSERVATION failure and a DOWNLOAD failure are both ::error + exit 1', () => {
  const step = stepBlock(readFileSync(WORKFLOW, 'utf8'), 'Fetch the previous run artifact');
  const errors = step.split('\n').filter((l) => l.includes('::error::'));
  assert.ok(errors.length >= 2, `expected an ::error for the list failure AND the download failure, found ${errors.length}`);
  // R7 — the list-failure message must not claim there is no baseline.
  const listErr = errors.find((l) => /could not LIST/.test(l));
  assert.ok(listErr, 'expected an explicit "could not LIST previous runs" error');
  assert.match(listErr, /NOT established/);
  // R7 — and the download-failure message must not name a cause it did not
  // establish. The artifact upload is itself conditional
  // (`if: always() && steps.func.outputs.found == 'true'`), so a 404 here is
  // ALSO consistent with a successful run that legitimately uploaded nothing.
  const dlErr = errors.find((l) => /could not be downloaded/.test(l));
  assert.ok(dlErr, 'expected an explicit download-failure error');
  assert.match(dlErr, /does NOT establish which of the two causes applies/);
  assert.doesNotMatch(dlErr, /that is a pipeline failure/);
  assert.match(step, /gh run download/);
  assert.match(step, /exit 1/);
});

test('#4277 the ABSENT case is the only one that passes, and it is stated downstream', () => {
  const yaml = readFileSync(WORKFLOW, 'utf8');
  const step = stepBlock(yaml, 'Fetch the previous run artifact');
  assert.match(step, /delta_status=absent/);
  assert.match(step, /Delta: NOT evaluated — no prior successful main run/);
  // and the gate step must actually forward it, or the summary reverts to silent
  const gateStep = stepBlock(yaml, 'check-eval-regression');
  assert.match(gateStep, /--delta-status/);
  assert.match(gateStep, /steps\.baseline\.outputs\.delta_status/);
});

test('#4277 delta_status=evaluated is written on the FILE, not on the download exit code', () => {
  // The download exit code is the wrong evidence. The run artifact is uploaded
  // with two `path:` entries and no `if-no-files-found:`, so the action default
  // `warn` applies: an artifact can exist, download cleanly, and carry only
  // eval-summary.md. The gate step then finds no prev/eval-run.json, omits
  // --previous, and used to still forward --delta-status evaluated.
  const yaml = readFileSync(WORKFLOW, 'utf8');
  const step = stepBlock(yaml, 'Fetch the previous run artifact');
  // Ordering is a claim about EXECUTABLE lines. Comments in this step quote the
  // very strings being searched for, and a predicate that matches its own
  // rationale prose measures the comment, not the code — which is how the first
  // draft of this test located the "claim" nine lines above the guard.
  const lines = step.split('\n').filter((l) => !/^\s*#/.test(l));
  const guard = lines.findIndex((l) => /\[\s*!\s*-f\s+prev\/eval-run\.json\s*\]/.test(l));
  assert.ok(guard >= 0, 'the step must test for the baseline FILE before claiming a baseline');
  const claim = lines.findIndex((l) => /delta_status=evaluated"?\s*>>/.test(l));
  assert.ok(claim >= 0, 'expected the evaluated claim to still be written on the healthy path');
  assert.ok(
    guard < claim,
    'the file guard must precede the claim — after it, the claim is already in $GITHUB_OUTPUT',
  );
  // and the guard must FAIL the step, not warn
  const guardBlock = lines.slice(guard, claim).join('\n');
  assert.match(guardBlock, /::error::/);
  assert.match(guardBlock, /exit 1/);
  // R7 — it must not assert that there is no prior run, which it did not establish
  assert.match(guardBlock, /NOT established that there is no prior run/);
});

test('#4277 the upload that makes the empty-artifact case reachable is still unconstrained', () => {
  // A premise check, not a requirement: if someone later adds
  // `if-no-files-found: error` to this upload the guard above becomes belt-and-
  // braces rather than load-bearing, and this test says so out loud instead of
  // leaving the rationale stale. It asserts the CURRENT shape.
  const yaml = readFileSync(WORKFLOW, 'utf8');
  const step = stepBlock(yaml, 'Upload the run artifact');
  assert.match(step, /name: copilot-quality-eval-run/);
  assert.match(step, /eval-run\.json/);
  assert.match(step, /eval-summary\.md/);
});

/* ── 3. BEHAVIOUR: run the step's real bash against a fake `gh` ──────────────
 * The shape tests above read the YAML as text. Replacing the download-failure
 * `exit 1` with `exit 0` left all 15 of them green (measured 2026-12-21,
 * sandbox copy), i.e. the #4277 arm was BLIND. These execute the step.
 */

/** The `run: |` body of a step, dedented, as a bash script. */
function stepScript(nameFragment) {
  const step = stepBlock(readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n'), nameFragment).split('\n');
  const i = step.findIndex((l) => /^\s*run:\s*\|\s*$/.test(l));
  assert.ok(i >= 0, `step ${nameFragment} has no run: | block`);
  const indent = step[i + 1].match(/^(\s*)/)[1].length;
  return step.slice(i + 1).map((l) => l.slice(indent)).join('\n');
}

const FAKE_GH = `#!/bin/bash
case "$1 $2" in
  "run list")
    [ -n "$FAKE_LIST_FAIL" ] && exit 4
    printf '%s' "$FAKE_RUNS"; exit 0 ;;
  "run download")
    echo "download $3" >> "$FAKE_LOG"
    [ -n "$FAKE_DL_FAIL" ] && exit 1
    mkdir -p prev
    [ -z "$FAKE_DL_EMPTY" ] && echo '{}' > prev/eval-run.json
    exit 0 ;;
esac
if [ "$1" = "api" ]; then
  id=$(echo "$2" | sed -E 's#.*/runs/([0-9]+)/artifacts.*#\\1#')
  echo "api $id" >> "$FAKE_LOG"
  v=FAKE_API_FAIL_$id; [ -n "\${!v}" ] && exit 1
  v=FAKE_ARTS_$id; echo "\${!v:-0}"; exit 0
fi
exit 9
`;

const PATH_SEP = process.platform === 'win32' ? ';' : ':';

/** Run the baseline step with the given fake-gh scenario. */
function runBaseline(env) {
  const dir = mkdtempSync(join(tmpdir(), 'eval-baseline-run-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(dir, 'step.sh'), stepScript('Fetch the previous run artifact'));
  const out = join(dir, 'out');
  const summary = join(dir, 'summary');
  const log = join(dir, 'log');
  for (const f of [out, summary, log]) writeFileSync(f, '');
  const r = spawnSync('bash', ['step.sh'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${PATH_SEP}${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REPOSITORY: 'o/r',
      FAKE_LOG: log,
      ...env,
    },
  });
  return {
    code: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    out: readFileSync(out, 'utf8'),
    summary: readFileSync(summary, 'utf8'),
    log: readFileSync(log, 'utf8'),
    prevExists: existsSync(join(dir, 'prev', 'eval-run.json')),
  };
}

test('#4376 newest run has no artifact, an older one does: the OLDER run is the baseline', () => {
  // Breaks if the loop is reverted to `--limit 1` / first-run-only: the newest
  // run (300, zero artifacts) would then be the only one examined.
  const r = runBaseline({ FAKE_RUNS: '300\n200\n100\n', FAKE_ARTS_200: '1' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.out, /delta_status=evaluated/);
  assert.equal(r.log.trim().split('\n').join('|'), 'api 300|api 200|download 200');
  assert.ok(r.prevExists);
});

test('#4376 every listed run established artifact-less: exit 0, unavailable, ::error annotation', () => {
  const r = runBaseline({ FAKE_RUNS: '5\n4\n3\n2\n1\n' });
  assert.equal(r.code, 0, 'unavailable must not wedge the pointer: this run has to be able to succeed');
  assert.match(r.out, /delta_status=unavailable/);
  assert.doesNotMatch(r.out, /delta_status=evaluated/);
  assert.match(r.stdout, /::error::none of the 5 most recent/);
  assert.match(r.summary, /Delta: NOT evaluated/);
  assert.equal(r.log.split('\n').filter((l) => l.startsWith('api ')).length, 5, 'all 5 runs must be examined');
});

test('#4376 an artifacts-API FAILURE on a run is exit 1, never read as "no artifact"', () => {
  const r = runBaseline({ FAKE_RUNS: '300\n200\n', FAKE_API_FAIL_300: '1', FAKE_ARTS_200: '1' });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /delta_status=/);
  assert.match(r.stdout, /could not LIST the artifacts of run 300/);
});

test('#4376 the run LISTING failing is still exit 1', () => {
  const r = runBaseline({ FAKE_LIST_FAIL: '1' });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /delta_status=/);
  assert.match(r.stdout, /could not LIST previous runs/);
});

test('#4376 no prior successful run at all stays absent / exit 0', () => {
  const r = runBaseline({ FAKE_RUNS: '' });
  assert.equal(r.code, 0);
  assert.match(r.out, /delta_status=absent/);
});

test('#4277 behaviour: an artifact that is listed but will not download FAILS the step', () => {
  // The arm the text-shape tests could not see: `exit 1` -> `exit 0` on the
  // download failure leaves this at code 0 and delta_status unset.
  const r = runBaseline({ FAKE_RUNS: '300\n', FAKE_ARTS_300: '1', FAKE_DL_FAIL: '1' });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /delta_status=/);
  assert.match(r.stdout, /could not be downloaded/);
});

test('#4277 behaviour: a downloaded artifact with no eval-run.json FAILS, never evaluated', () => {
  const r = runBaseline({ FAKE_RUNS: '300\n', FAKE_ARTS_300: '1', FAKE_DL_EMPTY: '1' });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /delta_status=evaluated/);
});

test('#4376 the gate script renders "Delta: NOT evaluated" for unavailable, without the absent wording', () => {
  const r = gate(['--delta-status', 'unavailable']);
  assert.equal(r.code, 0);
  assert.match(r.md, /Delta: NOT evaluated — none of the recent successful main runs carried a baseline artifact/);
  assert.doesNotMatch(r.md, /no prior successful main run/, 'unavailable is not absent');
});

/* ── 4. #3857 provenance step: an HTML body is printed, and never a match ─── */

function runProvenance(body, httpCode) {
  const dir = mkdtempSync(join(tmpdir(), 'eval-prov-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // fake curl: write BODY to the -o file, print the http code
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/bash
while [ $# -gt 0 ]; do [ "$1" = "-o" ] && { shift; OUTF="$1"; }; shift; done
printf '%s' "$FAKE_BODY" > "$OUTF"
printf '%s' "$FAKE_HTTP"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, 'step.sh'), stepScript('Corpus provenance'));
  const out = join(dir, 'out');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['step.sh'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${PATH_SEP}${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      CONSOLE_URL: 'https://console.invalid',
      INTERNAL_TOKEN: 'x',
      CHECKOUT_COMMIT: 'abc1234',
      FAKE_BODY: body,
      FAKE_HTTP: httpCode,
    },
  });
  return { code: r.status, stdout: r.stdout || '', out: readFileSync(out, 'utf8') };
}

test('#3857 a 200 with an HTML body prints its first 200 bytes and the state is NOT match', () => {
  const html = `<html><head><title>EDGE-PAGE-MARKER</title></head>${'x'.repeat(400)}TAIL-BEYOND-200</html>`;
  const r = runProvenance(html, '200');
  assert.equal(r.code, 0);
  assert.match(r.stdout, /UNPARSEABLE/);
  assert.ok(r.stdout.includes('EDGE-PAGE-MARKER'), 'the leading bytes of the body must be in the log');
  assert.ok(!r.stdout.includes('TAIL-BEYOND-200'), 'only the first 200 bytes may be printed');
  assert.match(r.out, /^state=unresolved$/m);
  assert.doesNotMatch(r.out, /^state=match$/m);
});

test('#3857 a JSON manifest carrying the checkout commit IS a match (positive control)', () => {
  const r = runProvenance('{"ok":true,"corpusCommit":"abc1234"}', '200');
  assert.match(r.out, /^state=match$/m);
});

test('#3857 on a pull_request with provenance != match the gate is report-only, not failed', () => {
  // Structural: the gate decides REPORT_ONLY from event + PROV_STATE, and the
  // report-only branch captures the exit status instead of letting set -e fail.
  const gateStep = stepBlock(readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n'), 'check-eval-regression');
  assert.match(gateStep, /"pull_request" \] && \[ "\$\{PROV_STATE:-unresolved\}" != 'match' \]|'pull_request' \] && \[ "\$\{PROV_STATE:-unresolved\}" != 'match' \]/);
  assert.match(gateStep, /set \+e\n\s*node scripts\/csa-loom\/check-eval-regression\.mjs "\$\{ARGS\[@\]\}"\n\s*GATE_RC=\$\?/);
});
