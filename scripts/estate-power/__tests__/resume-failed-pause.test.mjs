// #5348: pause is allowed from RESUME_FAILED (CLI side).
import test from 'node:test';
import assert from 'node:assert/strict';
import { runPower, verifyResumed, EXIT } from '../estate-power.mjs';
import {
  ENV, ESTATE_ID, AAS_ID, ADX_ID, fakeSpawn, fakeFetch, ok, accepted, capture, fakeClock,
  previewBody, pausedBody, resumeBody,
} from './_fakes.mjs';

const base = (over = {}) => ({ boundary: 'Commercial', action: 'state', dryRun: false, confirm: null, timeoutMin: 5, ...over });
const run = (args, fetchFn, extra = {}) => {
  const c = capture();
  return runPower(args, { env: ENV, spawn: fakeSpawn(), fetchFn, ...c.deps, ...fakeClock(), ...extra }).then((code) => ({ code, c }));
};
const actions = (f) => f.calls.map((x) => x.body.action);
const failedBody = () => ({
  ...resumeBody('RESUME_FAILED', [{ resourceId: ADX_ID, confirmation: 'unknown', reason: 'ADX answered no query' }]),
  confirmToken: 'tok-failed',
  preview: previewBody().preview,
});

test('pause from RESUME_FAILED: state -> preview -> pause -> poll -> exit 0 (breaks if "pause needs RUNNING" returns)', async () => {
  let phase = 'failed';
  let polls = 0;
  const fetchFn = fakeFetch((b) => {
    if (b.action === 'preview') return ok(previewBody());
    if (b.action === 'pause') { phase = 'pausing'; return accepted({ state: 'PAUSING', estateId: ESTATE_ID, snapshotId: 's2' }); }
    if (phase === 'failed') return ok(failedBody());
    polls += 1;
    return ok(polls <= 1 ? pausedBody('PAUSING', false) : pausedBody('PAUSED', true));
  });
  const { code, c } = await run(base({ action: 'pause', confirm: ESTATE_ID }), fetchFn);
  assert.equal(code, EXIT.OK, c.err.join('\n'));
  assert.deepEqual(actions(fetchFn), ['state', 'preview', 'pause', 'state', 'state']);
  assert.equal(fetchFn.calls[2].body.confirmToken, 'tok-from-preview');
});

test('pause from a state that is neither RUNNING nor RESUME_FAILED is still refused, with the new wording', async () => {
  const fetchFn = fakeFetch(() => ok({ state: 'BOGUS', estateId: ESTATE_ID }));
  const { code, c } = await run(base({ action: 'pause', confirm: ESTATE_ID }), fetchFn);
  assert.equal(code, EXIT.FAILED);
  assert.deepEqual(actions(fetchFn), ['state']);
  assert.match(c.err.join('\n'), /pause needs RUNNING, RESUME_FAILED or PAUSE_FAILED[.] Nothing was sent[.]/);
});

test('dry-run pause that started at RESUME_FAILED hands the hourly guard the CURRENT state, so the guard passes', async () => {
  const fetchFn = fakeFetch((b) => (b.action === 'preview' ? ok(previewBody()) : ok(failedBody())));
  let seen;
  const hourlyCompute = async ({ action, dryRun }, { guard }) => { seen = { action, dryRun, g: await guard() }; return { ok: true }; };
  const { code } = await run(base({ action: 'pause', dryRun: true }), fetchFn, { hourlyCompute });
  assert.equal(code, EXIT.OK);
  assert.equal(seen.dryRun, true);
  // Breaks if the dry-run guard still wants RUNNING: the console reads RESUME_FAILED, so it would refuse.
  assert.equal(seen.g.ok, true);
  assert.ok(!actions(fetchFn).includes('pause'));
});

test('verifyResumed treats confirmed-absent as success and unknown as failure', () => {
  const good = { ...resumeBody('RUNNING'), state: 'RUNNING' };
  assert.equal(verifyResumed(good).ok, true);
  const bad = resumeBody('RESUME_FAILED', [
    { resourceId: AAS_ID, confirmation: 'confirmed-absent', reason: 'ARM reports it does not exist; dropped' },
    { resourceId: ADX_ID, confirmation: 'unknown', reason: 'x' },
  ]);
  const v = verifyResumed(bad);
  // Only the unknown one is listed: breaks if confirmed-absent is dropped from RESUME_SUCCESS.
  assert.equal(v.failures.length, 1);
});
