/**
 * Self-test for scripts/ci/reap-acr-agent-pools.mjs `decideReap`.
 *
 * The baseline fixture is the measured 2026-10-19 leak: an S3 pool at count=1,
 * Succeeded, nothing queued or running, last modified and last used long ago.
 * That MUST reap. Every other case changes exactly ONE field from it, so each
 * `keep`/`unknown` assertion names the single value that would turn it into a
 * reap if the corresponding guard were deleted.
 *
 * Run: node --test scripts/ci/__tests__/reap-acr-agent-pools.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decideReap, parseQueueCount, stuckPool, STUCK_MINUTES } from '../reap-acr-agent-pools.mjs';

// Breaks if a null / empty / missing queue read becomes 0 ("queue empty"), which would let prune delete a pool whose
// queue was never established. Number(null) and Number('') are both 0: exactly the inputs the old line accepted.
test('parseQueueCount: only a real number counts; null, empty, missing and failed reads are NaN', () => {
  for (const v of [null, '', undefined, { count: null }, {}, true]) {
    assert.ok(Number.isNaN(parseQueueCount({ ok: true, value: v })), `value ${JSON.stringify(v)} must be NaN`);
  }
  assert.ok(Number.isNaN(parseQueueCount({ ok: false, err: 'InternalServerError' })));
  // Positive pair: genuine zero and non-zero counts survive, in both shapes az can emit.
  assert.equal(parseQueueCount({ ok: true, value: 0 }), 0);
  assert.equal(parseQueueCount({ ok: true, value: { count: 0 } }), 0);
  assert.equal(parseQueueCount({ ok: true, value: { count: 3 } }), 3);
  assert.equal(parseQueueCount({ ok: true, value: '2' }), 2);
});

const NOW = Date.parse('2026-10-19T12:00:00Z');
const IDLE = 30;
const minsAgo = (m) => NOW - m * 60_000;

const LEAKED = Object.freeze({
  count: 1,
  provisioningState: 'Succeeded',
  queueCount: 0,
  activeRuns: 0,
  lastModifiedMs: minsAgo(60 * 24 * 3),
  runsReadable: true,
  lastRunFinishMs: minsAgo(60 * 24 * 2),
});
const decide = (patch) => decideReap({ ...LEAKED, ...patch }, NOW, IDLE).action;

test('the measured leak (count=1, idle for days) is reaped', () => {
  // Breaks if any guard below wrongly fires on the idle pool, e.g. a recency
  // check that compares in the wrong direction.
  assert.equal(decide({}), 'reap');
});

test('a pool already at 0 is a noop, not a reap', () => {
  // Breaks if the count==0 early-return is deleted (would re-issue an update).
  assert.equal(decide({ count: 0 }), 'noop');
});

test('busy pools are kept', () => {
  // Each breaks if its guard is deleted: LEAKED with that one field set reaps.
  assert.equal(decide({ queueCount: 1 }), 'keep');
  assert.equal(decide({ activeRuns: 1 }), 'keep');
});

test('a pool scaled up moments ago is kept (build about to submit)', () => {
  // 29 min < 30: breaks if the lastModified window is deleted or uses >.
  assert.equal(decide({ lastModifiedMs: minsAgo(29) }), 'keep');
  // 31 min > 30 with everything else idle: pins the boundary from the other side.
  assert.equal(decide({ lastModifiedMs: minsAgo(31) }), 'reap');
});

test('a pool whose last run finished inside the window is kept', () => {
  assert.equal(decide({ lastRunFinishMs: minsAgo(10) }), 'keep');
  // No run on this pool at all in the listed window is NOT a reason to keep.
  assert.equal(decide({ lastRunFinishMs: null }), 'reap');
});

test('a non-Succeeded (wedged, #2706) pool is never mutated', () => {
  // Breaks if the provisioningState guard is deleted.
  assert.equal(decide({ provisioningState: 'Failed' }), 'keep');
});

test('any unreadable input yields unknown, never reap', () => {
  // Each value below is "the read failed"; without the guard, the first three
  // would compare null as 0 and reap a pool whose state was never established.
  assert.equal(decide({ queueCount: null }), 'unknown');
  assert.equal(decide({ activeRuns: null }), 'unknown');
  assert.equal(decide({ lastModifiedMs: null }), 'unknown');
  assert.equal(decide({ runsReadable: false }), 'unknown');
  assert.equal(decide({ count: null }), 'unknown');
});

// ---- #5946: a pool this reaper keeps forever must not stay green ------------
const stuck = (patch) => stuckPool({ ...LEAKED, ...patch }, NOW);

test('stuckPool: a Queued or Creating pool above 0 is flagged, and stale after STUCK_MINUTES', () => {
  // Breaking input: provisioningState 'Queued' at count 1 returning null (the silent hourly green).
  for (const provisioningState of ['Queued', 'Creating', 'Failed', null]) {
    assert.equal(stuck({ provisioningState })?.stale, true, String(provisioningState));
  }
  assert.equal(STUCK_MINUTES, 120);
});
test('stuckPool: recent change or recent run only warns; unreadable modification time only warns', () => {
  // Breaking input: modified 119 min ago failing the run, or the two time checks OR-ed.
  assert.equal(stuck({ provisioningState: 'Queued', lastModifiedMs: minsAgo(119) }).stale, false);
  assert.equal(stuck({ provisioningState: 'Queued', lastRunFinishMs: minsAgo(119) }).stale, false);
  assert.equal(stuck({ provisioningState: 'Queued', lastModifiedMs: null }).stale, false);
  assert.equal(stuck({ provisioningState: 'Queued', lastModifiedMs: minsAgo(121), lastRunFinishMs: null }).stale, true);
});
test('stuckPool: a queue count with no listed run is flagged; a listed run is not', () => {
  // Breaking inputs: queueCount 1 / activeRuns 0 returning null; a real running build flagged.
  assert.equal(stuck({ queueCount: 1 })?.stale, true);
  assert.equal(stuck({ queueCount: 1, activeRuns: 1 }), null);
  assert.equal(stuck({}), null, 'the plain idle leak is reaped, not flagged');
  assert.equal(stuck({ count: 0, provisioningState: 'Failed' }), null, 'a pool at 0 bills nothing');
});
test('reaper main: a stale stuck pool is an ::error:: and counts as a failure', () => {
  // Breaking input: `failed += 1` or the stuckPool call removed from the keep branch.
  const src = readFileSync(new URL('../reap-acr-agent-pools.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /const s = d\.action === 'keep' \? stuckPool\(p, Date\.now\(\)\) : null;/);
  assert.match(src, /if \(s\.stale\) \{\n\s+outcome = 'STUCK';\n\s+failed \+= 1;\n\s+console\.log\(`::error::/);
});
