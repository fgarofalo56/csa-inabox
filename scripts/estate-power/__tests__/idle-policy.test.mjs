import test from 'node:test';
import assert from 'node:assert/strict';
import { decideIdlePause } from '../idle-policy.mjs';

const NOW = Date.parse('2026-10-13T12:00:00Z');
// idleHours=4 -> window 14400s. Last activity exactly 4h before NOW = exactly met.
const iso = (offsetSec) => new Date(NOW - offsetSec * 1000).toISOString();
// Real shape: estate-power-contract.ts EstatePowerStatus under `power`, estate state at top level.
const state = ({ st = 'RUNNING', last = iso(14400), idle = 14400, enabled = true, hours = 4, source = 'stored', unreadable = false, activity, autoPause } = {}) => ({
  state: st,
  power: {
    activity: activity === undefined ? { lastActivityAt: last, idleForSeconds: idle, unreadable } : activity,
    autoPause: autoPause === undefined ? { enabled, idleHours: hours, source, updatedAt: null, updatedBy: null } : autoPause,
    lastPausedAt: null,
    lastResumedAt: null,
  },
});
const quiet = { ok: true, runs: [] };
const go = (o) => decideIdlePause({ now: NOW, declared: { declared: false }, activity: quiet, deploys: quiet, state: state(), ...o });

test('POSITIVE CONTROL / boundary: idle for exactly idleHours (14400s) pauses', () => {
  const d = go({});
  assert.equal(d.decision, 'pause');
  assert.equal(d.code, 'idle');
});

test('boundary: idle 1 second SHORT of idleHours (14399s) skips -- breaks a >= turned into a >, or a window off by one', () => {
  const d = go({ state: state({ last: iso(14399), idle: 14399 }) });
  assert.equal(d.decision, 'skip');
  assert.equal(d.code, 'not-idle-long-enough');
});

test('both clocks must agree: our clock says 14400s but the console idleForSeconds says 14399 -> skip', () => {
  assert.equal(go({ state: state({ last: iso(14400), idle: 14399 }) }).code, 'not-idle-long-enough');
  assert.equal(go({ state: state({ last: iso(14399), idle: 14400 }) }).code, 'not-idle-long-enough');
});

const SKIPS = [
  ['autoPause disabled', { state: state({ enabled: false }) }, 'autopause-disabled'],
  ['autoPause enabled is the string "true", not boolean true', { state: state({ autoPause: { enabled: 'true', idleHours: 4, source: 'stored' } }) }, 'autopause-disabled'],
  ['autoPause object missing', { state: state({ autoPause: null }) }, 'autopause-disabled'],
  ['autoPause.source unreadable (values are defaults, must not be acted on)', { state: state({ source: 'unreadable' }) }, 'autopause-unreadable'],
  ['estate PAUSED', { state: state({ st: 'PAUSED' }) }, 'not-running'],
  ['estate state missing', { state: state({ st: null }) }, 'not-running'],
  ['PAUSING (in flight)', { state: state({ st: 'PAUSING' }) }, 'in-flight'],
  ['RESUMING (in flight)', { state: state({ st: 'RESUMING' }) }, 'in-flight'],
  ['lastActivityAt null (no activity recorded is NOT idle forever)', { state: state({ last: null, idle: null }) }, 'activity-unknown'],
  ['lastActivityAt unparseable', { state: state({ last: 'yesterday-ish' }) }, 'activity-unknown'],
  ['activity.unreadable true even with a stale timestamp', { state: state({ unreadable: true }) }, 'activity-unknown'],
  ['power.activity missing', { state: state({ activity: null }) }, 'activity-unknown'],
  ['idleForSeconds null while lastActivityAt is set', { state: state({ idle: null }) }, 'activity-unknown'],
  ['lastActivityAt in the future (clock skew)', { state: state({ last: iso(-3600), idle: 20000 }) }, 'not-idle-long-enough'],
  ['idleHours 0', { state: state({ hours: 0 }) }, 'idle-hours-invalid'],
  ['idleHours missing', { state: state({ autoPause: { enabled: true, source: 'stored' } }) }, 'idle-hours-invalid'],
  ['declared paused', { declared: { declared: true } }, 'declared-paused'],
  ['activity read FAILED', { activity: { ok: false, reason: 'az rest failed (exit 1)' } }, 'activity-read-failed'],
  ['activity result missing', { activity: undefined }, 'activity-read-failed'],
  ['no state at all', { state: null }, 'state-missing'],
  ['now is NaN', { now: NaN }, 'now-invalid'],
];
for (const [name, over, code] of SKIPS) {
  test(`skip: ${name} -> ${code}`, () => {
    const d = go(over);
    assert.equal(d.decision, 'skip', `${name} must not pause`);
    assert.equal(d.code, code);
  });
}

test('a failed activity read names WHY in the reason (not just "skip")', () => {
  const d = go({ activity: { ok: false, reason: 'az rest failed (exit 1): AuthorizationFailed' } });
  assert.match(d.reason, /AuthorizationFailed/);
});

test('pipeline run: started 1s INSIDE the window skips; started 1s BEFORE the window does not', () => {
  const inside = go({ activity: { ok: true, runs: [{ startedAt: iso(14399), status: 'Succeeded' }] } });
  assert.equal(inside.code, 'recent-pipeline-run');
  const outside = go({ activity: { ok: true, runs: [{ startedAt: iso(14401), status: 'Succeeded' }] } });
  assert.equal(outside.decision, 'pause');
});

test('pipeline run started EXACTLY at the window edge (14400s ago) counts as in-window and skips -- breaks >= turned into >', () => {
  const d = go({ activity: { ok: true, runs: [{ startedAt: iso(14400), status: 'Succeeded' }] } });
  assert.equal(d.code, 'recent-pipeline-run');
});

test('pipeline run: still InProgress/Queued skips even if it started long ago', () => {
  for (const status of ['InProgress', 'Queued']) {
    const d = go({ activity: { ok: true, runs: [{ startedAt: iso(999999), status }] } });
    assert.equal(d.code, 'recent-pipeline-run', status);
  }
});

test('pipeline run with an unparseable startedAt is treated as activity, not ignored', () => {
  assert.equal(go({ activity: { ok: true, runs: [{ startedAt: null, status: 'Succeeded' }] } }).code, 'recent-pipeline-run');
});

test('Date objects as now are accepted (same answer as epoch ms)', () => {
  assert.equal(go({ now: new Date(NOW) }).decision, 'pause');
});

// ── lastResumedAt: a resume does not refresh lastActivityAt ────────────────
const withResume = (resumedAt, over = {}) => {
  const s = state(over);
  s.power.lastResumedAt = resumedAt;
  return s;
};

test('RESUME REPAUSE BUG: lastResumedAt 1 minute ago, lastActivityAt 10h ago, idleHours 2 -> SKIP (red against the pre-fix policy)', () => {
  const d = go({ state: withResume(iso(60), { last: iso(36000), idle: 36000, hours: 2 }) });
  assert.equal(d.decision, 'skip');
  assert.equal(d.code, 'not-idle-long-enough');
});

test('lastResumedAt exactly idleHours (2h = 7200s) ago pauses; 1s short skips (literal timestamps)', () => {
  const at = (sec) => withResume(iso(sec), { last: iso(36000), idle: 36000, hours: 2 });
  assert.equal(go({ state: at(7200) }).decision, 'pause');
  assert.equal(go({ state: at(7199) }).decision, 'skip');
});

test('lastResumedAt present but unparseable, empty, or in the future skips as resume-unknown', () => {
  for (const bad of ['not-a-date', '', iso(-60)]) {
    const d = go({ state: withResume(bad, { last: iso(36000), idle: 36000, hours: 2 }) });
    assert.equal(d.code, 'resume-unknown', JSON.stringify(bad));
  }
});

test('POSITIVE CONTROL: old activity AND old resume (both 10h) still pauses; null/absent lastResumedAt is ignored', () => {
  assert.equal(go({ state: withResume(iso(36000), { last: iso(36000), idle: 36000, hours: 2 }) }).decision, 'pause');
  assert.equal(go({ state: withResume(null, { last: iso(36000), idle: 36000, hours: 2 }) }).decision, 'pause');
  const s = state({ last: iso(36000), idle: 36000, hours: 2 });
  delete s.power.lastResumedAt;
  assert.equal(go({ state: s }).decision, 'pause');
});

test('an OLDER lastResumedAt than lastActivityAt does not shorten the idle clock (max, not replace)', () => {
  const d = go({ state: withResume(iso(36000), { last: iso(60), idle: 60, hours: 2 }) });
  assert.equal(d.decision, 'skip');
});

// ---- #5348: RESUME_FAILED is eligible, with the failed resume as an extra clock ----
const failed = (resumeStartedAt, over = {}) => ({ ...state({ st: 'RESUME_FAILED', ...over }), resumeStartedAt });

test('#5348 RESUME_FAILED, idle long enough AND the failed resume began long ago -> pause (positive control)', () => {
  const d = go({ state: failed(iso(14400)) });
  assert.equal(d.decision, 'pause');
  assert.equal(d.code, 'idle');
});

test('#5348 RESUME_FAILED but the failed resume began 60s ago -> skip not-idle-long-enough (breaks if resumeStartedAt is ignored)', () => {
  const d = go({ state: failed(iso(60)) });
  assert.equal(d.decision, 'skip');
  assert.equal(d.code, 'not-idle-long-enough');
});

test('#5348 RESUME_FAILED boundary: resume began exactly idleHours ago pauses, one second later skips', () => {
  assert.equal(go({ state: failed(iso(14400)) }).decision, 'pause');
  assert.equal(go({ state: failed(iso(14399)) }).code, 'not-idle-long-enough');
});

for (const [label, v] of [['missing', undefined], ['null', null], ['empty', ''], ['unparseable', 'last-tuesday'], ['in the future', new Date(NOW + 60000).toISOString()]]) {
  test(`#5348 RESUME_FAILED with resumeStartedAt ${label} -> skip resume-unknown (unknown is never idle)`, () => {
    const d = go({ state: failed(v) });
    assert.equal(d.decision, 'skip');
    assert.equal(d.code, 'resume-unknown');
  });
}

test('#5348 RESUME_FAILED still honours every other rule (autopause off, recent pipeline run)', () => {
  assert.equal(go({ state: failed(iso(14400), { enabled: false }) }).code, 'autopause-disabled');
  const recent = { ok: true, runs: [{ startedAt: iso(60), status: 'Succeeded' }] };
  assert.equal(go({ state: failed(iso(14400)), activity: recent }).code, 'recent-pipeline-run');
});

test('#5348 a RUNNING estate does not need resumeStartedAt (the new clock is RESUME_FAILED-only)', () => {
  assert.equal(go({ state: state() }).decision, 'pause');
});

// ---- #5779: a deploy, roll or image build in flight blocks the pause ----
// The incident: Commercial idle past the window, deploy-fiab-commercial run 49703152891 in
// Provision, and the policy said PAUSE. Every other input below is the idle positive control.
const INCIDENT = { ok: true, runs: [{ id: 49703152891, workflow: 'deploy-fiab-commercial.yml', status: 'in_progress' }] };

test('#5779 an in-progress deploy run on an otherwise idle estate -> skip deploy-in-flight naming the run (breaks if the deploy check is removed: the same input pauses)', () => {
  const d = go({ deploys: INCIDENT });
  assert.equal(d.decision, 'skip');
  assert.equal(d.code, 'deploy-in-flight');
  assert.match(d.reason, /deploy-fiab-commercial\.yml run 49703152891 \(in_progress\)/);
  assert.equal(go({ deploys: { ok: true, runs: [] } }).decision, 'pause', 'positive control: the same estate with no deploy running pauses');
});

test('#5779 a QUEUED roll also blocks (breaks if only in_progress runs were counted)', () => {
  const d = go({ deploys: { ok: true, runs: [{ id: 7, workflow: 'gov-console-roll.yml', status: 'queued' }] } });
  assert.equal(d.code, 'deploy-in-flight');
});

for (const [label, deploys] of [
  ['ok:false (the GitHub read failed)', { ok: false, reason: 'listing in_progress workflow runs returned HTTP 403: Resource not accessible by integration' }],
  ['missing (no read was made)', undefined],
  ['ok:true without a runs array', { ok: true }],
]) {
  test(`#5779 deploy read ${label} -> skip deploy-read-failed, never "no deploy running" (breaks if a failed read is treated as runs: [])`, () => {
    const d = go({ deploys });
    assert.equal(d.decision, 'skip');
    assert.equal(d.code, 'deploy-read-failed');
  });
}

test('#5779 a failed deploy read names WHY in the reason', () => {
  assert.match(go({ deploys: { ok: false, reason: 'HTTP 403: Resource not accessible by integration' } }).reason, /Resource not accessible by integration/);
});
