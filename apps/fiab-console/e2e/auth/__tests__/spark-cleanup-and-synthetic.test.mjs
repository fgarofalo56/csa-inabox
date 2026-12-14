#!/usr/bin/env node
/**
 * #5691: the unattended runner's Spark clean-up call, and the synthetic monitor's
 * estate-pause recognition. Every assertion names the input that breaks it
 * (assertion-design.md).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupSparkWork } from '../spark-cleanup.mjs';
import { estatePausedFromState, estatePausedFromFailure } from '../../_lib/estate-paused.ts';

const STATE = { cookies: [{ name: 'loom_session', value: 'v1' }] };

test('cleanup POSTs the run tag to the console route with the minted cookie (input: wrong path or missing tag)', async () => {
  let seen;
  const r = await cleanupSparkWork('https://console.example/', STATE, 'abcd1234ef', async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  });
  assert.equal(r.ok, true);
  assert.equal(seen.url, 'https://console.example/api/admin/spark/uat-cleanup'); // trailing slash must not double
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers.cookie, 'loom_session=v1');
  assert.deepEqual(JSON.parse(seen.init.body), { runTag: 'abcd1234ef' });
});

test('a 502 (partial clean-up) and a thrown fetch both come back ok:false, never as clean', async () => {
  const partial = await cleanupSparkWork('https://c', STATE, 'abcd1234ef', async () => ({ ok: false, status: 502, text: async () => 'NOT complete' }));
  assert.equal(partial.ok, false);
  assert.match(partial.detail, /http=502 NOT complete/);
  const thrown = await cleanupSparkWork('https://c', STATE, 'abcd1234ef', async () => { throw new Error('ECONNRESET'); });
  assert.equal(thrown.ok, false);
  assert.match(thrown.detail, /ECONNRESET/);
});

test('estatePausedFromState is true only for PAUSING/PAUSED (RUNNING, RESUMING, missing and junk are false)', () => {
  assert.equal(estatePausedFromState({ state: 'PAUSED' }), true);
  assert.equal(estatePausedFromState({ state: 'PAUSING' }), true);
  for (const s of ['RUNNING', 'RESUMING', 'RESUME_FAILED', 'UNKNOWN']) assert.equal(estatePausedFromState({ state: s }), false, s);
  assert.equal(estatePausedFromState(null), false);
  assert.equal(estatePausedFromState({}), false);
});

test('estatePausedFromFailure needs the code or the flag: a message that merely says "paused" does not excuse a failure', () => {
  assert.equal(estatePausedFromFailure({ code: 'ESTATE_PAUSED' }), true);
  assert.equal(estatePausedFromFailure({ estatePaused: true }), true);
  assert.equal(estatePausedFromFailure({ error: 'the pool is paused' }), false);
  assert.equal(estatePausedFromFailure({ code: 'not_configured' }), false);
  assert.equal(estatePausedFromFailure(null), false);
});
