/**
 * Tests for scripts/ci/acr-build-pool.mjs and the pool wiring in
 * .github/workflows/build-fiab-images-acr-tasks.yml.
 *
 * The repo has no node YAML parser, so the workflow is sliced into top-level
 * jobs by indentation (same technique as the other workflow guards). Every
 * assertion below names, in its message, the input that turns it red.
 *
 * Run: node --test scripts/ci/__tests__/acr-build-pool.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clampCount, decideRelease, release, acquire, isUnsettled, resolvePoolApps, releaseWaits } from '../acr-build-pool.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WF = (process.env.ACR_POOL_TEST_WF
  ?? join(ROOT, '.github', 'workflows', 'build-fiab-images-acr-tasks.yml'));
const text = readFileSync(WF, 'utf8').replace(/\r\n/g, '\n');

/** Map job-id -> body, from the `jobs:` section (2-space-indented keys). */
function jobs() {
  const body = text.slice(text.indexOf('\njobs:\n') + 6);
  const out = {};
  let cur = null;
  for (const line of body.split('\n')) {
    const m = /^  ([a-z0-9_-]+):\s*$/.exec(line);
    if (m) { cur = m[1]; out[cur] = ''; continue; }
    if (cur) out[cur] += line + '\n';
  }
  return out;
}
const J = jobs();

// ---- clamp ---------------------------------------------------------------
test('clampCount: 0 and negatives clamp UP to 1 (a 0 would starve the build)', () => {
  assert.equal(clampCount('0'), 1, 'input "0" must not yield 0');
  assert.equal(clampCount('-3'), 1);
});
test('clampCount: 99 clamps DOWN to 4 (a typo must not multiply spend)', () => {
  assert.equal(clampCount('99'), 4, 'input "99" must be capped at 4');
  assert.equal(clampCount('4'), 4);
  assert.equal(clampCount('2'), 2);
});
test('clampCount: blank/junk falls back to the default 2', () => {
  assert.equal(clampCount(''), 2);
  assert.equal(clampCount('abc'), 2);
  assert.equal(clampCount(undefined), 2);
});

// ---- release decision ----------------------------------------------------
const base = { exists: true, count: 2, queueCount: 0, activeRuns: 0 };
test('decideRelease: scales only when count>0 AND queue=0 AND active=0', () => {
  assert.equal(decideRelease(base).action, 'scale');
  assert.equal(decideRelease({ ...base, queueCount: 1 }).action, 'leave', 'queueCount=1 must NOT scale');
  assert.equal(decideRelease({ ...base, activeRuns: 1 }).action, 'leave', 'activeRuns=1 must NOT scale');
  assert.equal(decideRelease({ ...base, activeRuns: null }).action, 'unknown', 'unreadable runs must NOT scale');
  assert.equal(decideRelease({ ...base, queueCount: null }).action, 'unknown');
  assert.equal(decideRelease({ ...base, count: 0 }).action, 'noop');
});

/** Fake az keyed on the verb; records calls. */
function fakeAz({ pools = [{ name: 'p', count: 2 }], queue = 0, runs = [], failRuns = false, failList = false, afterCount = 0, failUpdate = false }) {
  const calls = [];
  const az = (args) => {
    calls.push(args.join(' '));
    const j = args.join(' ');
    if (j.startsWith('acr agentpool list')) return failList ? { ok: false, err: 'boom' } : { ok: true, value: pools };
    if (j.includes('--queue-count')) return { ok: true, value: { count: queue } };
    if (j.startsWith('acr task list-runs')) return failRuns ? { ok: false, err: 'denied' } : { ok: true, value: runs };
    if (j.startsWith('acr agentpool update')) return failUpdate ? { ok: false, err: 'conflict' } : { ok: true, value: {} };
    if (j.startsWith('acr agentpool show')) return { ok: true, value: { count: afterCount } };
    return { ok: false, err: 'unexpected ' + j };
  };
  return { az, calls };
}
const updated = (calls) => calls.some((c) => c.startsWith('acr agentpool update'));

test('release: scales to 0 and reads back when idle', () => {
  const f = fakeAz({});
  const r = release('acr', 'p', f.az);
  assert.equal(r.code, 0);
  assert.ok(updated(f.calls), 'an idle pool at count 2 must be updated');
  assert.match(r.msg, /read-back count=0/);
});
test('release: FAILS when the read-back count is not 0 (afterCount=1)', () => {
  const r = release('acr', 'p', fakeAz({ afterCount: 1 }).az);
  assert.equal(r.code, 1, 'read-back count=1 must exit 1, not report success');
  assert.match(r.msg, /still billing/);
});
test('release: FAILS when the update itself errors', () => {
  assert.equal(release('acr', 'p', fakeAz({ failUpdate: true }).az).code, 1);
});
test('release: does NOT scale while a run is active on the pool (kill-in-flight guard)', () => {
  const f = fakeAz({ runs: [{ agentPoolName: 'p' }] });
  const r = release('acr', 'p', f.az);
  assert.equal(r.code, 0);
  assert.equal(updated(f.calls), false, 'an active run on pool p must prevent any update');
  // positive pair: the same run on a DIFFERENT pool does not block.
  const g = fakeAz({ runs: [{ agentPoolName: 'other' }] });
  release('acr', 'p', g.az);
  assert.equal(updated(g.calls), true, 'a run on another pool must not block the release');
});
test('release: does NOT scale while the queue is non-empty (queue=2)', () => {
  const f = fakeAz({ queue: 2 });
  release('acr', 'p', f.az);
  assert.equal(updated(f.calls), false);
});
test('release: fails closed when runs cannot be listed (failRuns)', () => {
  const f = fakeAz({ failRuns: true });
  const r = release('acr', 'p', f.az);
  assert.equal(r.code, 1, 'unlistable runs must exit 1');
  assert.equal(updated(f.calls), false, 'and must not scale');
});
test('release: fails closed when pools cannot be listed', () => {
  const f = fakeAz({ failList: true });
  assert.equal(release('acr', 'p', f.az).code, 1);
  assert.equal(updated(f.calls), false);
});
test('release: absent pool is a clean no-op (fresh registry, no console build)', () => {
  const f = fakeAz({ pools: [] });
  assert.equal(release('acr', 'p', f.az).code, 0);
  assert.equal(updated(f.calls), false);
});

// ---- workflow wiring -----------------------------------------------------
test('workflow: pool_release exists, is if: always(), and needs resolve+acr_enable+build', () => {
  assert.ok(J.pool_release, 'a pool_release job must exist (missing job turns this red)');
  assert.match(J.pool_release, /^ {4}if: always\(\)\s*$/m, 'dropping `if: always()` lets a failed build skip the scale-down');
  const needs = /^ {4}needs: \[([^\]]*)\]/m.exec(J.pool_release);
  assert.ok(needs, 'pool_release must declare needs');
  const set = needs[1].split(',').map((x) => x.trim());
  for (const j of Object.keys(J).filter((k) => ['resolve', 'acr_enable', 'pool_acquire', 'build'].includes(k))) {
    assert.ok(set.includes(j), `pool_release must need ${j}; adding a build job without listing it turns this red`);
  }
  assert.match(J.pool_release, /acr-build-pool\.mjs release /, 'must call the read-back release script');
  assert.match(J.pool_release, /timeout-minutes: \d+/, 'release job needs its own timeout');
});
test('workflow: every job that runs `az acr build` is a need of pool_release', () => {
  const needs = /^ {4}needs: \[([^\]]*)\]/m.exec(J.pool_release)[1].split(',').map((x) => x.trim());
  const builders = Object.keys(J).filter((k) => /az acr build/.test(J[k]));
  assert.ok(builders.length >= 1, 'positive control: at least one job builds');
  for (const b of builders) assert.ok(needs.includes(b), `builder job ${b} is not in pool_release needs`);
});
test('workflow: build jobs have a hard timeout-minutes', () => {
  const t = /^ {4}timeout-minutes: (\d+)\s*$/m.exec(J.build);
  assert.ok(t, 'build job must set timeout-minutes (removing it lets a hang hold the pool for 6h)');
  assert.ok(Number(t[1]) <= 180, `timeout ${t[1]} is above 180`);
});
test('workflow: scale-up uses the clamped shared count, never a literal --count 1', () => {
  assert.match(J.pool_acquire, /acr-build-pool\.mjs clamp "\$POOL_AGENT_COUNT"/, 'scale-up must go through the clamp');
  assert.match(J.pool_acquire, /acquire --acr "\$ACR" --pool "\$BUILD_POOL_NAME" --count "\$WANT"/, 'acquire must use the clamped value');
  for (const j of ['build', 'pool_acquire']) {
    assert.doesNotMatch(J[j], /agentpool update/, `${j}: no direct az scale; the scripted acquire/release own every scale call`);
  }
});
// #5691 (operator decision 2026-12-10): one pool agent on every boundary. Breaking values: a `|| '2'` (or any
// boundary branch) back in the expression; a default other than '1'; dropping the pool_agent_count override.
test('workflow: POOL_AGENT_COUNT defaults to 1 on every boundary, overridable per dispatch', () => {
  const line = /^ {2}POOL_AGENT_COUNT: (.*)$/m.exec(text);
  assert.ok(line, 'env POOL_AGENT_COUNT must exist');
  assert.equal(line[1].trim(), "${{ inputs.pool_agent_count || '1' }}", 'POOL_AGENT_COUNT must be the dispatch override, else 1');
});

// ---- routing: exactly the declared heavy images use the pool -------------
// #5691: loom-console REQUIRES the pool (OOMs the 8 GB default agent). loom-directlake was there for queue latency
// only, so Commercial moved it back to the shared default agents; Gov (GCC-High / IL5) keeps both.
// Breaking values: directlake back in the Commercial branch; directlake dropped from the Gov branch; console dropped
// from either; the branches swapped (Gov would get console-only); a third boundary added to the Gov test.
const REQUIRED = ['loom-console'];
const GOV_HEAVY = ['loom-console', 'loom-directlake'];
const poolAppsByBoundary = () => {
  const m = /^ {2}POOL_APPS_DEFAULT: \$\{\{ \(inputs\.boundary == 'GCC-High' \|\| inputs\.boundary == 'IL5'\) && '([a-z0-9,-]+)' \|\| '([a-z0-9,-]+)' \}\}$/m.exec(text);
  assert.ok(m, 'env POOL_APPS_DEFAULT must be the Gov-vs-Commercial expression');
  const split = (v) => v.split(',').map((x) => x.trim());
  return { gov: split(m[1]), commercial: split(m[2]) };
};
test('routing: Commercial pools only loom-console; Gov pools console + directlake', () => {
  const { gov, commercial } = poolAppsByBoundary();
  assert.deepEqual(commercial, REQUIRED, 'Commercial POOL_APPS must be exactly loom-console (#5691)');
  assert.deepEqual(gov, GOV_HEAVY, 'Gov POOL_APPS must stay console + directlake (cloud-parity: the cost cut is Commercial dev only)');
});
test('routing: every POOL_APPS name is a real matrix app, and the other apps are NOT routed', () => {
  const names = [...text.matchAll(/\{"name":"([a-z0-9-]+)","ctx"/g)].map((x) => x[1]);
  const all = [...new Set(names)];
  assert.ok(all.length >= 13, `positive control: parsed ${all.length} apps from the default matrix`);
  const { gov, commercial } = poolAppsByBoundary();
  for (const [label, list] of [['commercial', commercial], ['gov', gov]]) {
    for (const h of list) assert.ok(all.includes(h), `${label}: ${h} is not in the matrix: a typo routes nothing`);
    const routed = all.filter((n) => list.includes(n));
    const unrouted = all.filter((n) => !list.includes(n));
    assert.deepEqual([...routed].sort(), [...list].sort(), label);
    assert.equal(unrouted.length, all.length - list.length, `${label}: every non-heavy app must stay on default agents`);
    for (const n of ['loom-unity', 'loom-trino', 'loom-migrate']) assert.ok(unrouted.includes(n), `${label}: ${n} must stay on default agents`);
  }
  assert.ok(!commercial.includes('loom-directlake') && all.includes('loom-directlake'), 'Commercial builds loom-directlake on default agents (#5691)');
});
test('routing: --agent-pool is applied only through the POOL_APPS case gate', () => {
  const step = J.build;
  assert.match(step, /case ",\$POOL_APPS," in \*",\$\{\{ matrix\.name \}\},"\*\)/, 'the gate must test the exact matrix name against POOL_APPS');
  const lits = step.split('\n').filter((l) => /--agent-pool/.test(l) && !/^\s*#/.test(l));
  assert.deepEqual(lits.map((l) => l.trim()), ['POOL_ARGS="--agent-pool $POOL"'], 'a second non-comment --agent-pool site would route an app outside the gate');
  assert.doesNotMatch(step, /matrix\.name \}\}" = "loom-console"/, 'a hard-coded console-only gate bypasses POOL_APPS');
});

// ---- acquire (single scale-up, tolerant of a concurrent update) ----------
/** az fake whose `show` returns the next count in `counts` (last repeats). */
function acquireAz({ counts, updateFails = false, pools = [{ name: 'p' }] }) {
  const calls = [];
  let i = 0;
  const az = (args) => {
    const j = args.join(' ');
    calls.push(j);
    if (j.startsWith('acr agentpool list')) return { ok: true, value: pools };
    if (j.startsWith('acr agentpool create')) return { ok: true, value: {} };
    if (j.startsWith('acr agentpool update')) return updateFails ? { ok: false, err: 'Conflict: operation in progress' } : { ok: true, value: {} };
    if (j.startsWith('acr agentpool show')) { const c = counts[Math.min(i, counts.length - 1)]; i += 1; return { ok: true, value: { count: c } }; }
    return { ok: false, err: 'unexpected ' + j };
  };
  return { az, calls };
}
test('acquire: scales 0 -> 2 and reads back', () => {
  const f = acquireAz({ counts: [0, 2] });
  const r = acquire('acr', 'p', 2, f.az);
  assert.equal(r.code, 0);
  assert.ok(f.calls.some((c) => c.includes('--count 2')), 'a pool at 0 must be updated to 2');
});
test('acquire: a CONCURRENT update (our update 409s) is tolerated when the re-read shows count >= want', () => {
  const f = acquireAz({ counts: [0, 2], updateFails: true });
  const r = acquire('acr', 'p', 2, f.az, { attempts: 3 });
  assert.equal(r.code, 0, 'update error + re-read count=2 must proceed');
});
test('acquire: FAILS when count stays below want after all attempts (count 1 < 2)', () => {
  const f = acquireAz({ counts: [0, 1, 1, 1, 1, 1, 1], updateFails: true });
  const slept = [];
  const r = acquire('acr', 'p', 2, f.az, { attempts: 3, sleep: (ms) => slept.push(ms) });
  assert.equal(r.code, 1, 'count=1 < want=2 must fail loudly');
  assert.match(r.msg, /did NOT reach count 2/);
  assert.equal(slept.length, 2, 'bounded: attempts=3 sleeps exactly twice');
  assert.equal(f.calls.filter((c) => c.startsWith('acr agentpool update')).length, 3);
});
test('acquire: a pool already above want is accepted without an update', () => {
  const f = acquireAz({ counts: [3] });
  assert.equal(acquire('acr', 'p', 2, f.az).code, 0);
  assert.equal(f.calls.some((c) => c.startsWith('acr agentpool update')), false);
});
test('acquire: creates the pool when absent', () => {
  const f = acquireAz({ counts: [2], pools: [] });
  assert.equal(acquire('acr', 'p', 2, f.az).code, 0);
  assert.ok(f.calls.some((c) => c.startsWith('acr agentpool create') && c.includes('--tier S3')));
});

// ---- acquire waits out an unsettled (Queued) pool (runs 50929078602, 50983425694) ----
/** az fake: `show` walks `states` (last repeats); update is refused with the
 *  real RegistryStatusConflict text while the CURRENT state is not settled. */
function stateAz(states, { count = 0 } = {}) {
  const calls = [];
  let i = 0;
  let cnt = count;
  const cur = () => states[Math.min(i, states.length - 1)];
  const az = (args) => {
    const j = args.join(' ');
    calls.push(j);
    if (j.startsWith('acr agentpool list')) return { ok: true, value: [{ name: 'p' }] };
    if (j.startsWith('acr agentpool show')) { const s = cur(); i += 1; return { ok: true, value: { count: cnt, provisioningState: s } }; }
    if (j.startsWith('acr agentpool update')) {
      const s = cur();
      if (s !== 'Succeeded') return { ok: false, err: `Code: RegistryStatusConflict | Message: Cannot perform the operation as the resource 'p' is in '${s}' state.` };
      cnt = Number(args[args.indexOf('--count') + 1]);
      return { ok: true, value: {} };
    }
    return { ok: false, err: 'unexpected ' + j };
  };
  return { az, calls };
}
const updates = (calls) => calls.filter((c) => c.startsWith('acr agentpool update')).length;

test('acquire: a Queued pool is WAITED OUT, no update is issued until it settles, then it scales', () => {
  // Breaking input: 3 Queued reads. Without the wait the first update fires against
  // 'Queued' and is refused (RegistryStatusConflict) - updates would be >= 1 before settle.
  const f = stateAz(['Queued', 'Queued', 'Queued', 'Succeeded']);
  const slept = [];
  const r = acquire('acr', 'p', 1, f.az, { attempts: 5, sleep: (ms) => slept.push(ms), waitSeconds: 600, pollSeconds: 7 });
  assert.equal(r.code, 0, r.msg);
  assert.deepEqual(slept, [7000, 7000, 7000, 15000], '3 poll sleeps (one per Queued read) then ONE update-backoff sleep');
  assert.equal(updates(f.calls), 1, 'exactly one update, issued only after the state read Succeeded');
  assert.match(r.msg, /waited 21s/);
});
test('acquire: a pool that stays Queued FAILS CLOSED with the true state and wait, after the bounded budget', () => {
  // Breaking input: state never leaves Queued. The message must NOT claim a cause beyond what was read.
  const f = stateAz(['Queued']);
  const slept = [];
  const r = acquire('acr', 'p', 1, f.az, { attempts: 2, sleep: (ms) => slept.push(ms), waitSeconds: 63, pollSeconds: 7 });
  assert.equal(r.code, 1, 'a never-settling pool must exit 1, not report success');
  assert.match(r.msg, /did NOT reach count 1/);
  assert.match(r.msg, /last observed provisioningState: Queued/);
  assert.match(r.msg, /waited 63s of a 63s budget/);
  assert.match(r.msg, /az acr agentpool show -r acr -n p/, 'must hand back the concrete check command');
  assert.equal(slept.filter((m) => m === 7000).length, 9, 'wait budget is bounded: 63s / 7s = 9 polls, shared across attempts');
  assert.equal(updates(f.calls), 2, 'after the budget is spent every attempt still tries the update (state may be stale)');
});
test('acquire: a settled pool (Succeeded) is updated at once with no wait', () => {
  const f = stateAz(['Succeeded']);
  const slept = [];
  const r = acquire('acr', 'p', 1, f.az, { sleep: (ms) => slept.push(ms), pollSeconds: 7 });
  assert.equal(r.code, 0, r.msg);
  assert.equal(slept.filter((m) => m === 7000).length, 0, 'positive pair: no poll-sleep when the pool is already settled');
});
test('isUnsettled: Queued/Updating are unsettled; Succeeded/Failed/Canceled/absent are not', () => {
  assert.equal(isUnsettled('Queued'), true);
  assert.equal(isUnsettled('Updating'), true);
  for (const s of ['Succeeded', 'Failed', 'Canceled', '', undefined, null]) assert.equal(isUnsettled(s), false, String(s));
});

// ---- pool_apps resolution + run-filter fail-closed -----------------------
test('resolvePoolApps: default / none / list / malformed', () => {
  assert.deepEqual(resolvePoolApps('default', 'a,b'), ['a', 'b']);
  assert.deepEqual(resolvePoolApps('', 'a,b'), ['a', 'b']);
  assert.deepEqual(resolvePoolApps('none', 'a,b'), [], '"none" must put nothing on the pool');
  assert.deepEqual(resolvePoolApps('x, y', 'a,b'), ['x', 'y']);
  assert.throws(() => resolvePoolApps('x;rm -rf', 'a'), /invalid app name/, 'a shell metachar must be rejected');
});
test('release: fails CLOSED if listed runs carry no agentPoolName key at all (renamed field)', () => {
  const f = fakeAz({ runs: [{ somethingElse: 'p' }] });
  const r = release('acr', 'p', f.az);
  assert.equal(r.code, 1, 'rows without the key must not be read as "no active runs"');
  assert.equal(updated(f.calls), false);
  // positive pair: rows WITH the key (null = default agent) are readable and do not block.
  const g = fakeAz({ runs: [{ agentPoolName: null }] });
  release('acr', 'p', g.az);
  assert.equal(updated(g.calls), true);
});
test('workflow: pool_acquire exists, build needs it but tolerates its failure, release needs it', () => {
  assert.ok(J.pool_acquire, 'pool_acquire job must exist');
  assert.match(J.pool_acquire, /^ {4}needs: \[resolve, acr_enable\]/m);
  assert.match(J.pool_acquire, /acr-build-pool\.mjs acquire /);
  assert.match(J.build, /^ {4}needs: \[[^\]]*pool_acquire[^\]]*\]/m, 'both pool legs must wait for the single scale-up');
  assert.match(J.build, /^ {4}if: \$\{\{ !cancelled\(\)/m, 'build must not require pool_acquire success (default-agent images still build); and !cancelled() not always()');
  assert.doesNotMatch(J.build, /^ {4}if: .*always\(\)/m, 'always() would start builds on a cancelled run');
  assert.match(J.build, /needs\.pool_acquire\.result \}\}" != "success"/, 'a pool leg must fail loudly when acquire did not succeed');
});
test('workflow: pool_apps input exists on dispatch and call', () => {
  assert.equal((text.match(/^ {6}pool_apps:/gm) || []).length, 2, 'workflow_dispatch and workflow_call must both declare pool_apps');
});

// ---- bounded drain wait (Gov / blue-green release) ----------------------
/** Fake az whose queue depth follows a script, one value per --queue-count read. */
function drainingAz(queueSeq) {
  const f = fakeAz({});
  let i = 0;
  const az = (args) => {
    if (args.join(' ').includes('--queue-count')) {
      f.calls.push(args.join(' '));
      const q = queueSeq[Math.min(i, queueSeq.length - 1)];
      i += 1;
      return { ok: true, value: { count: q } };
    }
    return f.az(args);
  };
  return { az, calls: f.calls };
}

test('release --wait: a queue that drains within the budget IS scaled down (queue 2 -> 1 -> 0)', () => {
  const d = drainingAz([2, 1, 0]);
  const slept = [];
  const r = release('acr', 'p', d.az, { waitSeconds: 60, pollSeconds: 15, sleep: (ms) => slept.push(ms) });
  assert.equal(r.code, 0);
  assert.ok(updated(d.calls), 'queue reaching 0 inside the wait must trigger the scale-down; a release that never re-reads turns this red');
  assert.deepEqual(slept, [15000, 15000], 'two polls, then the pool is released');
});
test('release --wait: a queue that never drains is NOT scaled and the wait is BOUNDED (60s/15s = 4 polls, not more)', () => {
  const d = drainingAz([3]);
  const slept = [];
  const r = release('acr', 'p', d.az, { waitSeconds: 60, settleSeconds: 0, pollSeconds: 15, sleep: (ms) => slept.push(ms) });
  assert.equal(updated(d.calls), false, 'queue=3 for the whole budget must never reach an update');
  assert.equal(slept.length, 4, 'an unbounded loop would sleep more than ceil(60/15)=4 times');
  assert.match(r.msg, /after 60s of a 60s budget/);
});
test('release: a zero budget never sleeps on a busy pool', () => {
  const slept = [];
  release('acr', 'p', drainingAz([3]).az, { settleSeconds: 0, sleep: (ms) => slept.push(ms) });
  assert.equal(slept.length, 0, 'waits of 0 must stay a single read');
});
test('release --wait: an UNREADABLE run list is not waited on and not scaled (unknown is not busy)', () => {
  const f = fakeAz({ failRuns: true });
  const slept = [];
  const r = release('acr', 'p', f.az, { waitSeconds: 60, sleep: (ms) => slept.push(ms) });
  assert.equal(r.code, 1);
  assert.equal(slept.length, 0, 'only a measured-busy pool is waited on');
  assert.equal(updated(f.calls), false);
});

// ---- release waits out an unsettled pool (run 51180110672) ----------------
/** az fake over stateAz: update is refused while the current state is unsettled,
 *  and a run is listed on the pool once `buildAfter` shows have happened. */
function releaseStateAz(states, { buildAfter = Infinity } = {}) {
  const f = stateAz(states, { count: 1 });
  let shows = 0;
  let count = 1;
  const az = (args) => {
    const j = args.join(' ');
    if (j.startsWith('acr agentpool list')) { f.calls.push(j); return { ok: true, value: [{ name: 'p', count }] }; }
    if (j.includes('--queue-count')) { f.calls.push(j); return { ok: true, value: { count: 0 } }; }
    if (j.startsWith('acr task list-runs')) {
      f.calls.push(j);
      return { ok: true, value: shows >= buildAfter ? [{ agentPoolName: 'p' }] : [] };
    }
    const r = f.az(args);
    if (j.startsWith('acr agentpool show')) shows += 1;
    if (j.startsWith('acr agentpool update') && r.ok) count = 0;
    return r;
  };
  return { az, calls: f.calls };
}

test('release: an unsettled pool is waited out, then updated once and read back at 0', () => {
  // Breaking input: 3 unsettled reads. Without the wait all 3 updates are refused and it exits 1.
  const f = releaseStateAz(['Queued', 'Queued', 'Creating', 'Succeeded']);
  const slept = [];
  const r = release('acr', 'p', f.az, { sleep: (ms) => slept.push(ms), pollSeconds: 7 });
  assert.equal(r.code, 0, r.msg);
  assert.match(r.msg, /read-back count=0/);
  assert.deepEqual(slept, [7000, 7000, 7000], '3 polls and no update backoff');
  assert.equal(updates(f.calls), 1, 'the only update is issued after the pool settled');
});
test('release: a pool that never settles FAILS CLOSED naming the state and the time waited', () => {
  const f = releaseStateAz(['Queued']);
  const slept = [];
  const r = release('acr', 'p', f.az, { sleep: (ms) => slept.push(ms), settleSeconds: 63, pollSeconds: 7 });
  assert.equal(r.code, 1, 'a never-settling pool must not be reported released');
  assert.match(r.msg, /last observed provisioningState: Queued/);
  assert.match(r.msg, /waited 63s of a 63s budget/);
  assert.equal(slept.filter((m) => m === 7000).length, 9, '63s / 7s = 9 polls, shared across the 3 attempts');
});
test('release: a build that starts DURING the settle wait blocks the scale-down', () => {
  // Breaking input: no run at the first assessment, one after 2 shows. Deciding
  // only before the wait would issue --count 0 under that build.
  const f = releaseStateAz(['Queued', 'Queued', 'Succeeded'], { buildAfter: 2 });
  const r = release('acr', 'p', f.az, { pollSeconds: 7 });
  assert.equal(r.code, 0, r.msg);
  assert.match(r.msg, /leave - \d+ run\(s\) active/);
  assert.equal(updates(f.calls), 0, 'no update may be issued once a run is active');
});
test('release: a build that starts during a retry backoff blocks the next update', () => {
  // Breaking input: first update fails, a run appears before the second. Retrying blind would send 3 updates.
  const f = fakeAz({ failUpdate: true });
  let started = false;
  const az = (args) => (args.join(' ').startsWith('acr task list-runs') && started
    ? { ok: true, value: [{ agentPoolName: 'p' }] } : f.az(args));
  const r = release('acr', 'p', az, { sleep: () => { started = true; } });
  assert.equal(r.code, 0, r.msg);
  assert.equal(updates(f.calls), 1, 'only the pre-build attempt');
});
test('release: busy and unsettled waits draw on ONE budget', () => {
  // Breaking input: busy for 4 reads, then `Queued` for good. 70s / 7s = 10 polls in all.
  // A separate budget for each kind of wait would poll 14 times.
  let reads = 0;
  const az = (args) => {
    const j = args.join(' ');
    if (j.startsWith('acr agentpool list')) return { ok: true, value: [{ name: 'p', count: 1 }] };
    if (j.includes('--queue-count')) { reads += 1; return { ok: true, value: { count: reads <= 4 ? 1 : 0 } }; }
    if (j.startsWith('acr task list-runs')) return { ok: true, value: [] };
    if (j.startsWith('acr agentpool update')) return { ok: false, err: 'RegistryStatusConflict' };
    return { ok: true, value: { count: 1, provisioningState: 'Queued' } };
  };
  const slept = [];
  const r = release('acr', 'p', az, { sleep: (ms) => slept.push(ms), pollSeconds: 7, settleSeconds: 70 });
  assert.equal(r.code, 1, r.msg);
  assert.equal(slept.filter((m) => m === 7000).length, 10);
  assert.match(r.msg, /waited 70s of a 70s budget/);
});

// ---- the workflow's settle budget covers the measured incident ------------
test('workflow: pool_release settles a pool that needs 1300 s, using the configured --settle-seconds', () => {
  // Breaking input: --settle-seconds 600 (or none) in the workflow. Measured 2026-12-22: about 21 min unsettled.
  const line = /acr-build-pool\.mjs (release [^|\n]*)/.exec(J.pool_release);
  assert.ok(line, 'positive control: the release command line must be found');
  const waits = releaseWaits(line[1].trim().split(/\s+/));
  let elapsed = 0;
  let count = 1;
  const state = () => (elapsed >= 1300_000 ? 'Succeeded' : 'Creating');
  const az = (args) => {
    const j = args.join(' ');
    if (j.startsWith('acr agentpool list')) return { ok: true, value: [{ name: 'p', count }] };
    if (j.includes('--queue-count')) return { ok: true, value: { count: 0 } };
    if (j.startsWith('acr task list-runs')) return { ok: true, value: [] };
    if (j.startsWith('acr agentpool show')) return { ok: true, value: { count, provisioningState: state() } };
    if (state() !== 'Succeeded') return { ok: false, err: 'RegistryStatusConflict' };
    count = 0;
    return { ok: true, value: {} };
  };
  const r = release('acr', 'p', az, { ...waits, sleep: (ms) => { elapsed += ms; } });
  assert.equal(r.code, 0, r.msg);
  assert.match(r.msg, /read-back count=0/);
  // The job must outlive the whole budget at 20 s per 15 s poll, plus 5 min of other work.
  const t = /^ {4}timeout-minutes: (\d+)\s*$/m.exec(J.pool_release);
  assert.ok(Number(t[1]) >= (waits.settleSeconds / 15) * 20 / 60 + 5, `timeout ${t[1]} cannot hold the budget`);
});
test('releaseWaits: defaults, caps and junk', () => {
  assert.deepEqual(releaseWaits([]), { waitSeconds: 0, settleSeconds: 600 });
  assert.deepEqual(releaseWaits(['--wait-seconds', '9999', '--settle-seconds', '9999']), { waitSeconds: 900, settleSeconds: 1800 });
  assert.deepEqual(releaseWaits(['--wait-seconds', 'x', '--settle-seconds', '-5']), { waitSeconds: 0, settleSeconds: 0 });
});

// ---- release re-checks a busy pool within its settle budget (#5946) ---------
/** az fake: `queue(reads)` and `runs(reads)` are functions of the queue-count reads so far. */
function busyAz({ queue = () => 0, runs = () => [], failListAt = -1 } = {}) {
  const calls = [];
  let reads = 0;
  let lists = 0;
  let count = 1;
  const az = (args) => {
    const j = args.join(' ');
    calls.push(j);
    if (j.startsWith('acr agentpool list')) {
      lists += 1;
      return lists === failListAt ? { ok: false, err: 'InternalServerError' } : { ok: true, value: [{ name: 'p', count }] };
    }
    if (j.includes('--queue-count')) { reads += 1; return { ok: true, value: { count: queue(reads) } }; }
    if (j.startsWith('acr task list-runs')) return { ok: true, value: j.includes('--run-status Running') ? runs(reads) : [] };
    if (j.startsWith('acr agentpool update')) { count = 0; return { ok: true, value: {} }; }
    return { ok: true, value: { count, provisioningState: 'Succeeded' } };
  };
  return { az, calls };
}

test('release: a queue count that reads 1 with no run listed is re-checked, then scaled (run 51206376988)', () => {
  // Breaking input: the queue reads 1 three times and waitSeconds is 0 (pool_release). Without a re-check
  // inside the settle budget the job ends green with the pool at 1.
  const f = busyAz({ queue: (n) => (n <= 3 ? 1 : 0) });
  const slept = [];
  const r = release('acr', 'p', f.az, { sleep: (ms) => slept.push(ms) });
  assert.equal(r.code, 0, r.msg);
  assert.match(r.msg, /read-back count=0/);
  assert.equal(slept.length, 3);
  assert.equal(updates(f.calls), 1);
});
test('release: budget spent with a run still listed leaves the pool up and says who releases it', () => {
  // Breaking input: a run that never finishes. Dropping the run id, the owner or warn turns this red.
  const f = busyAz({ runs: () => [{ agentPoolName: 'p', runId: 'cj99' }] });
  const slept = [];
  const r = release('acr', 'p', f.az, { sleep: (ms) => slept.push(ms), settleSeconds: 45 });
  assert.equal(r.code, 0, r.msg);
  assert.equal(r.warn, true, 'a pool left up must be a ::warning::, not a plain line');
  assert.match(r.msg, /LEFT UP at count=1/);
  assert.match(r.msg, /run\(s\) cj99 still/);
  assert.match(r.msg, /release step of the workflow that submitted them/);
  assert.equal(slept.length, 3, '45s / 15s');
  assert.equal(updates(f.calls), 0);
});
test('release: budget spent on a queue count with no listed run exits 1: nobody will release it', () => {
  // Breaking input: queue stuck at 1. Exit 0 here is the silent green.
  const f = busyAz({ queue: () => 1 });
  const r = release('acr', 'p', f.az, { settleSeconds: 45 });
  assert.equal(r.code, 1, r.msg);
  assert.match(r.msg, /NOBODY is expected to release it/);
  assert.match(r.msg, /az acr agentpool update -r acr -n p --count 0/);
  assert.equal(updates(f.calls), 0);
});
test('release: the budget is wall clock, so slow az reads cannot run past it', () => {
  // Breaking input: each poll costs 100 s of real time. Counting only the 15 s sleeps would poll 20 times.
  const f = busyAz({ queue: () => 1 });
  let clock = 0;
  const slept = [];
  const r = release('acr', 'p', f.az, { settleSeconds: 300, now: () => clock, sleep: (ms) => { slept.push(ms); clock += 100_000; } });
  assert.equal(r.code, 1);
  assert.equal(slept.length, 3, '300s budget / 100s per round');
  assert.match(r.msg, /after 300s of a 300s budget/);
});
test('release: one failed read during a busy wait is re-read, not fatal', () => {
  // Breaking input: the 2nd pool list fails. Returning on it exits 1 with the pool still up.
  const f = busyAz({ queue: (n) => (n <= 1 ? 1 : 0), failListAt: 2 });
  const r = release('acr', 'p', f.az);
  assert.equal(r.code, 0, r.msg);
  assert.match(r.msg, /read-back count=0/);
});
/** A pool at count 2 whose run list is `runs`; the update sets the count to 0. */
function listedAz(runs, { queue = 0, failSucceeded = false } = {}) {
  let count = 2;
  const calls = [];
  const az = (args) => {
    calls.push(args.join(' '));
    const c = args.slice(0, 3).join(' ');
    if (c === 'acr agentpool update') { count = 0; return { ok: true, value: {} }; }
    if (c === 'acr agentpool list') return { ok: true, value: [{ name: 'p', count, provisioningState: 'Succeeded' }] };
    if (c === 'acr agentpool show') return { ok: true, value: args.includes('--queue-count') ? { count: queue } : { name: 'p', count, provisioningState: 'Succeeded' } };
    if (c === 'acr task list-runs') {
      const state = args[args.indexOf('--run-status') + 1];
      if (failSucceeded && state === 'Succeeded') return { ok: false, err: 'throttled' };
      return { ok: true, value: runs.filter((r) => r.status === state) };
    }
    return { ok: false, err: `unexpected ${c}` };
  };
  return { az, calls };
}
const row = (runId, status, createTime, agentPoolName = 'p') => ({ runId, status, createTime, agentPoolName });
const OLD = row('cjat9', 'Queued', '2026-12-23T16:40:56.937592+00:00');
const NEWER = '2026-12-24T01:45:59.708363+00:00';

test('release: a Queued run that the pool passed over does not hold it (cjat9 held four builds for 30 min each)', () => {
  const { az, calls } = listedAz([OLD, row('cjavy', 'Succeeded', NEWER)]);
  const r = release('a', 'p', az);
  assert.equal(r.code, 0, r.msg);
  assert.ok(updated(calls), 'the pool must be scaled to 0');
});

test('release: a Queued run is NOT passed over, and the pool stays up, when any one condition is missing', () => {
  const cases = {
    'nothing succeeded after it': [[OLD, row('x', 'Succeeded', '2026-12-23T15:00:00Z')]],
    'the later run succeeded on another pool': [[OLD, row('x', 'Succeeded', NEWER, 'q')]],
    'a run is Running on the pool': [[OLD, row('x', 'Succeeded', NEWER), row('y', 'Running', '2026-12-23T20:00:00Z')]],
    'a second Queued run is newer than every finished one': [[OLD, row('x', 'Succeeded', NEWER), row('z', 'Queued', '2026-12-24T02:00:00Z')]],
    'its create time is unreadable': [[row('cjat9', 'Queued', undefined), row('x', 'Succeeded', NEWER)]],
    'the finished runs are unreadable': [[OLD, row('x', 'Succeeded', NEWER)], { failSucceeded: true }],
    'the pool queue is not empty': [[OLD, row('x', 'Succeeded', NEWER)], { queue: 1 }],
  };
  for (const [name, args] of Object.entries(cases)) {
    const { az, calls } = listedAz(...args);
    release('a', 'p', az, { settleSeconds: 0 });
    assert.ok(!updated(calls), name);
  }
});

test('CLI: release passes the wall clock and annotates a left-up pool', () => {
  // Breaking input: `now` not passed (budget back to sleeps only) or the warn branch removed.
  const src = readFileSync(join(ROOT, 'scripts', 'ci', 'acr-build-pool.mjs'), 'utf8');
  assert.match(src, /^ {6}now: Date\.now,$/m);
  assert.match(src, /r\.warn \? `::warning::\$\{r\.msg\}`/);
});

// ---- the other workflows that scale a pool (#5946) --------------------------
const wf = (name) => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8').replace(/\r\n/g, '\n');
for (const [name, call] of [
  ['full-app-deploy-commercial.yml', 'acquire --acr "$ACR_NAME" --pool loombuild --count 1'],
  ['gov-build-images.yml', 'acquire --acr "$ACR" --pool "$POOL" --count 1'],
  ['gov-console-roll.yml', 'acquire --acr "$ACR" --pool "$POOL" --count 1'],
]) {
  test(`${name}: scales up through acquire, with no inline pool update`, () => {
    // Breaking input: the inline `az acr agentpool update` scale-up or scale-down restored.
    const t = wf(name);
    assert.ok(t.includes(`node scripts/ci/acr-build-pool.mjs ${call}`), 'acquire call missing');
    assert.doesNotMatch(t, /^\s*[^#\n]*az acr agentpool update/m);
  });
}
test('full-app: pool_release is an always() job that releases loombuild and is reported by notify', () => {
  // Breaking input: the job removed, gated on build success, `|| true` added, or dropped from notify.
  const t = wf('full-app-deploy-commercial.yml');
  const job = t.slice(t.indexOf('\n  pool_release:\n'), t.indexOf('\n  verify-images:\n'));
  assert.match(job, /^ {4}if: \$\{\{ always\(\) && !inputs\.skip_build && needs\.resolve\.result == 'success' \}\}$/m);
  assert.match(job, /^ {8}run: node scripts\/ci\/acr-build-pool\.mjs release --acr "\$ACR" --pool loombuild --settle-seconds 1800$/m);
  assert.match(job, /^ {4}timeout-minutes: 50$/m);
  assert.doesNotMatch(job, /continue-on-error|\|\| true/);
  const notify = t.slice(t.indexOf('\n  notify:\n'));
  assert.match(notify, /^ {4}needs: \[[^\]]*pool_release[^\]]*\]$/m);
  assert.match(notify, /\|\| needs\.pool_release\.result == 'failure'/);
});
