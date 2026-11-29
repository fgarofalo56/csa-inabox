// Behaviour tests for scripts/ci/check-node-test-suites.mjs.
//
// The guard's whole purpose is to stop a suite from sitting in the tree
// unexecuted (#2835), so its own failure modes matter more than usual: a
// discovery bug or a swallowed exit code would recreate exactly the defect it
// exists to catch. These tests drive the pure decision core through every
// branch and exercise discovery against a fixture tree on disk.
//
// Run: node --test scripts/ci/__tests__/node-test-suites.test.mjs

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  aggregatorIsFailClosed,
  checkMergeBlockingLane,
  decide,
  jobNeeds,
  discoverSuites,
  extractJobBlock,
  findInvocation,
  isOwnedByOtherRunner,
  jobContextName,
  parseTapSummary,
  pullRequestTriggerIsUnfiltered,
  MERGE_BLOCKING_LANES,
  OTHER_RUNNER_TREES,
  REPO_ROOT,
  RUNNER_PATH,
} from '../check-node-test-suites.mjs';

/** Build a throwaway tree and return its root. */
function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-test-suites-'));
  for (const rel of files) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '// fixture\n');
  }
  return root;
}

// ── decide(): the pure core ─────────────────────────────────────────────────

test('decide: a failing child propagates its EXACT status (never downgraded)', () => {
  // The recurring defect in this repo is a control whose real result is
  // discarded. A non-zero child must survive every later heuristic.
  const r = decide({ status: 3, summary: { pass: 100, fail: 1 }, ci: true });
  assert.equal(r.code, 3);
  assert.match(r.reason, /suite failed/);
});

test('decide: a child killed by a signal (status null) still fails', () => {
  const r = decide({ status: null, summary: null, ci: true });
  assert.equal(r.code, 1);
});

test('decide: exit 0 with NO TAP summary fails — the run never concluded', () => {
  const r = decide({ status: 0, summary: null, ci: true });
  assert.equal(r.code, 1);
  assert.match(r.reason, /no TAP summary/);
});

test('decide: exit 0 with ZERO passing tests FAILS in CI (measured nothing)', () => {
  // Every suite skipped. node --test exits 0, so without this branch the lane
  // would be green while asserting nothing at all.
  const r = decide({ status: 0, summary: { pass: 0, fail: 0, skipped: 26 }, ci: true });
  assert.equal(r.code, 1);
  assert.match(r.reason, /measured nothing/);
});

test('decide: the same all-skipped run WARNS but passes locally', () => {
  // A developer without a POSIX sh has a degraded environment, not a broken
  // repo. CI is where the hard error belongs.
  const r = decide({ status: 0, summary: { pass: 0, fail: 0, skipped: 26 }, ci: false });
  assert.equal(r.code, 0);
  assert.match(r.reason, /WARNING/);
});

// CONTROL — passes both before and after any tightening of decide(). A change
// that made the guard unable to pass a genuinely good run would break this.
test('CONTROL: a normal green run passes in BOTH ci and local modes', () => {
  for (const ci of [true, false]) {
    const r = decide({ status: 0, summary: { pass: 158, fail: 0, skipped: 0 }, ci });
    assert.equal(r.code, 0, `expected pass with ci=${ci}: ${r.reason}`);
  }
});

// ── parseTapSummary ─────────────────────────────────────────────────────────

test('parseTapSummary: reads the node:test TAP counters', () => {
  const s = parseTapSummary('# tests 158\n# pass 157\n# fail 1\n# skipped 0\n');
  assert.deepEqual(s, { pass: 157, fail: 1, skipped: 0 });
});

test('CONTROL: CRLF output parses identically to LF', () => {
  // Documents a property rather than guarding a fix. JS `$` under /m already
  // treats \r as a line terminator, so `^# pass (\d+)$` matches CRLF output
  // unchanged — verified by mutation: adding an explicit `\r?` to the pattern
  // changed nothing, so it was removed rather than shipped as an inert fix.
  // This test therefore passes both ways ON PURPOSE; it exists so a future
  // rewrite of parseTapSummary that breaks CRLF handling is caught.
  const s = parseTapSummary('# tests 158\r\n# pass 157\r\n# fail 1\r\n# skipped 0\r\n');
  assert.deepEqual(s, { pass: 157, fail: 1, skipped: 0 });
});

test('parseTapSummary: returns null when counters are absent', () => {
  // Truncated / crashed output must NOT be read as a clean zero.
  assert.equal(parseTapSummary('some crash output\n'), null);
  assert.equal(parseTapSummary('# pass 5\n'), null); // fail counter missing
});

// ── discovery ───────────────────────────────────────────────────────────────

test('discover: finds .test.mjs, .test.cjs and .test.js at any depth', () => {
  const root = fixture([
    'apps/a/tests/one.test.mjs',
    'apps/b/deep/nested/two.test.cjs',
    'tools/c/test/three.test.js',
    'apps/a/src/index.mjs', // not a test
    'apps/a/tests/README.md',
  ]);
  assert.deepEqual(discoverSuites(root), [
    'apps/a/tests/one.test.mjs',
    'apps/b/deep/nested/two.test.cjs',
    'tools/c/test/three.test.js',
  ]);
});

test('discover: never descends into node_modules or build output', () => {
  const root = fixture([
    'apps/a/tests/real.test.mjs',
    'node_modules/pkg/thing.test.mjs',
    'apps/a/node_modules/dep/dep.test.mjs',
    'apps/a/dist/bundled.test.mjs',
    'apps/a/.next/chunk.test.mjs',
    'coverage/report.test.mjs',
  ]);
  assert.deepEqual(discoverSuites(root), ['apps/a/tests/real.test.mjs']);
});

test('discover: skips trees owned by another runner', () => {
  const root = fixture([
    'apps/a/tests/real.test.mjs',
    'portal/react-webapp/src/Thing.test.js', // jest owns this
  ]);
  assert.deepEqual(discoverSuites(root), ['apps/a/tests/real.test.mjs']);
});

test('discover: a directory merely PREFIXED by an excluded one is still walked', () => {
  // `portal/react-webapp-legacy` must not be swallowed by a substring match —
  // that is the over-broad-exclusion shape that silently drops coverage.
  const root = fixture([
    'portal/react-webapp-legacy/tests/a.test.mjs',
    'portal/react-webapp/src/b.test.js',
  ]);
  assert.deepEqual(discoverSuites(root), ['portal/react-webapp-legacy/tests/a.test.mjs']);
});

test('discover: gitignored scratch under temp/ is skipped at ANY depth (#3487)', () => {
  // BOTH directions in one assertion, because a skip that also dropped the real
  // suite would "fix" the count while destroying the guard. On a working tree
  // this was 1083 discovered / 976 of them stale copies out of `temp/`, running
  // other branches' tests and failing — invisible to CI, which checks out clean.
  const root = fixture([
    'apps/a/tests/real.test.mjs', // MUST survive
    'temp/wt-somebranch/scripts/ci/__tests__/roll-plan.test.mjs',
    'temp/acr-ctx-copilot-evaluator.366/tools/x/inputs.test.js',
    'apps/a/temp/scratch.test.mjs', // `temp/` is gitignored at any depth too
  ]);
  assert.deepEqual(discoverSuites(root), ['apps/a/tests/real.test.mjs']);
});

test('discover: a SKIP_DIRS name is matched EXACTLY, never as a prefix', () => {
  // Live hazard, not hypothetical: this repo tracks `templates/`, `template/`
  // and `temporary-credentials/`. A substring match on `temp` would silently
  // swallow all three — the over-broad-exclusion shape that trades coverage for
  // a tidier count. `outbox`/`building` guard the same way for `out`/`build`.
  const root = fixture([
    'templates/example/tests/a.test.mjs',
    'template/tests/b.test.mjs',
    'temporary-credentials/tests/c.test.mjs',
    'apps/a/outbox/d.test.mjs',
    'apps/a/building/e.test.mjs',
    'temp/nope.test.mjs', // the exact name IS skipped
  ]);
  assert.deepEqual(discoverSuites(root), [
    'apps/a/building/e.test.mjs',
    'apps/a/outbox/d.test.mjs',
    'template/tests/b.test.mjs',
    'templates/example/tests/a.test.mjs',
    'temporary-credentials/tests/c.test.mjs',
  ]);
});

test('discover: a suite is found even when temp/ is the ONLY other content', () => {
  // The population floor (FAIL CLOSED #1) must not get easier to reach. A tree
  // whose only non-scratch suite is one file still yields that file, so the new
  // exclusion cannot turn a working repo into a silent zero.
  const root = fixture(['scripts/ci/__tests__/only.test.mjs', 'temp/a/b/c/stale.test.mjs']);
  assert.deepEqual(discoverSuites(root), ['scripts/ci/__tests__/only.test.mjs']);
});

test('discover: a tree containing ONLY temp/ suites yields [] — fails closed, never silently green', () => {
  // The honest cost of the exclusion, asserted rather than assumed: if scratch
  // were somehow all there was, discovery returns nothing and main()'s FAIL
  // CLOSED #1 stops the lane. Empty is a hard error here, never a quiet pass.
  assert.deepEqual(discoverSuites(fixture(['temp/wt-x/a.test.mjs'])), []);
});

test('discover: an empty tree yields [] so main() can fail closed on it', () => {
  assert.deepEqual(discoverSuites(fixture([])), []);
});

test('isOwnedByOtherRunner: matches the dir itself and its children only', () => {
  assert.equal(isOwnedByOtherRunner('portal/react-webapp'), true);
  assert.equal(isOwnedByOtherRunner('portal/react-webapp/src/x.test.js'), true);
  assert.equal(isOwnedByOtherRunner('portal/react-webapp-legacy/x.test.mjs'), false);
  assert.equal(isOwnedByOtherRunner('apps/loom-unity/tests/entrypoint.test.mjs'), false);
});

// ── the real repo ───────────────────────────────────────────────────────────

/**
 * The REPO_ROOT walk, computed once. It costs ~300ms, and `node --test` runs
 * ~107 files concurrently — one of which (reindex-loom-docs) asserts a
 * wall-clock budget around a spawned `sh` + real `curl`. Five independent walks
 * would put ~1.5s of avoidable CPU contention into that same pool.
 */
let realTree;
const realSuites = () => (realTree ??= discoverSuites(REPO_ROOT));

test('the four suites orphaned in #2835 are discovered in the real tree', () => {
  // Named explicitly: these are the suites that had NO lane. If a future
  // refactor moves or renames one, this fails loudly instead of silently
  // dropping it back out of CI.
  const found = realSuites();
  for (const orphan of [
    'apps/loom-unity/tests/entrypoint.test.mjs',
    'apps/loom-onelake/tests/resolver.test.mjs',
    'scripts/csa-loom/tests/preflight-image-tags.test.mjs',
    'tools/ado-loom-task/test/inputs.test.js',
  ]) {
    assert.ok(found.includes(orphan), `discovery lost ${orphan}`);
  }
});

test('the ALREADY-covered suites stay discovered (no coverage was traded away)', () => {
  const found = realSuites();
  assert.ok(found.includes('apps/loom-sharing/tests/entrypoint.test.mjs'));
  assert.ok(found.some((f) => f.startsWith('scripts/ci/__tests__/')));
});

/**
 * Which of `relPaths` git considers ignored, relative to `root`.
 *
 * `git check-ignore` exits 0 when at least one path is ignored and 1 when none
 * are — so 1 is a real answer, not an error. Anything else (128: no work tree,
 * git absent) is UNKNOWN, and this returns ok:false rather than an empty list,
 * because reading "I could not tell" as "nothing is ignored" is how a control
 * becomes a no-op that reports green.
 */
function gitIgnoredPaths(root, relPaths) {
  if (relPaths.length === 0) return { ok: true, ignored: [], reason: 'nothing to check' };
  const r = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
    cwd: root,
    input: relPaths.map((p) => `${p}\0`).join(''),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error) {
    return { ok: false, ignored: [], reason: `could not spawn git: ${r.error.message}` };
  }
  if (r.status !== 0 && r.status !== 1) {
    return {
      ok: false,
      ignored: [],
      reason: `git check-ignore exited ${r.status}: ${(r.stderr || '').trim() || '(no stderr)'}`,
    };
  }
  return { ok: true, ignored: (r.stdout || '').split('\0').filter(Boolean), reason: '' };
}

// EMBEDDED CONTROL for the assertion below. On a clean CI checkout `temp/` does
// not exist, so "no discovered suite is git-ignored" has a population of ZERO
// and would pass identically if gitIgnoredPaths always returned []. This proves
// the mechanism DISCRIMINATES, every run, independent of the tree's contents —
// check-ignore answers on paths that need not exist on disk.
test('CONTROL: the ignore probe actually discriminates (it is not a no-op)', () => {
  const r = gitIgnoredPaths(REPO_ROOT, [
    'temp/wt-probe/scripts/ci/__tests__/probe.test.mjs',
    'apps/deep/temp/probe.test.mjs',
    'scripts/ci/check-node-test-suites.mjs',
  ]);
  assert.ok(r.ok, `the ignore probe could not answer, so the guard below measures nothing: ${r.reason}`);
  // Compared as SETS: `check-ignore -z` happens to echo in input order, but that
  // is not documented API, and pinning an implementation detail buys no strength
  // here — membership is the whole claim.
  assert.deepEqual(
    new Set(r.ignored),
    new Set(['temp/wt-probe/scripts/ci/__tests__/probe.test.mjs', 'apps/deep/temp/probe.test.mjs']),
    'check-ignore no longer flags temp/ — either .gitignore lost the `temp/` pattern or the probe broke',
  );
  assert.ok(
    !r.ignored.includes('scripts/ci/check-node-test-suites.mjs'),
    'the probe calls a tracked first-party file ignored — it is over-matching',
  );
});

test('no discovered suite is git-ignored — the CLASS behind #3487, not just temp/', () => {
  // The generalisation of the fix. `temp` in SKIP_DIRS closes the instance; this
  // closes the class, and is the reason discovery was NOT narrowed to
  // `git ls-files` (see the runner's header). The day any un-skipped gitignored
  // directory starts contributing suites — `scratch/`, `.work/`, whatever it is
  // called — this fails and names it, instead of the runner silently executing
  // another branch's tests as if they were ours.
  //
  // HONEST SCOPE: this is a LOCAL-DEVELOPER guard, not a CI one. On a clean CI
  // checkout every discovered path is tracked, so `ignored` is necessarily []
  // and this is structurally unable to fail there. That is the right target —
  // local is the only place the bug manifests, which is exactly why it survived
  // — but it means the CONTROL above, not this test, is what proves the probe
  // works in CI.
  //
  // Untracked-but-real suites are deliberately NOT caught here: a brand-new
  // unstaged test file is not ignored, so it still runs. That asymmetry is the
  // whole point of keeping the walk.
  const found = realSuites();
  const r = gitIgnoredPaths(REPO_ROOT, found);
  assert.ok(r.ok, `could not determine ignore status, so this control measured nothing: ${r.reason}`);
  assert.deepEqual(
    r.ignored,
    [],
    `discovery is walking gitignored scratch again — these are not first-party suites:\n  ${r.ignored.slice(0, 10).join('\n  ')}`,
  );
});

test('no TRACKED suite is excluded by SKIP_DIRS — the INVERSE of the check above', () => {
  // The blind side of the test above, and the reason both are needed.
  // `git check-ignore` reports a TRACKED file as NOT ignored even when it
  // matches an ignore pattern — so a suite force-added past the ignore
  // (`git add -f`) under `temp/`, `dist`, `build`, `out` or `.claude` would be
  // skipped by discovery AND invisible to the ignored-among-discovered check.
  // It would simply stop running, with nothing red anywhere: precisely the "a
  // test nobody runs" shape this file's header says it exists to prevent.
  //
  // Unlike the check above, this has a real population in CI (107 tracked
  // suites at the time of writing), so it is the one that actually has teeth on
  // a clean checkout. It also subsumes any bare `found.length >= N` floor: 90
  // of 107 suites live in scripts/ci/__tests__, so an exclusion that ate all of
  // apps/ would take 107 -> ~101 and sail past a count-based floor while this
  // names every missing file.
  const found = realSuites();
  const tracked = spawnSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  assert.equal(
    tracked.status,
    0,
    `git ls-files failed, so this measured nothing: ${(tracked.stderr || '').trim() || tracked.error?.message}`,
  );
  const eligible = tracked.stdout
    .split('\0')
    .filter(Boolean)
    .filter((p) => /\.test\.(mjs|cjs|js)$/.test(p))
    .filter((p) => !isOwnedByOtherRunner(p));
  assert.ok(
    eligible.length > 50,
    `only ${eligible.length} tracked suites — the population collapsed, so this control would be vacuous`,
  );
  assert.deepEqual(
    eligible.filter((p) => !found.includes(p)),
    [],
    'an exclusion is hiding a TRACKED suite — it is in the repo and will never run',
  );
});

test('every exclusion names a runner and the workflow that executes it', () => {
  // An undocumented exclusion is a hole. Force each one to carry its evidence.
  assert.ok(OTHER_RUNNER_TREES.length > 0);
  for (const t of OTHER_RUNNER_TREES) {
    assert.ok(t.dir && t.runner && t.workflow, `incomplete exclusion: ${JSON.stringify(t)}`);
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, t.workflow)),
      `${t.dir} claims ${t.workflow} runs it, but that workflow does not exist`,
    );
  }
});

// ── the lane must be able to BLOCK A MERGE (#2856) ──────────────────────────
//
// Running the suites is only half of it. #2838 wired this runner into a job
// whose status context is not in the required set, so a red result could not
// stop a merge. These drive the parser branches that decide that.

const WF = [
  'name: Demo',
  'on:',
  '  pull_request:',
  '  push:',
  '    branches: [main]',
  'jobs:',
  '  guardrails:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - name: something else',
  '        run: node scripts/ci/check-other.mjs',
  '      - name: the runner',
  `        run: node ${RUNNER_PATH}`,
  '  other-job:',
  '    runs-on: ubuntu-latest',
].join('\n');

test('extractJobBlock: returns only the named job, stopping at the next job id', () => {
  const block = extractJobBlock(WF, 'guardrails');
  assert.ok(block.includes(RUNNER_PATH));
  assert.ok(!block.includes('other-job'));
  assert.equal(extractJobBlock(WF, 'no-such-job'), null);
});

test('extractJobBlock: a two-space COMMENT does not end the block', () => {
  // Comments between steps are indented arbitrarily. Treating one as the next
  // job id would truncate the block and lose the invocation below it — the
  // parser bug that would make this guard pass while measuring nothing.
  const wf = [
    'jobs:',
    '  guardrails:',
    '    steps:',
    '  # a stray two-space comment',
    '      - name: the runner',
    `        run: node ${RUNNER_PATH}`,
  ].join('\n');
  assert.ok(extractJobBlock(wf, 'guardrails').includes(RUNNER_PATH));
});

test('jobContextName: a job with no name: reports under its job id', () => {
  assert.equal(jobContextName(extractJobBlock(WF, 'guardrails'), 'guardrails'), 'guardrails');
});

test('jobContextName: adding a name: RENAMES the status context', () => {
  // This is the silent-drop trap: branch protection requires the context
  // "guardrails"; giving the job a display name changes what it reports as,
  // and the required check would simply never arrive.
  const block = '    name: Loom Guardrails\n    steps: []';
  assert.equal(jobContextName(block, 'guardrails'), 'Loom Guardrails');
  assert.equal(jobContextName("    name: 'Quoted Name'", 'g'), 'Quoted Name');
});

test('findInvocation: finds the run line and reports it un-neutered', () => {
  const r = findInvocation(extractJobBlock(WF, 'guardrails'), RUNNER_PATH);
  assert.equal(r.found, true);
  assert.deepEqual(r.neutered, []);
});

test('findInvocation: `|| true` on the run line is neutered', () => {
  const block = `      - name: x\n        run: node ${RUNNER_PATH} || true`;
  const r = findInvocation(block, RUNNER_PATH);
  assert.equal(r.found, true);
  assert.match(r.neutered.join(' '), /\|\| true/);
});

test('findInvocation: continue-on-error on the SAME step is neutered', () => {
  const block = [
    '      - name: x',
    '        continue-on-error: true',
    `        run: node ${RUNNER_PATH}`,
  ].join('\n');
  assert.match(findInvocation(block, RUNNER_PATH).neutered.join(' '), /continue-on-error/);
});

test('findInvocation: a NEIGHBOUR step\'s continue-on-error does not neuter ours', () => {
  // Attribution matters. Scanning the whole job for continue-on-error would
  // condemn a healthy invocation because some unrelated step tolerates failure
  // — an over-broad guard that gets switched off rather than fixed.
  const block = [
    '      - name: flaky third-party thing',
    '        continue-on-error: true',
    '        run: node scripts/ci/other.mjs',
    '      - name: the runner',
    `        run: node ${RUNNER_PATH}`,
  ].join('\n');
  const r = findInvocation(block, RUNNER_PATH);
  assert.equal(r.found, true);
  assert.deepEqual(r.neutered, []);
});

test('findInvocation: a COMMENTED-OUT invocation does not count as wired', () => {
  // A guard a comment can satisfy is not a guard.
  const block = `      - name: x\n        # run: node ${RUNNER_PATH}\n        run: echo hi`;
  assert.equal(findInvocation(block, RUNNER_PATH).found, false);
});

test('pullRequestTriggerIsUnfiltered: plain `pull_request:` passes', () => {
  assert.equal(pullRequestTriggerIsUnfiltered(WF).ok, true);
});

test('pullRequestTriggerIsUnfiltered: a paths filter fails', () => {
  // A path-filtered REQUIRED check never reports on unrelated PRs (deadlock)
  // and cannot fire on the edit it exists to catch.
  const wf = 'on:\n  pull_request:\n    paths:\n      - "apps/**"\njobs:\n';
  const r = pullRequestTriggerIsUnfiltered(wf);
  assert.equal(r.ok, false);
  assert.match(r.reason, /path-filtered/);
});

test('pullRequestTriggerIsUnfiltered: push-only workflow fails', () => {
  const r = pullRequestTriggerIsUnfiltered('on:\n  push:\n    branches: [main]\njobs:\n');
  assert.equal(r.ok, false);
  assert.match(r.reason, /pull_request/);
});

// ── the real repo ───────────────────────────────────────────────────────────

test('a merge-blocking lane really invokes this runner', () => {
  // THE assertion for #2856. Before the loom-guardrails.yml step was added this
  // failed: the only invocation was `node:test suites (node 20)` in
  // fiab-console-ci.yml, which is not a required status check.
  const r = checkMergeBlockingLane();
  assert.equal(r.ok, true, `no merge-blocking lane runs the suites: ${r.problems.join(' | ')}`);
});

test('every declared merge-blocking lane carries verifiable evidence', () => {
  assert.ok(MERGE_BLOCKING_LANES.length > 0, 'declaring no lane would pass vacuously');
  for (const lane of MERGE_BLOCKING_LANES) {
    assert.ok(lane.workflow && lane.job && lane.check, `incomplete lane: ${JSON.stringify(lane)}`);
    const abs = path.join(REPO_ROOT, lane.workflow);
    assert.ok(fs.existsSync(abs), `${lane.workflow} does not exist`);
    const block = extractJobBlock(fs.readFileSync(abs, 'utf8'), lane.job);
    assert.ok(block !== null, `${lane.workflow} declares no job "${lane.job}"`);
    assert.equal(
      jobContextName(block, lane.job),
      lane.check,
      `${lane.job} does not report as the required check "${lane.check}"`,
    );
  }
});

test('checkMergeBlockingLane fails when the lane workflow is missing entirely', () => {
  // Point it at an empty root: the declared workflow cannot be found, so it
  // must report a problem rather than pass by default.
  const r = checkMergeBlockingLane(fs.mkdtempSync(path.join(os.tmpdir(), 'no-lanes-')));
  assert.equal(r.ok, false);
  assert.ok(r.problems.length > 0);
});

// ── #5529 L4: the required lane is an AGGREGATOR over shard jobs ────────────
// Each fixture is ONE edit from the clean one, and each names the value that
// breaks it: the aggregator's `if:` (always() -> !cancelled()), the verdict
// step (removed / `|| true`), the runner's shard (dropped from `needs:`).
function aggregatorLaneRoot({ aggIf = '${{ always() }}', verdict = 'node scripts/ci/check-guardrails-aggregate.mjs', needs = '[guardrails-a, guardrails-b]' } = {}) {
  const wf = [
    'name: fixture',
    'on:',
    '  pull_request:',
    'jobs:',
    '  guardrails-a:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: other',
    '        run: node scripts/ci/check-other.mjs',
    '  guardrails-b:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: the runner',
    `        run: node ${RUNNER_PATH}`,
    '  guardrails:',
    `    needs: ${needs}`,
    `    if: ${aggIf}`,
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: verdict',
    `        if: \${{ always() }}`,
    `        run: ${verdict}`,
  ].join('\n');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-lane-'));
  const abs = path.join(root, MERGE_BLOCKING_LANES[0].workflow);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, wf);
  return root;
}

test('aggregator lane: runner in a NEEDED shard + always() + verdict script -> ok (positive control)', () => {
  const r = checkMergeBlockingLane(aggregatorLaneRoot());
  assert.equal(r.ok, true, r.problems.join(' | '));
  assert.deepEqual(r.lane.via, ['guardrails-b']);
});

test('aggregator lane: `if: !cancelled()` on the aggregator FAILS (a cancelled run would skip it green)', () => {
  const r = checkMergeBlockingLane(aggregatorLaneRoot({ aggIf: '${{ !cancelled() }}' }));
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /always\(\)/);
});

test('aggregator lane: a neutered or missing verdict step FAILS', () => {
  const neutered = checkMergeBlockingLane(aggregatorLaneRoot({ verdict: 'node scripts/ci/check-guardrails-aggregate.mjs || true' }));
  assert.equal(neutered.ok, false);
  assert.match(neutered.problems.join(' '), /\|\| true/);
  const missing = checkMergeBlockingLane(aggregatorLaneRoot({ verdict: 'echo ok' }));
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join(' '), /does not run scripts\/ci\/check-guardrails-aggregate\.mjs/);
});

test('aggregator lane: the runner in a shard the aggregator does NOT need FAILS', () => {
  const r = checkMergeBlockingLane(aggregatorLaneRoot({ needs: '[guardrails-a]' }));
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /does not invoke/);
});

test('aggregator lane: a `needs:` entry with no such job FAILS', () => {
  const r = checkMergeBlockingLane(aggregatorLaneRoot({ needs: '[guardrails-a, guardrails-b, guardrails-gone]' }));
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /guardrails-gone/);
});

test('jobNeeds: scalar, flow and block-sequence forms', () => {
  assert.deepEqual(jobNeeds('    needs: a'), ['a']);
  assert.deepEqual(jobNeeds("    needs: [a, 'b', c]  # trailing"), ['a', 'b', 'c']);
  assert.deepEqual(jobNeeds('    needs:\n      - a\n      - b\n    runs-on: x'), ['a', 'b']);
  assert.deepEqual(jobNeeds('    runs-on: x'), []);
});

// CONTROL — passes BOTH before and after this change, in both directions of the
// mutation. It exists to catch an over-broad "fix" that gave the suites a
// blocking lane by REMOVING the two independent controls #2838 deliberately
// kept. Coverage must be added here, never traded. (#5529 retired the guardrails
// glob step after MEASURING it a strict subset of this runner; its guarantee is
// now asserted as that subset, below, rather than as the step's existence.)
test('CONTROL: the pre-existing independent lanes are untouched', () => {
  const consoleCi = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/fiab-console-ci.yml'),
    'utf8',
  );
  // #5529 L2: the duplicate `node-test-suites` job was removed on purpose (it
  // re-ran this runner, which the required `guardrails` job already runs). Pin
  // that it stays gone, and that its one unique step was moved, not dropped.
  assert.equal(
    extractJobBlock(consoleCi, 'node-test-suites'),
    null,
    'the duplicate node-test-suites job came back',
  );
  const sharingJob = extractJobBlock(consoleCi, 'loom-sharing');
  assert.ok(sharingJob, 'the loom-sharing control job was removed');
  assert.ok(
    sharingJob.includes('scripts/ci/check-canvas-dock-resizable.mjs'),
    'the canvas-dock ratchet lost its lane',
  );

  const guardrails = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/loom-guardrails.yml'),
    'utf8',
  );
  // The guardrails half (#5529). This used to assert that the hand-listed
  // `node --test scripts/ci/__tests__/*.test.mjs` step still existed. That step
  // was a pure duplicate of THIS runner — every one of its 228 files is among
  // the 271 discovered here — and it cost ~262s of the required job, so it was
  // removed. What it guaranteed is asserted directly instead of by proxy:
  // `guardrails` invokes this runner with teeth, and discovery reaches EVERY
  // file that glob matched. Breaks if the runner step leaves the job or gains
  // `|| true` / continue-on-error, or if discovery stops reaching any
  // scripts/ci/__tests__ suite (a SKIP_DIRS name, a TEST_FILE_RE edit, an
  // OTHER_RUNNER_TREES entry over scripts/ci).
  //
  // #5529 L4: `guardrails` is now an AGGREGATOR, so "guardrails invokes the
  // runner" means "a job the fail-closed `guardrails` aggregator NEEDS invokes
  // it". Breaks if the runner step moves to a job outside the aggregator's
  // `needs:`, or the aggregator stops being always() + verdict-script.
  const guardJob = extractJobBlock(guardrails, 'guardrails');
  assert.ok(guardJob, 'loom-guardrails.yml lost its guardrails job');
  const shardIds = jobNeeds(guardJob);
  assert.ok(shardIds.length > 0, 'guardrails is no longer an aggregator over shards');
  assert.equal(aggregatorIsFailClosed(guardJob).ok, true, aggregatorIsFailClosed(guardJob).reason);
  const invs = shardIds
    .map((id) => findInvocation(extractJobBlock(guardrails, id) ?? '', RUNNER_PATH))
    .filter((i) => i.found);
  assert.equal(invs.length, 1, 'exactly one guardrails shard must run the discovery runner, so scripts/ci/__tests__ runs in the required lane');
  assert.deepEqual(invs[0].neutered, [], 'the discovery runner step in guardrails cannot fail');
  const globbed = fs
    .readdirSync(path.join(REPO_ROOT, 'scripts/ci/__tests__'))
    .filter((n) => n.endsWith('.test.mjs'))
    .map((n) => `scripts/ci/__tests__/${n}`);
  // Population floor: 228 today. An empty listing would make the subset check
  // below vacuously true.
  assert.ok(globbed.length > 100, `only ${globbed.length} scripts/ci/__tests__/*.test.mjs found; the subset check would be vacuous`);
  const discovered = new Set(realSuites());
  const missing = globbed.filter((f) => !discovered.has(f));
  assert.deepEqual(missing, [], 'scripts/ci/__tests__ suites the removed glob step ran but discovery does NOT');
});

// ── a FAILING lane must stay READABLE (#3466) ───────────────────────────────
//
// decide() being right is worth nothing if the reader never sees its verdict.
// On PR #3461 this lane went red having emitted a TAP stream cut off mid-word,
// no `not ok` line anywhere, and no `[node-test-suites] FAIL:` verdict either —
// so the failure was diagnosed as process death, then OOM, then maxBuffer, then
// runner parallelism. All wrong. The cause was `process.exit()` at the entry
// point: a write larger than the kernel's 64 KiB pipe buffer is queued on the
// stream and needs the event loop to drain it, and process.exit() runs first
// and discards the queue. Under GitHub Actions stdout is a pipe carrying ~425KB
// of TAP.
//
// These tests run the REAL runner, copied byte-for-byte, over a real pipe.

/** The two entry-point forms. The second is the #3466 defect. */
const ENTRY_EXITCODE = 'process.exitCode = main(process.argv.slice(2));';
const ENTRY_EXIT = 'process.exit(main(process.argv.slice(2)));';

/** Fixture trees to remove after this file's tests finish (~500KB each). */
const tailFixtureRoots = [];
after(() => {
  for (const root of tailFixtureRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Payload sizes to try, smallest first. Escalation stops at the first size this
 * environment actually loses a tail at, so the common case stays cheap.
 *
 * Capped at 8MB: the runner reads its child through a 64MB maxBuffer, and a
 * merge-blocking lane should not spend minutes proving this.
 */
const TAIL_PAYLOAD_SIZES = [480_000, 2_000_000, 8_000_000];

/**
 * Stand the REAL runner up in a throwaway repo whose only suite FAILS, run it
 * with stdout on a PIPE, and report what a reader would actually have seen.
 *
 * The runner is COPIED, never re-implemented: a hand-written stand-in that
 * "modelled" the write-then-exit sequence would prove only that the model has
 * the bug. REPO_ROOT is derived from the runner's own location, so a copy at
 * <fixture>/scripts/ci/ discovers the fixture tree instead of this repo. The
 * merge-blocking workflow is copied too, so the fixture exercises the same
 * branches production does rather than a degraded variant.
 *
 * @param entry one of the forms above, or null to run the file EXACTLY as it
 *   ships — which is what makes the shipped-form test able to fail.
 * @param tapBytes how much TAP the fixture suite should emit before it fails.
 */
function runFailingLane(entry, tapBytes = 480_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-test-suites-tail-'));
  tailFixtureRoots.push(root);
  const ciDir = path.join(root, 'scripts', 'ci');
  fs.mkdirSync(ciDir, { recursive: true });

  let src = fs.readFileSync(path.join(REPO_ROOT, RUNNER_PATH), 'utf8');
  if (entry !== null) {
    src = src.replace(ENTRY_EXITCODE, entry).replace(ENTRY_EXIT, entry);
    assert.ok(
      src.includes(entry),
      `could not install the entry form "${entry}" — the runner's entry point was rewritten, so this control is measuring nothing`,
    );
  }
  fs.writeFileSync(path.join(ciDir, 'check-node-test-suites.mjs'), src);
  fs.copyFileSync(
    path.join(REPO_ROOT, 'scripts/ci/_logical-lines.mjs'),
    path.join(ciDir, '_logical-lines.mjs'),
  );
  const wf = MERGE_BLOCKING_LANES[0].workflow;
  fs.mkdirSync(path.join(root, path.dirname(wf)), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, wf), path.join(root, wf));

  // One suite emitting ~`tapBytes` of TAP, failing LAST — the incident's shape.
  // The bulk must exceed what THIS environment's receiving buffer accepts before
  // the write queues, or the tail survives by accident and this stops measuring;
  // that size is discovered by findTruncationThreshold(), never guessed. Names
  // carry the volume (two lines each: `# Subtest:` and the result line), so the
  // payload scales without spawning hundreds of tests.
  const CASES = 60;
  const nameLen = Math.max(1000, Math.ceil(tapBytes / (CASES * 2)));
  const suiteDir = path.join(root, 'apps', 'bulk', 'tests');
  fs.mkdirSync(suiteDir, { recursive: true });
  fs.writeFileSync(
    path.join(suiteDir, 'bulk.test.mjs'),
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      `const wide = (n) => \`bulk case \${n} \` + 'y'.repeat(${nameLen});`,
      `for (let i = 0; i < ${CASES}; i++) test(wide(i), () => assert.equal(1, 1));`,
      "test('the assertion that FAILS', () => assert.equal(1, 2));",
      '',
    ].join('\n'),
  );

  // stdio defaults to pipe — that IS the condition under test. CI is cleared so
  // the run cannot divert into the CI-only sh branch, which is not what this
  // measures; the failing-child path through decide() ignores `ci` anyway.
  //
  // NODE_TEST_* must go. This file runs under `node --test`, which exports
  // NODE_TEST_CONTEXT=child-v8 to signal "report over the v8 serializer, not
  // TAP" — and a plain spawn inherits it two levels down, so the fixture's
  // `node --test --test-reporter=tap` grandchild emitted no TAP at all. Measured:
  // 702 bytes of preamble and nothing else, from BOTH entry forms, which reads
  // exactly like the truncation under investigation. Leaving it set would have
  // made this control fail identically whether the bug was present or fixed.
  const env = { ...process.env, CI: '' };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;

  const r = spawnSync(process.execPath, [path.join(ciDir, 'check-node-test-suites.mjs')], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    env,
  });
  assert.ok(!r.error, `could not run the fixture runner: ${r.error?.message}`);
  const out = r.stdout ?? '';
  // The fixture must actually have RUN something, and this has to be checked
  // separately from the tail: a run that never produced TAP is short in exactly
  // the way a truncated one is, so without this the control would report the
  // defect's signature when the harness itself was broken (it did — 702 bytes,
  // both forms, see NODE_TEST_* above).
  assert.match(
    out,
    /discovered 1 node:test suite\(s\)/,
    `the fixture runner did not discover its one suite — it is not measuring this repo's runner:\n${out.slice(0, 400)}`,
  );
  assert.ok(
    out.length > 50_000,
    `the fixture emitted only ${out.length} bytes, far below the ~146KB a truncated run still delivers — the suite never really produced TAP, so this control measured nothing. stderr tail: ${(r.stderr ?? '').trim().slice(-300)}`,
  );
  return {
    status: r.status,
    bytes: out.length,
    hasNotOk: /^not ok \d+/m.test(out),
    hasVerdict: out.includes('[node-test-suites] FAIL:'),
  };
}

/**
 * Everything the tail tests need, calibrated against the REAL runner.
 *
 * WHY CALIBRATION, AND WHY NOT A PROBE. This control first keyed on
 * `process.platform` — POSIX truncates, Windows does not. CI falsified that: on
 * ubuntu-latest process.exit() delivered 486,374 of 486,374 bytes. The second
 * attempt calibrated with a small stand-in script that wrote N bytes and exited,
 * and CI falsified THAT too, more usefully: the stand-in lost its tail at 512,000
 * bytes (219,264 delivered) while the runner, in the same job, delivered its
 * whole 774,378. A proxy that "models" the code is not the code — the runner
 * spawns a child, parses 700KB of TAP, and writes from a different point in its
 * lifecycle, and all of that changes how much leaves synchronously.
 *
 * So the escalation runs the actual artifact. Measured, one failing suite,
 * stdout on a spawnSync socketpair:
 *
 *     WSL2 Linux, node 22.22.2   146,176 of 486,436 delivered — truncates
 *     WSL2 Linux, node 20.19.4   219,264 of 486,436 delivered — truncates
 *     Windows,    node 24.18.0   everything delivered
 *     ubuntu-latest (GHA)        everything delivered at 486KB and at 774KB
 *
 * Not the OS, not the node version: what survives is however much the receiving
 * buffer took before the write had to queue, and that is per-environment. The
 * only honest question is whether THIS environment can express the defect at a
 * payload we are willing to run, and the only honest way to ask is to try it.
 */
let tailRuns;
function tailPair() {
  if (tailRuns) return tailRuns;
  let legacy = null;
  let tapBytes = TAIL_PAYLOAD_SIZES[TAIL_PAYLOAD_SIZES.length - 1];
  let truncates = false;
  for (const size of TAIL_PAYLOAD_SIZES) {
    legacy = runFailingLane(ENTRY_EXIT, size);
    tapBytes = size;
    if (!legacy.hasNotOk && !legacy.hasVerdict) {
      truncates = true;
      break;
    }
  }
  // The shipped form is measured at the SAME payload, so the pair is comparable.
  tailRuns = { legacy, shipped: runFailingLane(null, tapBytes), tapBytes, truncates };
  return tailRuns;
}

test('#3466 — a FAILING suite still emits BOTH its `not ok` and its FAIL verdict', () => {
  // THE assertion. Runs the entry point exactly as it ships, at whatever payload
  // the calibration above found this environment can express the defect at — so
  // reverting the fix turns this red wherever it CAN go red, and the CONTROL
  // below says plainly when that is nowhere.
  const { shipped } = tailPair();
  assert.ok(
    shipped.hasNotOk,
    `the failing assertion's \`not ok\` line never reached the reader (${shipped.bytes} bytes survived) — a red lane with no visible cause is #3466 again`,
  );
  assert.ok(
    shipped.hasVerdict,
    `the [node-test-suites] FAIL: verdict never reached the reader (${shipped.bytes} bytes survived)`,
  );
});

test('#3466 — the fix does not soften the exit status the lane depends on', () => {
  // process.exitCode must produce the same non-zero exit process.exit() did.
  // Truncation was never the risk here; silently returning 0 would be worse than
  // the bug, so both forms are pinned to the SAME non-zero status.
  const { shipped, legacy } = tailPair();
  assert.notEqual(shipped.status, 0, 'a failing suite no longer fails this lane');
  assert.equal(
    shipped.status,
    legacy.status,
    'the entry form changed the exit status, not just the flushing',
  );
});

test('#3466 CONTROL: the harness can SEE the truncation (or says it cannot)', () => {
  // Without this, the behavioural test is unfalsifiable in some environments and
  // nobody would know which. It has now caught two wrong models of its own
  // subject (the platform split, then the stand-in probe), which is the entire
  // reason it exists.
  const { truncates, shipped, tapBytes, legacy } = tailPair();

  // Say what was measured, every run, in the log. Both branches below PASS, so
  // without this the lane cannot tell you whether it proved anything — and this
  // environment is genuinely marginal: ubuntu-latest delivered 774,378 bytes
  // whole in one run and truncated at a SMALLER payload in the next, because
  // what escapes synchronously depends on how much the reader had drained at
  // that instant. A number in the log is the difference between a receipt and a
  // guess about which branch ran.
  console.log(
    `[#3466] ${process.platform} ${process.version}: payload=${tapBytes} `
    + `truncates=${truncates} exit-form-delivered=${legacy.bytes} shipped-delivered=${shipped.bytes}`,
  );

  if (!truncates) {
    // Honest, and NOT a silent pass: this environment delivered every byte at
    // every size tried, so the behavioural test above cannot fail here and the
    // shape assertion is what holds the fix. Declared, never skipped.
    assert.ok(
      shipped.hasNotOk && shipped.hasVerdict,
      `the shipped runner lost its tail (${shipped.bytes} bytes) in an environment where the process.exit() form did not (${legacy.bytes} bytes) — the two measurements disagree, so one of them is wrong`,
    );
    return;
  }

  // Truncation WAS reproduced, so the behavioural test has teeth at this size.
  assert.ok(
    !legacy.hasNotOk && !legacy.hasVerdict,
    `calibration said this environment truncates at ${tapBytes} bytes but the process.exit() run came back whole (${legacy.bytes} bytes) — the calibration and the assertion disagree`,
  );
});

test('#3466 — the entry point does not hand main()\'s result to process.exit()', () => {
  // A SHAPE assertion, which is normally the weak kind. It is here because the
  // behavioural test above is structurally unable to fail on Windows, so on a
  // Windows dev box this is the only thing between a reverted fix and a
  // regression that reappears only in CI — the same blind spot that produced
  // #3466. It is a companion to the behavioural test, never a substitute.
  const src = fs.readFileSync(path.join(REPO_ROOT, RUNNER_PATH), 'utf8');
  assert.ok(
    src.includes(ENTRY_EXITCODE),
    'the entry point no longer assigns process.exitCode',
  );
  assert.ok(
    !/process\.exit\(main\(/.test(src),
    'the entry point calls process.exit(main(…)) again — a pipe-backed stdout will lose the tail of a failing run (#3466)',
  );
});
