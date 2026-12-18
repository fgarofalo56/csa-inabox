// estate-pause-state: the deploy lanes' stand-down verdict (PRP-02 step 6, #5111).
// Every assertion below names the value that would break it (assertion-design.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UNKNOWN, STATES, interpretState, decideStandDown, readEstateState, renderVerdict, main,
} from '../estate-pause-state.mjs';
import {
  SENTINEL, ENV, fakeSpawn, fakeFetch, ok, bad, runningBody, pausedBody, resumeBody,
} from '../../estate-power/__tests__/_fakes.mjs';

const instantSleep = async () => {};
const read = (over = {}) => readEstateState({
  boundary: 'Commercial', env: ENV, spawn: fakeSpawn(), sleep: instantSleep, ...over,
});

// ── interpretState: only the five real states are believed ──────────────────
test('each console state maps to itself', () => {
  for (const s of ['RUNNING', 'PAUSING', 'PAUSED', 'RESUMING', 'RESUME_FAILED']) {
    assert.equal(interpretState({ state: s }).state, s, `state ${s} must survive interpretation`);
  }
});

test('an unrecognised / missing / non-string state is UNKNOWN, never RUNNING', () => {
  // Breaks if a renamed field (state -> status) or an empty body defaulted to RUNNING.
  for (const body of [{}, null, { state: 'paused' }, { state: 7 }, { status: 'PAUSED' }, { state: '' }]) {
    assert.equal(interpretState(body).state, UNKNOWN, `body ${JSON.stringify(body)} must be UNKNOWN`);
  }
});

test('pausedAt comes from the body, else power.lastPausedAt; pausedBy is never invented', () => {
  assert.equal(interpretState({ state: 'PAUSED', pausedAt: '2026-10-24T02:38:00Z' }).pausedAt, '2026-10-24T02:38:00Z');
  assert.equal(interpretState({ state: 'PAUSING', power: { lastPausedAt: '2026-10-24T02:00:00Z' } }).pausedAt, '2026-10-24T02:00:00Z');
  // The real console body has no pausedBy today: it must come back null, not 'unknown' or an app id.
  assert.equal(interpretState(pausedBody('PAUSED')).pausedBy, null);
  assert.equal(interpretState({ state: 'PAUSED', createdBy: 'sp:b9c3cc65' }).pausedBy, 'sp:b9c3cc65');
});

// ── decideStandDown ─────────────────────────────────────────────────────────
test('PAUSED and PAUSING stand down on every unattended event', () => {
  for (const state of ['PAUSED', 'PAUSING']) {
    for (const event of ['schedule', 'push', 'workflow_run', 'workflow_dispatch', '']) {
      assert.equal(decideStandDown({ state, event, override: false }).standdown, true, `${state}/${event} must stand down`);
    }
  }
});

test('RUNNING, RESUMING and RESUME_FAILED never stand down, on any event incl. schedule', () => {
  // Breaks if the fail-closed rule leaked from UNKNOWN to the readable states.
  for (const state of ['RUNNING', 'RESUMING', 'RESUME_FAILED']) {
    for (const event of ['schedule', 'workflow_dispatch', 'push']) {
      assert.equal(decideStandDown({ state, event, override: false }).standdown, false, `${state}/${event} must proceed`);
    }
  }
});

test('UNKNOWN on a SCHEDULE stands down (fail-closed) and says failClosed; override cannot bypass it', () => {
  // Breaks if UNKNOWN+schedule returns standdown:false (the 2026-10-24 run 40113111843 shape).
  const d = decideStandDown({ state: UNKNOWN, event: 'schedule', override: false });
  assert.deepEqual(d, { standdown: true, overridden: false, overrideIgnored: false, failClosed: true });
  const o = decideStandDown({ state: UNKNOWN, event: 'schedule', override: true });
  assert.equal(o.standdown, true, 'nobody is there to override a scheduled run');
  assert.equal(o.overrideIgnored, true);
});

test('UNKNOWN on workflow_dispatch and on every other event PROCEEDS (fail-open, failClosed=false)', () => {
  // Breaks if fail-closed widened past `schedule` (the decision named only schedule vs manual).
  for (const event of ['workflow_dispatch', 'push', 'workflow_run', 'workflow_call', '', undefined]) {
    const d = decideStandDown({ state: UNKNOWN, event, override: false });
    assert.equal(d.standdown, false, `UNKNOWN/${String(event)} must proceed`);
    assert.equal(d.failClosed, false);
  }
});

test('override on workflow_dispatch proceeds and says it overrode', () => {
  const d = decideStandDown({ state: 'PAUSED', event: 'workflow_dispatch', override: true });
  assert.deepEqual(d, { standdown: false, overridden: true, overrideIgnored: false, failClosed: false });
  assert.equal(decideStandDown({ state: 'PAUSED', event: 'workflow_dispatch', override: 'true' }).standdown, false, 'the string "true" is what Actions passes');
});

test('a schedule / push / workflow_run event CANNOT override', () => {
  for (const event of ['schedule', 'push', 'workflow_run', 'workflow_call', 'repository_dispatch']) {
    const d = decideStandDown({ state: 'PAUSED', event, override: true });
    assert.equal(d.standdown, true, `${event} with override=true must still stand down`);
    assert.equal(d.overrideIgnored, true, `${event} override must be reported as ignored`);
  }
});

test('override is false-by-default: undefined / "false" / "" do not override a dispatch', () => {
  for (const override of [undefined, false, 'false', '', 'no']) {
    assert.equal(decideStandDown({ state: 'PAUSED', event: 'workflow_dispatch', override }).standdown, true, `override=${String(override)}`);
  }
});

// ── readEstateState against fakes of the console ────────────────────────────
test('reads PAUSED through the console SP route with the az token', async () => {
  const fetchFn = fakeFetch(() => ok(pausedBody('PAUSED')));
  const r = await read({ fetchFn });
  assert.equal(r.state, 'PAUSED');
  assert.equal(fetchFn.calls.length, 1, 'exactly one state call');
  assert.deepEqual(fetchFn.calls[0].body, { action: 'state' }, 'it must ask for state, never pause/resume');
  assert.equal(fetchFn.calls[0].auth, `Bearer ${SENTINEL}`);
  assert.equal(fetchFn.calls[0].url, 'https://console.example.test/api/estate/power');
});

test('reads RUNNING and RESUME_FAILED bodies', async () => {
  assert.equal((await read({ fetchFn: fakeFetch(() => ok(runningBody())) })).state, 'RUNNING');
  assert.equal((await read({ fetchFn: fakeFetch(() => ok(resumeBody('RESUME_FAILED'))) })).state, 'RESUME_FAILED');
});

test('UNKNOWN: console 403 / 500 / network error / non-JSON all resolve to UNKNOWN with a reason', async () => {
  const cases = {
    forbidden: fakeFetch(() => bad(403, 'role missing')),
    server: fakeFetch(() => bad(500, 'boom')),
    garbage: fakeFetch(() => ({ status: 200, raw: '<html>front door</html>' })),
    network: async () => { throw new Error('ECONNRESET'); },
  };
  for (const [name, fetchFn] of Object.entries(cases)) {
    const r = await read({ fetchFn });
    assert.equal(r.state, UNKNOWN, `${name} must be UNKNOWN`);
    assert.ok(r.reason && r.reason.length > 10, `${name} must carry a reason`);
  }
});

test('UNKNOWN: missing URL, missing audience, wrong az cloud, token failure, unknown boundary', async () => {
  const never = fakeFetch(() => { throw new Error('must not be called'); });
  assert.equal((await read({ env: { CSA_LOOM_CONSOLE_AUDIENCE: 'api://x' }, fetchFn: never })).state, UNKNOWN);
  assert.equal((await read({ env: { CSA_LOOM_CONSOLE_URL: 'https://c.test' }, fetchFn: never })).state, UNKNOWN);
  assert.equal((await read({ env: { ...ENV, CSA_LOOM_CONSOLE_URL: 'http://c.test' }, fetchFn: never })).state, UNKNOWN, 'http (not https) must be refused');
  const gov = await read({ spawn: fakeSpawn({ cloud: 'AzureUSGovernment' }), fetchFn: never });
  assert.equal(gov.state, UNKNOWN, 'Commercial boundary on a Gov az session must not read');
  assert.equal((await read({ spawn: fakeSpawn({ tokenFails: true }), fetchFn: never })).state, UNKNOWN);
  assert.equal((await read({ boundary: 'Mars', fetchFn: never })).state, UNKNOWN);
  assert.equal(never.calls.length, 0, 'no console call may be made when preconditions fail');
});

test('boundary to az cloud: GCC-High and IL5 need Gov, Commercial and GCC need AzureCloud', async () => {
  const f = () => fakeFetch(() => ok(pausedBody('PAUSED')));
  assert.equal((await read({ boundary: 'GCC-High', spawn: fakeSpawn({ cloud: 'AzureUSGovernment' }), fetchFn: f() })).state, 'PAUSED');
  assert.equal((await read({ boundary: 'IL5', spawn: fakeSpawn({ cloud: 'AzureUSGovernment' }), fetchFn: f() })).state, 'PAUSED');
  assert.equal((await read({ boundary: 'GCC', spawn: fakeSpawn({ cloud: 'AzureCloud' }), fetchFn: f() })).state, 'PAUSED');
  assert.equal((await read({ boundary: 'GCC-High', spawn: fakeSpawn({ cloud: 'AzureCloud' }), fetchFn: f() })).state, UNKNOWN);
});

test('the token never appears in the returned verdict', async () => {
  const r = await read({ fetchFn: fakeFetch(() => bad(500, `leak ${SENTINEL}`)) });
  assert.ok(!JSON.stringify(r).includes(SENTINEL), 'bearer token must be scrubbed from the reason');
});

// ── main(): outputs, summary, annotations ───────────────────────────────────
function harness(fetchFn, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eps-'));
  const outputFile = path.join(dir, 'out');
  const summaryFile = path.join(dir, 'sum');
  fs.writeFileSync(outputFile, '');
  fs.writeFileSync(summaryFile, '');
  const lines = [];
  const env = { ...ENV, GITHUB_EVENT_NAME: 'schedule', OVERRIDE_ESTATE_PAUSE: 'false', ...over };
  const run = () => main(['--boundary', 'Commercial'], {
    env, spawn: fakeSpawn(), fetchFn, sleep: instantSleep, outputFile, summaryFile, log: (s) => lines.push(s),
  });
  const outputs = () => Object.fromEntries(fs.readFileSync(outputFile, 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { run, outputs, lines, summary: () => fs.readFileSync(summaryFile, 'utf8') };
}

test('scheduled run on a PAUSED estate: standdown=true, summary says "Stood down: estate paused"', async () => {
  const h = harness(fakeFetch(() => ok({ ...pausedBody('PAUSED'), pausedAt: '2026-10-24T02:38:00Z', pausedBy: 'frank@example.test' })));
  await h.run();
  const o = h.outputs();
  assert.equal(o.state, 'PAUSED');
  assert.equal(o.standdown, 'true');
  assert.equal(o.paused_by, 'frank@example.test');
  assert.equal(o.paused_at, '2026-10-24T02:38:00Z');
  assert.match(h.summary(), /Stood down: estate paused/);
  assert.match(h.summary(), /Nothing was deployed/);
  assert.match(h.lines.join('\n'), /^::notice::STOOD DOWN/m);
  assert.match(h.lines.join('\n'), /override_estate_pause=true/);
});

test('scheduled run with override=true on a PAUSED estate STILL stands down', async () => {
  const h = harness(fakeFetch(() => ok(pausedBody('PAUSED'))), { OVERRIDE_ESTATE_PAUSE: 'true', GITHUB_EVENT_NAME: 'schedule' });
  await h.run();
  assert.equal(h.outputs().standdown, 'true');
});

test('dispatch with override=true proceeds with a ::warning::', async () => {
  const h = harness(fakeFetch(() => ok(pausedBody('PAUSED'))), { OVERRIDE_ESTATE_PAUSE: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch' });
  await h.run();
  assert.equal(h.outputs().standdown, 'false');
  assert.match(h.lines.join('\n'), /^::warning::OVERRIDE/m);
});

test('SCHEDULED run, unreadable state: standdown=true, state=UNKNOWN, summary says it stood down fail-closed', async () => {
  const h = harness(fakeFetch(() => bad(503, 'console not configured')), { GITHUB_EVENT_NAME: 'schedule' });
  const res = await h.run();
  assert.equal(res.decision.failClosed, true);
  const o = h.outputs();
  assert.equal(o.state, 'UNKNOWN');
  assert.equal(o.standdown, 'true', 'a scheduled run that cannot read the state must stand down');
  assert.match(o.reason, /console state read failed/, 'the reason is still recorded');
  assert.match(h.lines.join('\n'), /^::notice::STOOD DOWN: estate state UNKNOWN on a scheduled run: standing down \(fail-closed\); the next scheduled run retries/m);
  assert.match(h.summary(), /Stood down: estate state could not be established on a scheduled run \(fail-closed\)/);
  assert.match(h.summary(), /Nothing was deployed/);
  assert.ok(!/WILL wake it|PROCEEDING/.test(h.lines.join('\n') + h.summary()), 'a stood-down run must not claim it proceeds');
});

test('unreadable state on a DISPATCH: standdown=false, state=UNKNOWN, loud ::warning::, reason recorded', async () => {
  const h = harness(fakeFetch(() => bad(503, 'console not configured')), { GITHUB_EVENT_NAME: 'workflow_dispatch' });
  const res = await h.run();
  assert.equal(res.decision.standdown, false, 'an unreadable read must not freeze a manual deploy (R1)');
  const o = h.outputs();
  assert.equal(o.state, 'UNKNOWN');
  assert.equal(o.standdown, 'false');
  assert.match(o.reason, /console state read failed/);
  assert.match(h.lines.join('\n'), /^::warning::estate-pause-state is UNKNOWN/m);
  assert.match(h.lines.join('\n'), /WILL wake it/);
});

test('RUNNING: proceeds with a notice, standdown=false', async () => {
  const h = harness(fakeFetch(() => ok(runningBody())));
  await h.run();
  assert.equal(h.outputs().standdown, 'false');
  assert.equal(h.outputs().state, 'RUNNING');
});

test('console-supplied text cannot inject a workflow command or a second output line', async () => {
  const evil = 'x\n::set-output name=standdown::false\nstanddown=false';
  const h = harness(fakeFetch(() => ok({ ...pausedBody('PAUSED'), pausedBy: evil })));
  await h.run();
  const raw = h.lines.join('\n');
  assert.equal(raw.split('\n').filter((l) => l.startsWith('::')).length, 1, 'exactly one workflow command line');
  const o = h.outputs();
  assert.equal(o.standdown, 'true', 'a forged standdown=false line in pausedBy must not win');
  assert.ok(!h.summary().includes('::set-output'));
});

test('main never throws, even with no boundary and no env', async () => {
  const lines = [];
  const res = await main([], { env: {}, log: (s) => lines.push(s), sleep: instantSleep });
  assert.equal(res.read.state, UNKNOWN);
  assert.equal(res.decision.standdown, false);
});

test('the state vocabulary is exactly the seven the workflows and docs name', () => {
  assert.deepEqual([...STATES].sort(), ['PAUSED', 'PAUSE_FAILED', 'PAUSING', 'RESUMING', 'RESUME_FAILED', 'RUNNING', 'UNKNOWN'].sort());
});

// renderVerdict is pure: the fields operators read.
test('stand-down text names who, when, and both ways to proceed', () => {
  const v = renderVerdict({
    boundary: 'Commercial', state: 'PAUSED', pausedAt: '2026-10-24T02:38:00Z', pausedBy: 'frank',
    decision: { standdown: true }, event: 'schedule',
  });
  for (const needle of ['frank', '2026-10-24T02:38:00Z', 'Estate power', 'override_estate_pause=true']) {
    assert.ok(v.text.includes(needle), `notice must contain ${needle}`);
  }
});

// ── #5325: reconcile the record against the MEASURED power state ────────────
// The inventory is the pause snapshot in the state body (`resources`), NOT a tag:
// on the live estate the gateway and cluster carry no loom-estate-id (#3922).
import { classifyMeasurement, classifyRow, reconcile, measureEstate, buildMeasureQuery } from '../estate-pause-state.mjs';

const RGH = 'rg-csa-loom-health-dev01-centralus';
const SUBP = '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups';
const AGW_ID = `${SUBP}/${RGH}/providers/Microsoft.Network/applicationGateways/agw-lhds-dev01`;
const AKS_ID = `${SUBP}/${RGH}/providers/Microsoft.ContainerService/managedClusters/aks-lhds-dev01`;
const ACA_ID = `${SUBP}/rg-loom/providers/Microsoft.App/containerApps/ca-worker`;
// Real PausedResourceSnapshot shape: ids/types/pre-pause state, NO tags field at all.
const snap = (id, type, name, rg, pre = 'Online') => ({ resourceId: id, resourceType: type, name, resourceGroup: rg, subscriptionId: 's', prePausePowerState: pre, powerStateSource: 'arm' });
const SNAP_AGW = snap(AGW_ID, 'microsoft.network/applicationgateways', 'agw-lhds-dev01', RGH);
const SNAP_AKS = snap(AKS_ID, 'microsoft.containerservice/managedclusters', 'aks-lhds-dev01', RGH);
const SNAP_ACA = snap(ACA_ID, 'microsoft.app/containerapps', 'ca-worker', 'rg-loom');
const INV = [SNAP_AGW, SNAP_AKS].map((r) => ({ id: r.resourceId, type: r.resourceType, name: r.name, resourceGroup: r.resourceGroup, pre: r.prePausePowerState }));
const pausedWith = (resources) => ({ ...pausedBody('PAUSED'), pausedAt: '2026-11-15T04:35:55Z', resources });

// Graph rows carry NO tag columns: untagged resources are found by id.
const GAGW = (op) => ({ id: AGW_ID.toLowerCase(), name: 'agw-lhds-dev01', type: 'microsoft.network/applicationgateways', op, power: '' });
const GAKS = (power) => ({ id: AKS_ID, name: 'aks-lhds-dev01', type: 'microsoft.containerservice/managedclusters', op: '', power });
const GACA = (minRep) => ({ id: ACA_ID, name: 'ca-worker', type: 'microsoft.app/containerapps', minRep });

function measSpawn({ rows, graphFails = false, extFails = false, stdout } = {}) {
  const base = fakeSpawn();
  const calls = [];
  const fn = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'extension') return extFails ? { status: 1, stdout: '', stderr: 'pip blocked', error: null } : { status: 0, stdout: '', stderr: '', error: null };
    if (args[0] === 'graph') {
      if (graphFails) return { status: 1, stdout: '', stderr: 'AuthorizationFailed', error: null };
      return { status: 0, stdout: stdout ?? JSON.stringify(rows ?? []), stderr: '', error: null };
    }
    return base(cmd, args);
  };
  fn.calls = calls;
  return fn;
}

function rharness(spawn, body, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epsr-'));
  const outputFile = path.join(dir, 'out'); const summaryFile = path.join(dir, 'sum');
  fs.writeFileSync(outputFile, ''); fs.writeFileSync(summaryFile, '');
  const lines = [];
  const env = { ...ENV, GITHUB_EVENT_NAME: 'schedule', OVERRIDE_ESTATE_PAUSE: 'false', ...over };
  const run = () => main(['--boundary', 'Commercial'], { env, spawn, fetchFn: fakeFetch(() => ok(body)), sleep: instantSleep, outputFile, summaryFile, log: (s) => lines.push(s) });
  const outputs = () => Object.fromEntries(fs.readFileSync(outputFile, 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { run, outputs, lines };
}

test('interpretState carries the snapshot inventory from the state body', () => {
  const inv = interpretState(pausedWith([SNAP_AGW])).inventory;
  assert.deepEqual(inv, [{ id: AGW_ID, type: 'microsoft.network/applicationgateways', name: 'agw-lhds-dev01', resourceGroup: RGH, pre: 'Online' }]);
  assert.deepEqual(interpretState({ state: 'RUNNING' }).inventory, [], 'a RUNNING body has no snapshot, so no inventory');
});

test('classifyRow: gateway, cluster, container app (min replicas), ADX', () => {
  assert.equal(classifyRow(GAGW('Running')), 'running');
  assert.equal(classifyRow(GAGW('Stopped')), 'stopped');
  assert.equal(classifyRow(GAKS('Running')), 'running');
  assert.equal(classifyRow(GAKS('Stopped')), 'stopped');
  assert.equal(classifyRow(GACA(2)), 'running', 'minReplicas 2 means the pause was undone');
  assert.equal(classifyRow(GACA(0)), 'stopped');
  assert.equal(classifyRow({ type: 'microsoft.kusto/clusters', kstate: 'Running' }), 'running');
  assert.equal(classifyRow(GAGW('')), null);
  assert.equal(classifyRow({ type: 'microsoft.app/containerapps', minRep: null }), null, 'unknown replica count must not read as running or stopped');
});

test('classifyMeasurement: one running among stopped is RUNNING; all stopped is STOPPED', () => {
  assert.equal(classifyMeasurement([GAGW('Stopped'), GAKS('Running')], INV).measured, 'RUNNING');
  assert.equal(classifyMeasurement([GAGW('Stopped'), GAKS('Stopped')], INV).measured, 'STOPPED');
});

test('classifyMeasurement: empty inventory, no matching rows and unclassifiable rows are FAILED, never RUNNING', () => {
  // Breaks if [] (or rows for resources NOT in the pause inventory) defaulted to RUNNING.
  assert.equal(classifyMeasurement([GAGW('Running')], []).measured, 'FAILED');
  assert.equal(classifyMeasurement([], INV).measured, 'FAILED');
  assert.equal(classifyMeasurement([{ ...GAGW('Running'), id: '/subscriptions/x/other' }], INV).measured, 'FAILED', 'a Running gateway that is not in the snapshot proves nothing');
  assert.equal(classifyMeasurement([GAGW(''), GAKS('')], INV).measured, 'FAILED');
  // A resource already stopped BEFORE the pause is not a signal either way.
  const preStopped = [{ ...INV[0], pre: 'Stopped' }];
  assert.equal(classifyMeasurement([GAGW('Running')], preStopped).measured, 'FAILED');
});

test('reconcile: only PAUSED + RUNNING flips; FAILED and STOPPED never change the record', () => {
  assert.equal(reconcile({ recorded: 'PAUSED', measured: 'RUNNING' }).state, 'RUNNING');
  assert.equal(reconcile({ recorded: 'PAUSED', measured: 'STOPPED' }).state, 'PAUSED');
  for (const rec of ['PAUSED', 'RUNNING', 'PAUSING', 'UNKNOWN']) assert.equal(reconcile({ recorded: rec, measured: 'FAILED' }).state, rec, `FAILED must leave ${rec}`);
  assert.equal(reconcile({ recorded: 'PAUSING', measured: 'RUNNING' }).state, 'PAUSING', 'PAUSING reads mixed by design');
  assert.equal(reconcile({ recorded: 'RESUMING', measured: 'STOPPED' }).state, 'RESUMING');
});

test('REAL SHAPE: untagged agw + aks in the snapshot, Running in Resource Graph, record PAUSED -> NOT paused', async () => {
  // Measured 2026-11-16: neither resource carries loom-estate-id, so a tag filter finds nothing.
  // Breaks (red) if discovery goes back to a tag filter: the graph rows here have no tag column,
  // the snapshot rows have no tags, and only the id match can see them.
  const sp = measSpawn({ rows: [GAGW('Running'), GAKS('Running')] });
  const h = rharness(sp, pausedWith([SNAP_AGW, SNAP_AKS]));
  await h.run();
  const o = h.outputs();
  assert.equal(o.standdown, 'false', 'a stale PAUSED record over a running estate must not stand the lane down');
  assert.equal(o.state, 'RUNNING');
  assert.equal(o.measured_state, 'RUNNING');
  assert.match(h.lines.join('\n'), /^::warning::estate-pause-state Commercial: the console record is STALE.*2026-11-15T04:35:55Z.*agw-lhds-dev01, aks-lhds-dev01/m);
  const q = sp.calls.find((c) => c[1] === 'graph').join(' ');
  assert.ok(!q.includes('loom-estate-id'), 'the query must not depend on the ownership tag');
  assert.ok(q.includes(RGH), 'the query is narrowed by the snapshot resource group');
});

test('main: a Container App scaled back up (min>0) is a measured RUNNING signal', async () => {
  const h = rharness(measSpawn({ rows: [GACA(1)] }), pausedWith([SNAP_ACA]));
  await h.run();
  assert.equal(h.outputs().state, 'RUNNING');
});

test('main: recorded PAUSED + measured STOPPED -> stands down as today', async () => {
  const h = rharness(measSpawn({ rows: [GAGW('Stopped'), GAKS('Stopped')] }), pausedWith([SNAP_AGW, SNAP_AKS]));
  await h.run();
  assert.equal(h.outputs().standdown, 'true');
  assert.equal(h.outputs().state, 'PAUSED');
  assert.equal(h.outputs().measured_state, 'STOPPED');
});

test('main: recorded RUNNING has no snapshot -> measurement FAILED, proceeds as recorded, no graph call', async () => {
  const sp = measSpawn({ rows: [GAGW('Stopped')] });
  const h = rharness(sp, runningBody());
  await h.run();
  assert.equal(h.outputs().state, 'RUNNING');
  assert.equal(h.outputs().standdown, 'false');
  assert.equal(h.outputs().measured_state, 'FAILED');
  assert.ok(!sp.calls.some((c) => c[1] === 'graph'));
});

test('main: measurement FAILED (graph error) -> record PAUSED stands, cause printed, never RUNNING', async () => {
  const h = rharness(measSpawn({ graphFails: true }), pausedWith([SNAP_AGW, SNAP_AKS]));
  await h.run();
  const o = h.outputs();
  assert.equal(o.state, 'PAUSED', 'a failed query must not read as RUNNING');
  assert.equal(o.standdown, 'true');
  assert.equal(o.measured_state, 'FAILED');
  assert.match(h.lines.join('\n'), /power-state measurement FAILED \(az graph query failed \(exit 1\): AuthorizationFailed\)/);
});

test('main: extension failure, empty graph result and non-JSON are FAILED measurements that fall back to the record', async () => {
  for (const [spawn, cause] of [[measSpawn({ extFails: true }), /extension add resource-graph failed/], [measSpawn({ rows: [] }), /returned none of the 2 snapshot/], [measSpawn({ stdout: 'not json' }), /did not return JSON/]]) {
    const h = rharness(spawn, pausedWith([SNAP_AGW, SNAP_AKS]));
    await h.run();
    assert.equal(h.outputs().measured_state, 'FAILED');
    assert.equal(h.outputs().standdown, 'true', 'record PAUSED stands when measurement fails');
    assert.match(h.lines.join('\n'), cause);
  }
});

test('main: a snapshot with no measurable inventory is FAILED (empty inventory), record stands', async () => {
  const h = rharness(measSpawn({ rows: [GAGW('Running')] }), pausedWith([]));
  await h.run();
  assert.equal(h.outputs().measured_state, 'FAILED');
  assert.equal(h.outputs().state, 'PAUSED');
  assert.match(h.lines.join('\n'), /empty inventory/);
});

test('measureEstate uses the cloud the caller logged into: Gov boundary on a Commercial az is FAILED, no graph call', () => {
  const sp = measSpawn({ rows: [GAGW('Running')] });
  const r = measureEstate({ boundary: 'GCC-High', spawn: sp, inventory: INV });
  assert.equal(r.measured, 'FAILED');
  assert.match(r.reason, /not AzureUSGovernment/);
  assert.ok(!sp.calls.some((c) => c[1] === 'graph'), 'must not query when the cloud is wrong');
});

test('buildMeasureQuery is scoped by resource group, never by tag, and strips quote characters', () => {
  const q = buildMeasureQuery([RGH, "x'); drop"]);
  assert.ok(q.includes(`'${RGH}'`));
  assert.ok(!q.includes('loom-estate-id'));
  assert.ok(!q.includes("x')"), 'a quote in a resource group name must not break out of the literal');
});

// ── #5484: SCOPED measurement (MEASURE_RESOURCE_GROUPS) ─────────────────────
// Measured 2026-11-28: the admin plane really was paused (ADX Stopped), the LHDS
// stamp rg-csa-loom-health-dev01-centralus ran, and the stamp is NOT in the pause
// snapshot. deploy-health inherited the admin verdict and stood down green.
import { classifyScopedMeasurement, reconcileScoped, measureScope, parseScope } from '../estate-pause-state.mjs';

const RGA = 'rg-csa-loom-admin-centralus';
const ADX_ID = `${SUBP}/${RGA}/providers/Microsoft.Kusto/clusters/adxloom`;
const SNAP_ADX = snap(ADX_ID, 'microsoft.kusto/clusters', 'adxloom', RGA);
const GADX = (kstate) => ({ id: ADX_ID, name: 'adxloom', type: 'microsoft.kusto/clusters', kstate });
const STAMP_CA_ID = `${SUBP}/${RGH}/providers/Microsoft.App/containerApps/loom-health-cp`;
const GSTAMPCA = (minRep) => ({ id: STAMP_CA_ID, name: 'loom-health-cp', type: 'microsoft.app/containerapps', minRep });

test('parseScope: comma / whitespace separated, de-duplicated, empty means unscoped', () => {
  // Breaks if '' parsed to [''] (every lane would become scoped to nothing).
  assert.deepEqual(parseScope(''), []);
  assert.deepEqual(parseScope(undefined), []);
  assert.deepEqual(parseScope(` ${RGH}, ${RGH} ${RGA}`), [RGH, RGA]);
});

test('classifyScopedMeasurement: any running row in scope is RUNNING, all stopped is STOPPED', () => {
  // Breaks if a stopped row outranked a running one (input: one of each in scope).
  assert.equal(classifyScopedMeasurement([GAGW('Stopped'), GAKS('Running')], [RGH]).measured, 'RUNNING');
  const s = classifyScopedMeasurement([GAGW('Stopped'), GAKS('Stopped'), GSTAMPCA(0)], [RGH]);
  assert.equal(s.measured, 'STOPPED');
  assert.deepEqual(s.stopped, ['agw-lhds-dev01', 'aks-lhds-dev01', 'loom-health-cp']);
  // NO snapshot filter: these stamp rows are in no inventory and still count.
  // Breaks if the scoped path reused classifyMeasurement (inventory filter), which would read FAILED here.
  assert.equal(classifyScopedMeasurement([GAGW('Running')], [RGH]).measured, 'RUNNING');
});

test('classifyScopedMeasurement: rows OUTSIDE the scope are ignored; empty / unclassifiable are FAILED, never RUNNING', () => {
  // Input that breaks a missing RG filter: a RUNNING ADX row in the admin group with the scope = stamp group.
  assert.equal(classifyScopedMeasurement([GADX('Running')], [RGH]).measured, 'FAILED');
  // Positive pair: the same row IS counted when its group is in scope.
  assert.equal(classifyScopedMeasurement([GADX('Running')], [RGA]).measured, 'RUNNING');
  // Breaks if [] defaulted to RUNNING (a greenfield stamp, or a query that saw nothing).
  assert.equal(classifyScopedMeasurement([], [RGH]).measured, 'FAILED');
  assert.equal(classifyScopedMeasurement([GAGW(''), GAKS('')], [RGH]).measured, 'FAILED');
  assert.equal(classifyScopedMeasurement([GAGW('Running')], []).measured, 'FAILED', 'no scope given is not a measurement');
  // A prefix-sharing group must not match: rg-...-dev01-centralus is not rg-...-dev01-centralus2.
  assert.equal(classifyScopedMeasurement([{ ...GAGW('Running'), id: AGW_ID.replace(RGH, `${RGH}2`) }], [RGH]).measured, 'FAILED');
});

test('reconcileScoped: the measured scope decides; FAILED leaves the record', () => {
  // Input breaking a "only PAUSED flips" copy of reconcile(): RUNNING record + STOPPED scope must stand down.
  assert.deepEqual(reconcileScoped({ recorded: 'RUNNING', measured: 'STOPPED' }).state, 'PAUSED');
  assert.equal(reconcileScoped({ recorded: 'PAUSED', measured: 'RUNNING' }).state, 'RUNNING');
  assert.equal(reconcileScoped({ recorded: 'PAUSED', measured: 'RUNNING' }).stale, true);
  assert.equal(reconcileScoped({ recorded: 'PAUSING', measured: 'RUNNING' }).state, 'RUNNING', 'the scope is not in the pause, so a pause in flight does not reach it');
  assert.equal(reconcileScoped({ recorded: 'RUNNING', measured: 'RUNNING' }).stale, false);
  assert.equal(reconcileScoped({ recorded: 'PAUSED', measured: 'STOPPED' }).stale, false);
  // Breaks if FAILED were read as RUNNING (R7): every record must survive a failed measurement.
  for (const rec of ['PAUSED', 'PAUSING', 'RUNNING', 'UNKNOWN']) assert.equal(reconcileScoped({ recorded: rec, measured: 'FAILED' }).state, rec);
});

test('#5484 REAL SHAPE: admin plane PAUSED (ADX stopped) + stamp running, scoped to the stamp -> PROCEEDS', async () => {
  // The same graph rows and console body, unscoped, stand down (see the paired test below).
  // Breaks (red) if MEASURE_RESOURCE_GROUPS is ignored: the snapshot path measures only ADX, STOPPED.
  const sp = measSpawn({ rows: [GADX('Stopped'), GAGW('Running'), GAKS('Running'), GSTAMPCA(1)] });
  const h = rharness(sp, pausedWith([SNAP_ADX]), { GITHUB_EVENT_NAME: 'workflow_dispatch', MEASURE_RESOURCE_GROUPS: RGH });
  await h.run();
  const o = h.outputs();
  assert.equal(o.standdown, 'false');
  assert.equal(o.state, 'RUNNING');
  assert.equal(o.measured_state, 'RUNNING');
  const log = h.lines.join('\n');
  assert.match(log, new RegExp(`measured scoped to resource group\\(s\\) ${RGH} .*: RUNNING; running 3 \\(agw-lhds-dev01, aks-lhds-dev01, loom-health-cp\\); stopped 0 \\(none\\)`));
  assert.ok(!log.includes('adxloom'), 'the admin-plane ADX is outside the scope and must not be counted');
  const q = sp.calls.find((c) => c[1] === 'graph').join(' ');
  assert.ok(q.includes(`'${RGH}'`), 'the query targets the stamp group');
  assert.ok(!q.includes(RGA), 'the query must not read the snapshot (admin) group when scoped');
});

test('#5484 paired control: the SAME body and rows UNSCOPED still stand down (byte-for-byte unscoped path)', async () => {
  const h = rharness(measSpawn({ rows: [GADX('Stopped'), GAGW('Running')] }), pausedWith([SNAP_ADX]), { GITHUB_EVENT_NAME: 'workflow_dispatch', MEASURE_RESOURCE_GROUPS: '' });
  await h.run();
  assert.equal(h.outputs().standdown, 'true', 'full-app-deploy-commercial must still stand down on a paused admin plane');
  assert.equal(h.outputs().measured_state, 'STOPPED');
  assert.match(h.lines.join('\n'), /measured the pause snapshot \(1 measurable resource\(s\).*: STOPPED; running 0 \(none\); stopped 1 \(adxloom\)/);
});

test('scoped: a FAILED query falls back to the console record and SAYS so; never RUNNING', async () => {
  // Breaks if a failed scoped query were read as RUNNING (standdown would be false).
  const h = rharness(measSpawn({ graphFails: true }), pausedWith([SNAP_ADX]), { MEASURE_RESOURCE_GROUPS: RGH });
  await h.run();
  assert.equal(h.outputs().standdown, 'true');
  assert.equal(h.outputs().state, 'PAUSED');
  assert.equal(h.outputs().measured_state, 'FAILED');
  const log = h.lines.join('\n');
  assert.match(log, /: FAILED; running 0 \(none\); stopped 0 \(none\); reason: az graph query failed \(exit 1\): AuthorizationFailed/);
  assert.match(log, /using the console record PAUSED unreconciled/);
  // Positive pair: a failed query over a RUNNING record proceeds (the record, not a stand-down constant).
  const h2 = rharness(measSpawn({ graphFails: true }), runningBody(), { MEASURE_RESOURCE_GROUPS: RGH });
  await h2.run();
  assert.equal(h2.outputs().standdown, 'false');
});

test('scoped: nothing measurable (greenfield stamp) falls back to the record', async () => {
  const h = rharness(measSpawn({ rows: [GADX('Running')] }), pausedWith([SNAP_ADX]), { MEASURE_RESOURCE_GROUPS: RGH });
  await h.run();
  // Breaks if the out-of-scope RUNNING ADX row were counted (standdown would be false).
  assert.equal(h.outputs().standdown, 'true');
  assert.match(h.lines.join('\n'), /returned no measurable resource .* in 1 scoped resource group/);
});

test('scoped: every stamp resource stopped stands down even over a RUNNING record, and the notice names the measurement', async () => {
  const h = rharness(measSpawn({ rows: [GAGW('Stopped'), GAKS('Stopped')] }), runningBody(), { MEASURE_RESOURCE_GROUPS: RGH });
  await h.run();
  // Breaks if the scoped path reused reconcile() (only PAUSED flips), which would proceed here.
  assert.equal(h.outputs().standdown, 'true');
  assert.equal(h.outputs().state, 'PAUSED');
  const log = h.lines.join('\n');
  assert.match(log, new RegExp(`^::notice::STOOD DOWN: the Commercial estate is PAUSED \\(measured: every classifiable resource in ${RGH} is stopped \\(agw-lhds-dev01, aks-lhds-dev01\\); the console record says RUNNING\\)`, 'm'));
  assert.ok(!/paused by not reported/.test(log), 'must not claim a console pause the record does not say');
});

test('measureScope: wrong cloud and unknown boundary are FAILED with no graph call', () => {
  const sp = measSpawn({ rows: [GAGW('Running')] });
  assert.match(measureScope({ boundary: 'GCC-High', spawn: sp, groups: [RGH] }).reason, /not AzureUSGovernment/);
  assert.equal(measureScope({ boundary: 'Nope', spawn: sp, groups: [RGH] }).measured, 'FAILED');
  assert.ok(!sp.calls.some((c) => c[1] === 'graph'));
  // Positive pair: the right cloud does query and does see the row.
  assert.equal(measureScope({ boundary: 'Commercial', spawn: sp, groups: [RGH] }).measured, 'RUNNING');
});

test('scoped: a measured RUNNING scope PROCEEDS over an UNKNOWN record (console unreachable), on purpose', async () => {
  // Deliberate (header table): the measurement is evidence, an unreachable console is not.
  // Breaks if reconcileScoped only flipped PAUSED/PAUSING (input: recorded UNKNOWN + scope RUNNING -> would stay UNKNOWN).
  assert.equal(reconcileScoped({ recorded: 'UNKNOWN', measured: 'RUNNING' }).state, 'RUNNING');
  for (const rec of ['RESUMING', 'RESUME_FAILED']) assert.equal(reconcileScoped({ recorded: rec, measured: 'RUNNING' }).state, 'RUNNING');
  // End to end on a SCHEDULE, where UNKNOWN alone fails CLOSED: console 500 + stamp running must proceed.
  // Breaks if the scoped RUNNING did not override UNKNOWN (standdown would be 'true', failClosed).
  const sp = measSpawn({ rows: [GAGW('Running')] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epsu-'));
  const outputFile = path.join(dir, 'out'); fs.writeFileSync(outputFile, '');
  const env = { ...ENV, GITHUB_EVENT_NAME: 'schedule', OVERRIDE_ESTATE_PAUSE: 'false', MEASURE_RESOURCE_GROUPS: RGH };
  await main(['--boundary', 'Commercial'], { env, spawn: sp, fetchFn: fakeFetch(() => bad(500, 'down')), sleep: instantSleep, outputFile, summaryFile: path.join(dir, 'sum'), log: () => {} });
  const o = Object.fromEntries(fs.readFileSync(outputFile, 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(o.state, 'RUNNING');
  assert.equal(o.standdown, 'false');
  // Positive pair: the same unreachable console with a FAILED scope still fails closed on a schedule.
  const o2file = path.join(dir, 'out2'); fs.writeFileSync(o2file, '');
  await main(['--boundary', 'Commercial'], { env, spawn: measSpawn({ graphFails: true }), fetchFn: fakeFetch(() => bad(500, 'down')), sleep: instantSleep, outputFile: o2file, summaryFile: path.join(dir, 'sum2'), log: () => {} });
  assert.match(fs.readFileSync(o2file, 'utf8'), /^standdown=true$/m);
  assert.match(fs.readFileSync(o2file, 'utf8'), /^state=UNKNOWN$/m);
});
