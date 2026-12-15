// hourly-compute.mjs (#5691): Synapse pool re-assert, LHDS stamp AKS, loom-airflow, and the
// FHIR Private Link check after an AKS start. Every assertion names the value that breaks it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AIRFLOW_BICEP_MIN_REPLICAS, BUDGET, HOLD_MAX_MS, HOLD_TAG, STOPPED_TAG, classifyAirflow, classifyAzFailure, classifyStampClusters, clearHold, holdUntil, parseHold,
  runHourlyCompute, setHold, sqlPoolIdsFromState,
} from '../hourly-compute.mjs';
import { runAutopause } from '../autopause.mjs';
import { runPower, EXIT } from '../estate-power.mjs';
import { SENTINEL, ENV, ESTATE_ID, fakeFetch, ok, pausedBody, resumeBody, capture, fakeClock } from './_fakes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DLZ = '363ef5d1-0000-0000-0000-000000000001';
const DMLZ = 'e093f4fd-0000-0000-0000-000000000002';
const POOL_ID = `/subscriptions/${DLZ}/resourceGroups/rg-csa-loom-dlz-default-centralus/providers/Microsoft.Synapse/workspaces/syn-loom-default-centralus/sqlPools/loompool`;
const aksId = (rg, name) => `/subscriptions/${DMLZ}/resourceGroups/${rg}/providers/Microsoft.ContainerService/managedClusters/${name}`;
const AKS1 = aksId('rg-csa-loom-health-dev01-centralus', 'aks-lhds-dev01');
const AKS2 = aksId('rg-csa-loom-health-s2-eastus2', 'aks-lhds-s2');
const SANDBOX = aksId('rg-lhds-w0-sandbox-cus', 'aks-lhds-w0');
const AIRFLOW_ID = `/subscriptions/${DMLZ}/resourceGroups/rg-csa-loom-admin-centralus/providers/Microsoft.App/containerApps/loom-airflow`;
const NODE_RG = 'MC_rg-csa-loom-health-dev01-centralus_aks-lhds-dev01_centralus';
const PLS_ID = `/subscriptions/${DMLZ}/resourceGroups/${NODE_RG}/providers/Microsoft.Network/privateLinkServices/pls-lhds-fhir-dev01`;
const FD_ID = `/subscriptions/${DMLZ}/resourceGroups/rg-hub/providers/Microsoft.Cdn/profiles/fd-loom-x`;
const MSG = 'Front Door Premium fd-loom-x/lhds-fhir-dev01 abc123 -> LHDS FHIR edge router Private Link Service';
const OKR = (o) => ({ status: 0, stdout: JSON.stringify(o), stderr: '', error: null });
const ERR = (stderr, status = 1) => ({ status, stdout: '', stderr, error: null });

/** A stateful fake of the ARM estate, routed on `az rest --method --url [--body]`. */
function world(over = {}) {
  const w = {
    pool: 'Online',
    aks: { [AKS1]: 'Running', [AKS2]: 'Running', [SANDBOX]: 'Running' },
    clusterRows: [
      { id: AKS1, name: 'aks-lhds-dev01', type: 'microsoft.containerservice/managedclusters', resourceGroup: 'rg-csa-loom-health-dev01-centralus', tags: { 'lhds-stamp': 'dev01' } },
      { id: AKS2, name: 'aks-lhds-s2', type: 'microsoft.containerservice/managedclusters', resourceGroup: 'rg-csa-loom-health-s2-eastus2', tags: { 'lhds-stamp': 's2' } },
    ],
    airflowMin: 1,
    airflowStatus: 'Running', // properties.runningStatus
    airflowRevs: [], // revisions list `value`: default no live replicas
    airflowStopTakesEffect: true, // false = stop is accepted (202) and nothing changes
    airflowDrainAfterReads: 0, // >0: replicas drop to 0 after that many revision reads (a slow healthy drain)
    airflowRevReads: 0,
    airflowRows: [{ id: AIRFLOW_ID, name: 'loom-airflow', tags: { 'loom-estate-id': ESTATE_ID } }],
    plsList: [{ id: PLS_ID, name: 'pls-lhds-fhir-dev01', properties: { provisioningState: 'Succeeded' } }],
    origin: { properties: { sharedPrivateLinkResource: { privateLink: { id: PLS_ID }, requestMessage: MSG } } },
    approveStatus: 0,
    graphOverride: null,
    failOn: null, // (method, url) => result | null
    tags: {}, // resourceId -> tags object (loom-power-hold lives here)
    tagRefusedWhenStopped: false,
    ...over,
  };
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'bash') return w.approveStatus === 0 ? OKR({}) : ERR('::error::approve-pls-private-endpoints: REFUSED', w.approveStatus);
    if (args[0] !== 'rest') return ERR(`unexpected ${args.join(' ')}`);
    const method = args[args.indexOf('--method') + 1];
    const url = args[args.indexOf('--url') + 1];
    const body = args.includes('--body') ? JSON.parse(args[args.indexOf('--body') + 1]) : null;
    const forced = w.failOn?.(method, url);
    if (forced) return forced;
    if (url.includes('Microsoft.ResourceGraph')) {
      if (w.graphOverride) return w.graphOverride(body.query);
      const data = body.query.includes('managedclusters') ? w.clusterRows
        : body.query.includes('containerapps') ? w.airflowRows
          : body.query.includes('cdn/profiles') ? [{ id: FD_ID, name: 'fd-loom-x' }] : [];
      return OKR({ totalRecords: data.length, count: data.length, data });
    }
    const base = url.split('?')[0];
    const tagsOf = (id) => w.tags[id] ?? {};
    if (base.endsWith('/providers/Microsoft.Resources/tags/default')) {
      const id = base.slice(0, -'/providers/Microsoft.Resources/tags/default'.length);
      if (method === 'get') return OKR({ properties: { tags: tagsOf(id) } });
      if (w.tagRefusedWhenStopped && w.aks[id] === 'Stopped') return ERR('OperationNotAllowed: managed cluster is stopped (Conflict 409)');
      const t = { ...tagsOf(id) };
      for (const [k, v] of Object.entries(body.properties.tags)) {
        if (body.operation === 'Merge') t[k] = v;
        else if (body.operation === 'Delete' && t[k] === v) delete t[k];
      }
      w.tags[id] = t;
      return OKR({ properties: { tags: t } });
    }
    if (base === POOL_ID && method === 'get') return OKR({ tags: tagsOf(POOL_ID), properties: { status: w.pool } });
    if (base === `${POOL_ID}/pause`) { w.pool = 'Paused'; return OKR(null); }
    if (base === `${POOL_ID}/resume`) { w.pool = 'Online'; return OKR(null); }
    for (const id of Object.keys(w.aks)) {
      if (base === id && method === 'get') return OKR({ tags: tagsOf(id), properties: { provisioningState: 'Succeeded', powerState: { code: w.aks[id] }, nodeResourceGroup: id === AKS1 ? NODE_RG : `MC_${id.split('/')[4]}` } });
      if (base === `${id}/stop`) { w.aks[id] = 'Stopped'; return OKR(null); }
      if (base === `${id}/start`) { w.aks[id] = 'Running'; return OKR(null); }
    }
    if (base === AIRFLOW_ID && method === 'get') return OKR({ tags: tagsOf(AIRFLOW_ID), properties: { provisioningState: 'Succeeded', runningStatus: w.airflowStatus, template: { scale: { minReplicas: w.airflowMin } } } });
    if (base === `${AIRFLOW_ID}/revisions`) {
      w.airflowRevReads += 1;
      if (w.airflowDrainAfterReads > 0 && w.airflowRevReads >= w.airflowDrainAfterReads) w.airflowRevs = w.airflowRevs.map((r) => ({ ...r, properties: { ...r.properties, replicas: 0 } }));
      return OKR({ value: w.airflowRevs });
    }
    if (base === `${AIRFLOW_ID}/stop`) {
      if (w.airflowStopTakesEffect) { w.airflowStatus = 'Stopped'; w.airflowRevs = w.airflowRevs.map((r) => ({ ...r, properties: { ...r.properties, replicas: 0 } })); }
      return OKR(null);
    }
    if (base === `${AIRFLOW_ID}/start`) { w.airflowStatus = 'Running'; return OKR(null); }
    if (base === AIRFLOW_ID && method === 'patch') { w.airflowMin = body.properties.template.scale.minReplicas; return OKR({}); }
    if (base.endsWith('/providers/Microsoft.Network/privateLinkServices')) return OKR({ value: base.includes(NODE_RG) ? w.plsList : [] });
    if (base.startsWith(FD_ID) && base.includes('/origins/')) return w.origin ? OKR(w.origin) : ERR('Not Found({"error":{"code":"NotFound"}})');
    return ERR(`unrouted ${method} ${url}`);
  };
  return { w, calls, spawn };
}

const stateWithPool = () => ({ estateId: ESTATE_ID, state: 'PAUSED', resources: [{ resourceId: POOL_ID, name: 'loompool', resourceType: 'Microsoft.Synapse/workspaces/sqlPools' }] });
const posts = (calls, suffix) => calls.filter((c) => c[0] === 'az' && c.includes('post') && c[c.indexOf('--url') + 1].split('?')[0].endsWith(suffix));
const patches = (calls) => calls.filter((c) => c[0] === 'az' && c.includes('patch'));
function run(action, wd, extra = {}) {
  const clock = fakeClock();
  const lines = [];
  return runHourlyCompute({ action, states: [stateWithPool()], estateId: ESTATE_ID, ...extra.args }, {
    spawn: wd.spawn, sleep: clock.sleep, now: clock.now, out: (s) => lines.push(s), approveScript: 'approve.sh', ...extra.deps,
  }).then((r) => ({ ...r, lines, item: (kind, name) => r.items.find((i) => i.kind === kind && (name === undefined || i.name === name)) }));
}

test('pause: an Online pool is paused and READ BACK Paused (the 2026-12-01 out-of-band resume is undone)', async () => {
  // Breaks if the pool pause is removed: no POST .../loompool/pause, the pool stays Online, outcome is failed.
  const wd = world();
  const r = await run('pause', wd);
  assert.equal(posts(wd.calls, '/sqlPools/loompool/pause').length, 1, 'exactly one pause POST to the pool');
  assert.equal(r.item('sql-pool', 'loompool').outcome, 'done');
  assert.equal(wd.w.pool, 'Paused');
});

test('pause: every DISCOVERED stamp AKS is stopped (two stamps, no dev01 literal), and a non-stamp cluster a wide query returns is NOT', async () => {
  // Breaks if the AKS stop is removed (no POST .../stop, outcome failed), if discovery is hard-coded to dev01
  // (aks-lhds-s2 not stopped), or if the row re-check is dropped (the sandbox cluster is stopped).
  const wd = world();
  wd.w.clusterRows.push({ id: SANDBOX, name: 'aks-lhds-w0', type: 'microsoft.containerservice/managedclusters', resourceGroup: 'rg-lhds-w0-sandbox-cus', tags: { 'lhds-stamp': 'w0' } });
  const r = await run('pause', wd);
  assert.equal(posts(wd.calls, '/aks-lhds-dev01/stop').length, 1);
  assert.equal(posts(wd.calls, '/aks-lhds-s2/stop').length, 1);
  assert.equal(posts(wd.calls, '/aks-lhds-w0/stop').length, 0, 'a cluster outside rg-csa-loom-health-* is never stopped');
  assert.equal(r.item('aks', 'aks-lhds-dev01').outcome, 'done');
  assert.equal(wd.w.aks[AKS1], 'Stopped');
  assert.equal(r.ok, true);
});

test('pause scales loom-airflow to minReplicas 0; resume restores the bicep value', async () => {
  // Breaks if pause sends anything but 0, or resume restores 0 (or any value other than airflow.bicep's).
  const wd = world();
  await run('pause', wd);
  assert.equal(wd.w.airflowMin, 0);
  assert.deepEqual(JSON.parse(patches(wd.calls)[0][patches(wd.calls)[0].indexOf('--body') + 1]), { properties: { template: { scale: { minReplicas: 0 } } } });
  wd.w.aks[AKS1] = 'Stopped'; wd.w.aks[AKS2] = 'Stopped';
  const r = await run('resume', wd);
  assert.equal(wd.w.airflowMin, AIRFLOW_BICEP_MIN_REPLICAS);
  assert.equal(r.item('airflow').outcome, 'done');
});

test('AIRFLOW_BICEP_MIN_REPLICAS equals the minReplicas airflow.bicep deploys (lifted from the source, not transcribed)', () => {
  // Breaks if either side changes alone (e.g. bicep moves to 2, or the constant to 0).
  const src = fs.readFileSync(path.join(ROOT, 'platform/fiab/bicep/modules/admin-plane/airflow.bicep'), 'utf8');
  const m = /scale:\s*\{[^}]*?minReplicas:\s*(\d+)/s.exec(src);
  assert.ok(m, 'airflow.bicep has a scale block with minReplicas');
  assert.equal(AIRFLOW_BICEP_MIN_REPLICAS, Number(m[1]));
});

test('resume: AKS started, then the FHIR PLS connection is verified through the deploy-health script with the ORIGIN request message', async () => {
  // Breaks if the PLS check is skipped after a start (no bash call), or if the message is not the origin's.
  const wd = world({ aks: { [AKS1]: 'Stopped', [AKS2]: 'Running' }, pool: 'Paused' });
  wd.w.clusterRows = wd.w.clusterRows.slice(0, 1);
  const r = await run('resume', wd);
  assert.equal(posts(wd.calls, '/aks-lhds-dev01/start').length, 1);
  const bash = wd.calls.filter((c) => c[0] === 'bash');
  assert.equal(bash.length, 1);
  assert.deepEqual(bash[0].slice(1, 7), ['approve.sh', '--pls-id', PLS_ID, '--request-message', MSG, '--require-one']);
  assert.equal(r.item('pls').outcome, 'done');
  assert.equal(r.item('sql-pool').outcome, 'done');
  assert.equal(r.ok, true);
});

test('resume: the approve script failing (connection not Approved) makes the run NOT ok; never success on an unverified PLS', async () => {
  // Breaks if the script exit code is ignored: outcome would be done and ok true.
  const wd = world({ aks: { [AKS1]: 'Stopped' }, approveStatus: 1 });
  wd.w.clusterRows = wd.w.clusterRows.slice(0, 1);
  const r = await run('resume', wd);
  assert.equal(r.item('pls').outcome, 'failed');
  assert.match(r.item('pls').detail, /exit 1.*NOT verified/);
  assert.equal(r.ok, false);
});

test('resume: an origin naming a PLS that never comes back fails within the budget; no PLS and no origin is not-applicable (read)', async () => {
  // Breaks if a missing PLS is read as nothing-to-do (would be not-applicable/ok) or the stamp with no Front Door path fails.
  const gone = world({ aks: { [AKS1]: 'Stopped' }, plsList: [] });
  gone.w.clusterRows = gone.w.clusterRows.slice(0, 1);
  const r1 = await run('resume', gone);
  assert.equal(r1.item('pls').outcome, 'failed');
  assert.equal(gone.calls.filter((c) => c[0] === 'bash').length, 0);
  const none = world({ aks: { [AKS1]: 'Stopped' }, plsList: [], origin: null });
  none.w.clusterRows = none.w.clusterRows.slice(0, 1);
  const r2 = await run('resume', none);
  assert.equal(r2.item('pls').outcome, 'not-applicable');
  assert.equal(r2.ok, true);
});

test('a truncated or failed Resource Graph discovery fails the run and stops nothing', async () => {
  // Breaks if truncation is read as the full set (aks POSTs would be sent, ok true).
  for (const g of [() => OKR({ totalRecords: 1500, count: 1000, data: [], $skipToken: 'x' }), () => ERR('AuthorizationFailed')]) {
    const wd = world({ graphOverride: (q) => (q.includes('managedclusters') ? g() : OKR({ totalRecords: 0, count: 0, data: [] })) });
    const r = await run('pause', wd);
    assert.equal(posts(wd.calls, '/stop').length, 0);
    assert.equal(r.item('aks').outcome, 'failed');
    assert.equal(r.ok, false);
  }
});

test('a transient read is retried a bounded number of times; a 403 is not retried and names the permission', async () => {
  // Breaks if retries are unbounded (more than readAttempts calls) or a 403 is retried.
  const t = world({ failOn: (m, u) => (m === 'get' && u.startsWith(POOL_ID) ? ERR('Service Unavailable(503)') : null) });
  const r1 = await run('pause', t);
  assert.equal(t.calls.filter((c) => c[0] === 'az' && c.includes('get') && c[c.indexOf('--url') + 1].startsWith(POOL_ID)).length, BUDGET.readAttempts);
  assert.match(r1.item('sql-pool').detail, /\[transient\] after 3 attempt/);
  const p = world({ failOn: (m, u) => (m === 'get' && u.startsWith(POOL_ID) ? ERR('AuthorizationFailed (403)') : null) });
  const r2 = await run('pause', p);
  assert.equal(p.calls.filter((c) => c[0] === 'az' && c.includes('get') && c[c.indexOf('--url') + 1].startsWith(POOL_ID)).length, 1);
  assert.match(r2.item('sql-pool').detail, /permission.*Grant it/);
});

test('a mutation is re-sent on 429 but NOT on 502 (outcome unknown)', async () => {
  // Breaks if mutationRetryable treats 502 as safe (two POSTs) or 429 as unsafe (one POST, failed).
  let n = 0;
  const w429 = world({ failOn: (m, u) => (m === 'post' && u.includes('/pause') && n++ === 0 ? ERR('Too Many Requests(429)') : null) });
  const r1 = await run('pause', w429);
  assert.equal(r1.item('sql-pool').outcome, 'done');
  const w502 = world({ failOn: (m, u) => (m === 'post' && u.includes('/pause') ? ERR('Bad Gateway(502)') : null) });
  const r2 = await run('pause', w502);
  assert.equal(posts(w502.calls, '/sqlPools/loompool/pause').length, 1);
  assert.equal(r2.item('sql-pool').outcome, 'failed');
  assert.equal(classifyAzFailure('Bad Request ... 429 Too Many Requests'), 'transient');
});

test('the guard: an estate that moved on is a HOLD with no mutation; an unreadable state is a FAILURE with no mutation', async () => {
  // Breaks if the guard is not consulted before acting (a POST would be sent).
  for (const [g, outcome] of [[{ ok: false, failed: false, reason: 'the estate is now "RESUMING"' }, 'held'], [{ ok: false, failed: true, reason: 'state unreadable' }, 'failed']]) {
    const wd = world();
    const r = await run('pause', wd, { deps: { guard: async () => g } });
    assert.equal(posts(wd.calls, '/pause').length + posts(wd.calls, '/stop').length + patches(wd.calls).length, 0);
    assert.equal(r.item('sql-pool').outcome, outcome);
  }
});

test('stamp guards: production tier and exempt are held; dry run sends nothing', async () => {
  // Breaks if a production/exempt stamp is acted on, or dry run mutates.
  const { act, held } = classifyStampClusters([
    { id: AKS1, name: 'a', type: 'Microsoft.ContainerService/managedClusters', resourceGroup: 'rg-csa-loom-health-p1-eastus', tags: { 'lhds-stamp': 'p1', 'loom-health-tier': 'production' } },
    { id: AKS2, name: 'b', type: 'microsoft.containerservice/managedclusters', resourceGroup: 'rg-csa-loom-health-x-eastus', tags: { 'lhds-stamp': 'x', 'Loom-Estate-Pause': 'Exempt' } },
    { id: SANDBOX, name: 'c', type: 'microsoft.containerservice/managedclusters', resourceGroup: 'rg-csa-loom-health-y-eastus', tags: { 'lhds-stamp': 'y' } },
  ]);
  assert.deepEqual(act.map((x) => x.name), ['c']);
  assert.deepEqual(held.map((x) => x.name), ['a', 'b']);
  const wd = world();
  const r = await run('pause', wd, { args: { dryRun: true } });
  assert.equal(posts(wd.calls, '/pause').length + posts(wd.calls, '/stop').length + patches(wd.calls).length, 0);
  assert.equal(r.item('sql-pool').outcome, 'would');
});

test('sqlPoolIdsFromState reads the pool from preview, snapshot and progress rows, never from a literal', () => {
  // Breaks if a body shape is dropped (count < 1 for that shape) or a non-pool row is taken.
  const row = { resourceId: POOL_ID, resourceType: 'microsoft.synapse/workspaces/sqlpools' };
  assert.deepEqual(sqlPoolIdsFromState({ preview: { wouldPause: [row] } }), [POOL_ID]);
  assert.deepEqual(sqlPoolIdsFromState({ resources: [row] }), [POOL_ID]);
  assert.deepEqual(sqlPoolIdsFromState({ progress: [row] }), [POOL_ID]);
  assert.deepEqual(sqlPoolIdsFromState({ resources: [{ resourceId: AKS1, resourceType: 'microsoft.containerservice/managedclusters' }] }), []);
});

test('autopause RE-ASSERTS under a PAUSED estate: an out-of-band-resumed pool is paused again', async () => {
  // Breaks if the PAUSED branch in autopause is removed (no pool pause POST; before #5691 the lane only skipped).
  const wd = world();
  const body = { ...pausedBody('PAUSED', true), resources: [...pausedBody().resources, stateWithPool().resources[0]] };
  const fetchFn = fakeFetch(() => ok(body));
  const c = capture();
  const authSpawn = (cmd, args) => {
    if (args[0] === 'account' && args[1] === 'show') return OKR({ environmentName: 'AzureCloud' });
    if (args[0] === 'account') return OKR({ accessToken: SENTINEL });
    return wd.spawn(cmd, args);
  };
  const clock = fakeClock();
  const code = await runAutopause({ boundary: 'Commercial' }, { env: ENV, spawn: authSpawn, fetchFn, register: null, now: clock.now, sleep: clock.sleep, ...c.deps });
  assert.equal(code, EXIT.OK);
  assert.equal(posts(wd.calls, '/sqlPools/loompool/pause').length, 1);
  assert.equal(wd.w.aks[AKS1], 'Stopped');
  assert.equal(fetchFn.calls.length > 1, true, 'the guard re-read the console state before mutating');
});

test('estate-power resume: hourly-compute runs AFTER the verified resume, and its failure makes the run exit 1', async () => {
  // Breaks if the hook is removed (spy never called) or its result is discarded (exit 0 on failure).
  for (const [okFlag, want] of [[true, EXIT.OK], [false, EXIT.FAILED]]) {
    let n = 0;
    const fetchFn = fakeFetch((b) => {
      if (b.action === 'resume') return { status: 202, json: { ok: true, state: 'RESUMING' } };
      n += 1;
      return ok(n === 1 ? resumeBody('PAUSED') : { state: 'RUNNING', estateId: ESTATE_ID });
    });
    const seen = [];
    const spawn = (cmd, args) => (args[1] === 'show' ? OKR({ environmentName: 'AzureCloud' }) : OKR({ accessToken: SENTINEL }));
    const clock = fakeClock();
    const code = await runPower({ boundary: 'Commercial', action: 'resume', dryRun: false, timeoutMin: 5 }, {
      env: ENV, spawn, fetchFn, sleep: clock.sleep, now: clock.now, ...capture().deps,
      hourlyCompute: async (a) => { seen.push(a.action); return { ok: okFlag, items: [] }; },
    });
    assert.deepEqual(seen, ['resume']);
    assert.equal(code, want);
  }
});

// ── power hold (loom-power-hold) ─────────────────────────────────────────────
const T0 = Date.parse('2026-10-13T12:00:00Z'); // fakeClock() start
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

test('a FUTURE hold skips the AKS stop, the pool pause and the airflow scale-in, and logs HOLD until', async () => {
  // Breaks if the hold is ignored: a stop/pause POST or an airflow PATCH would be sent (counts 1, not 0).
  const until = iso(T0 + 2 * 3600e3);
  const wd = world();
  for (const id of [AKS1, AKS2, POOL_ID, AIRFLOW_ID]) wd.w.tags[id] = { [HOLD_TAG]: until };
  const r = await run('pause', wd);
  assert.equal(posts(wd.calls, '/stop').length, 0);
  assert.equal(posts(wd.calls, '/sqlPools/loompool/pause').length, 0);
  assert.equal(patches(wd.calls).length, 0);
  assert.equal(r.item('aks', 'aks-lhds-dev01').outcome, 'held');
  assert.match(r.lines.join('\n'), new RegExp(`HOLD until ${until}`));
  assert.equal(r.ok, true, 'a held item is not a failure');
});

test('a hold does NOT block the up direction: resume still starts a held, Stopped cluster', async () => {
  // Breaks if holdBlocks is applied to resume (no start POST).
  const wd = world({ aks: { [AKS1]: 'Stopped' } });
  wd.w.clusterRows = wd.w.clusterRows.slice(0, 1);
  wd.w.tags[AKS1] = { [HOLD_TAG]: iso(T0 + 3600e3) };
  await run('resume', wd);
  assert.equal(posts(wd.calls, '/aks-lhds-dev01/start').length, 1);
});

test('an EXPIRED hold, a GARBAGE value and an OVER-CAP value do not skip the stop (fail toward saving money)', async () => {
  // Breaks if any of these is honoured as a hold (stop count 0), or garbage/over-cap is silent (no ::warning::).
  for (const [value, warns] of [[iso(T0 - 60e3), false], ['next tuesday', true], ['2026-13-40T99:00Z', true], [iso(T0 + HOLD_MAX_MS + 3600e3), true]]) {
    const wd = world();
    wd.w.clusterRows = wd.w.clusterRows.slice(0, 1);
    wd.w.tags[AKS1] = { [HOLD_TAG]: value };
    const r = await run('pause', wd);
    assert.equal(posts(wd.calls, '/aks-lhds-dev01/stop').length, 1, `value ${value} must not hold`);
    assert.equal(r.lines.some((l) => l.startsWith('::warning::') && l.includes(HOLD_TAG)), warns, `warning for ${value}`);
  }
});

test('parseHold / holdUntil: boundary values', () => {
  // Breaks if `<=` becomes `<` (a hold expiring NOW would hold) or the clamp is dropped (until = T0 + 15 h).
  assert.equal(parseHold(iso(T0), T0).held, false, 'a hold expiring exactly now is expired');
  assert.equal(parseHold(iso(T0 + 1000), T0).held, true);
  assert.equal(parseHold(iso(T0 + HOLD_MAX_MS), T0).held, true, 'exactly the cap is allowed');
  assert.equal(parseHold('', T0).held, false);
  const c = holdUntil(900, T0);
  assert.equal(c.until, iso(T0 + HOLD_MAX_MS));
  assert.equal(c.clamped, true);
  assert.deepEqual(holdUntil(60, T0), { until: iso(T0 + 3600e3), clamped: false });
});

test('setHold writes the clamped tag, reads it back, and starts a Stopped cluster; clearHold removes it', async () => {
  // Breaks if the read-back is skipped (a refused write would report ok), ensure-running is dropped (cluster stays Stopped),
  // or clear leaves the tag (read back non-empty).
  const clock = fakeClock();
  const wd = world({ aks: { [AKS1]: 'Stopped' }, tagRefusedWhenStopped: true });
  const s = await setHold({ id: AKS1, minutes: 2000, ensureRunning: true }, { spawn: wd.spawn, sleep: clock.sleep, now: clock.now });
  assert.equal(s.ok, true, s.lines.join(' | '));
  assert.equal(wd.w.aks[AKS1], 'Running');
  assert.equal(wd.w.tags[AKS1][HOLD_TAG], iso(T0 + HOLD_MAX_MS), 'clamped to the cap');
  assert.match(s.lines.join('\n'), /clamped/);
  const c = await clearHold({ id: AKS1 }, { spawn: wd.spawn, sleep: clock.sleep, now: clock.now });
  assert.equal(c.ok, true);
  assert.equal(wd.w.tags[AKS1][HOLD_TAG], undefined);
  const refused = world({ failOn: (m, u) => (m === 'patch' && u.includes('/tags/default') ? ERR('AuthorizationFailed (403)') : null) });
  const f = await setHold({ id: POOL_ID, minutes: 60 }, { spawn: refused.spawn, sleep: clock.sleep, now: clock.now });
  assert.equal(f.ok, false);
});

// Static wiring: every LHDS lane that needs the stamp sets the hold BEFORE its first cluster call and clears it under always().
const LANES = ['deploy-health.yml', 'lhds-fhir-crud-probe.yml', 'lhds-dicom-probe.yml', 'lhds-tenant-destroy.yml'];
// deploy-health's `az deployment sub create` PUTs the stamp AKS; the probes reach the cluster through `az aks command invoke`
// (--aks-name / the probe runners); tenant destroy removes engines on it through the control plane.
const CLUSTER_CALL = /az aks |--aks-name|aks-apply-manifest|lhds-[a-z-]+-probe-run\.mjs|health-tenant-destroy\.mjs|az deployment sub create/;
for (const lane of LANES) {
  test(`${lane}: power hold set before the first cluster call, cleared under always()`, () => {
    // Breaks if the set step moves after (or is removed from before) the first cluster call, or the clear loses always().
    const src = fs.readFileSync(path.join(ROOT, '.github/workflows', lane), 'utf8');
    const lines = src.split(/\r?\n/); // CRLF-safe: `.` does not match \r, so a CRLF checkout would blind the `if:` read
    const code = lines.map((l) => (l.trim().startsWith('#') ? '' : l));
    const setAt = code.findIndex((l) => /power-hold\.mjs set /.test(l) && /--ensure-running/.test(l));
    const callAt = code.findIndex((l) => CLUSTER_CALL.test(l));
    assert.ok(setAt >= 0, 'a power-hold set --ensure-running step exists');
    assert.ok(callAt >= 0, 'positive control: the lane has a recognisable cluster call');
    assert.ok(setAt < callAt, `set at line ${setAt + 1} must precede the first cluster call at line ${callAt + 1}`);
    const clearAt = code.findIndex((l) => /power-hold\.mjs clear /.test(l));
    assert.ok(clearAt > callAt, 'a clear runs after the cluster work');
    // The governing `if:` is the clear step's own (8 spaces, inside `      - name:`), else its job's (4 spaces).
    let gov = '';
    let i = clearAt;
    for (; i >= 0 && !/^ {6}- /.test(code[i]); i -= 1) { const m = /^ {8}if: (.*)$/.exec(code[i]); if (m) gov = m[1]; }
    if (i >= 0) { const m = /^ {8}if: (.*)$/.exec(code[i].replace(/^ {6}- /, '        ')); if (m) gov = m[1]; }
    if (!gov) {
      for (; i >= 0 && !/^ {2}[a-z0-9_-]+:\s*$/.test(code[i]); i -= 1) { const m = /^ {4}if: (.*)$/.exec(code[i]); if (m) gov = m[1]; }
    }
    assert.match(gov, /always\(\)/, `the clear is governed by always(), got ${JSON.stringify(gov)}`);
    const jobStart = code.slice(0, clearAt).map((l, i) => (/^ {2}[a-z0-9_-]+:\s*$/.test(l) ? i : -1)).filter((i) => i >= 0).pop();
    if (/^ {2}release-power-hold:/.test(code[jobStart])) {
      const jobs = code.slice(code.findIndex((l) => /^jobs:\s*$/.test(l))).map((l) => /^ {2}([a-z0-9_-]+):\s*$/.exec(l)).filter(Boolean).map((m) => m[1]).filter((j) => j !== 'release-power-hold');
      const needs = /needs: \[([^\]]*)\]/.exec(code.slice(jobStart, clearAt).join('\n'))[1].split(',').map((s) => s.trim());
      assert.deepEqual([...needs].sort(), [...jobs].sort(), 'the release job waits for every other job');
    }
  });
}

// ── loom-airflow: the native stop when min 0 cannot drain a failed revision (#5348, #5691) ──────────

const failedRevs = (replicas = 2) => [{ name: 'loom-airflow--bad', properties: { active: true, replicas, runningState: 'ActivationFailed', createdTime: '2026-07-12T10:00:00Z' } }];
const healthyRevs = (replicas = 2) => [{ name: 'loom-airflow--ok', properties: { active: true, replicas, runningState: 'Running', healthState: 'Healthy' } }];
/** The airflow calls in order, as `method suffix`, ignoring reads. */
const airflowSeq = (calls) => calls
  .filter((c) => c[0] === 'az' && c.includes('--url') && ['post', 'patch'].includes(c[c.indexOf('--method') + 1]))
  .map((c) => ({ m: c[c.indexOf('--method') + 1], u: c[c.indexOf('--url') + 1].split('?')[0], body: c.includes('--body') ? JSON.parse(c[c.indexOf('--body') + 1]) : null }))
  .filter((c) => c.u.startsWith(AIRFLOW_ID))
  .map((c) => `${c.m} ${c.u.slice(AIRFLOW_ID.length) || '/'}${c.body?.operation ? ` ${c.body.operation}` : ''}`);

test('airflow pause: min 0 cannot drain a FAILED revision, so the tag is written, THEN the native stop, and Stopped with 0 replicas is the verified target', async () => {
  // Breaks if the stop is not sent (replicas stay 2, outcome failed after the budget), if the stamp tag is written after
  // the stop (order differs), or if the target is still min-only (outcome 'already' before any stop).
  const wd = world();
  wd.w.airflowRevs = failedRevs(2);
  const r = await run('pause', wd);
  assert.deepEqual(airflowSeq(wd.calls), ['patch /', 'patch /providers/Microsoft.Resources/tags/default Merge', 'post /stop']);
  assert.equal(wd.w.airflowStatus, 'Stopped');
  assert.ok(wd.w.tags[AIRFLOW_ID][STOPPED_TAG], 'the stop is recorded on the app');
  assert.equal(r.item('airflow').outcome, 'done');
  assert.match(r.item('airflow').detail, /stop \(native\)/);
});

test('airflow pause: a HEALTHY app draining slowly is waited for and never stopped', async () => {
  // Breaks if a Running revision with live replicas is treated as stuck: a POST .../stop or a tag write would appear.
  const wd = world();
  wd.w.airflowRevs = healthyRevs(2);
  wd.w.airflowDrainAfterReads = 5; // drains on the 5th revision read, ~2 minutes of 30 s polls
  const r = await run('pause', wd);
  assert.deepEqual(airflowSeq(wd.calls), ['patch /']);
  assert.equal(wd.w.airflowStatus, 'Running');
  assert.equal(r.item('airflow').outcome, 'done');
  // And one that NEVER drains fails as not verified; it is still not stopped.
  const wd2 = world();
  wd2.w.airflowRevs = healthyRevs(2);
  const r2 = await run('pause', wd2);
  assert.equal(r2.item('airflow').outcome, 'failed');
  assert.match(r2.item('airflow').detail, /NOT verified/);
  assert.deepEqual(airflowSeq(wd2.calls), ['patch /']);
});

test('airflow pause: stop ACCEPTED but replicas stay up is a failure ("NOT verified"), never paused, and the stop is sent once', async () => {
  // Breaks if success is read off the 202: outcome would be done. Or if the stop is re-sent every poll: two POSTs.
  const wd = world();
  wd.w.airflowRevs = failedRevs(2);
  wd.w.airflowStopTakesEffect = false;
  const r = await run('pause', wd);
  assert.equal(r.item('airflow').outcome, 'failed');
  assert.match(r.item('airflow').detail, /NOT verified/);
  assert.match(r.item('airflow').detail, /stop \(native\) was accepted/);
  assert.equal(airflowSeq(wd.calls).filter((s) => s === 'post /stop').length, 1);
});

test('airflow pause: an operator-stopped app (Stopped, min 1, no tag) is already paused: nothing sent', async () => {
  // Breaks if min alone is read (min 1 -> a scale-in PATCH is sent onto a stopped app).
  const wd = world();
  wd.w.airflowStatus = 'Stopped';
  const r = await run('pause', wd);
  assert.deepEqual(airflowSeq(wd.calls), []);
  assert.equal(r.item('airflow').outcome, 'already');
  assert.match(r.item('airflow').detail, /not stopped by this lane/);
});

test('airflow resume: an app THIS lane stopped (tagged) is started, then its range restored, then the tag removed', async () => {
  // Breaks if the start is skipped (the PATCH lands on a Stopped app and the read-back stays Stopped), or the order flips.
  const wd = world();
  wd.w.airflowMin = 0;
  wd.w.airflowStatus = 'Stopped';
  wd.w.tags[AIRFLOW_ID] = { [STOPPED_TAG]: '2026-12-15T01:00:00.000Z' };
  const r = await run('resume', wd);
  assert.deepEqual(airflowSeq(wd.calls), ['post /start', 'patch /', 'patch /providers/Microsoft.Resources/tags/default Delete']);
  assert.equal(wd.w.airflowMin, AIRFLOW_BICEP_MIN_REPLICAS);
  assert.equal(wd.w.airflowStatus, 'Running');
  assert.equal(wd.w.tags[AIRFLOW_ID][STOPPED_TAG], undefined);
  assert.equal(r.item('airflow').outcome, 'done');
});

test('airflow resume: an operator-stopped app (Stopped, no tag) stays stopped and the resume does not fail', async () => {
  // Breaks if Loom starts it (post /start appears) or reports it failed (outcome failed, r.ok false).
  const wd = world();
  wd.w.airflowStatus = 'Stopped';
  wd.w.airflowMin = 1;
  const r = await run('resume', wd);
  assert.deepEqual(airflowSeq(wd.calls), []);
  assert.equal(wd.w.airflowStatus, 'Stopped');
  assert.equal(r.item('airflow').outcome, 'already');
  assert.match(r.item('airflow').detail, /operator stopped it/);
});

test('classifyAirflow: the stuck / draining split is decided by the ACTIVE revisions only', () => {
  // Breaks if an inactive failed revision, or a mix of failed and running, reads as stuck.
  const app = { properties: { provisioningState: 'Succeeded', runningStatus: 'Running', template: { scale: { minReplicas: 0 } } } };
  assert.equal(classifyAirflow(app, failedRevs(2), 0).state, 'stuck');
  assert.equal(classifyAirflow(app, healthyRevs(2), 0).state, 'draining');
  assert.equal(classifyAirflow(app, [...failedRevs(1), ...healthyRevs(1)], 0).state, 'draining');
  const inactiveFailed = [{ name: 'old', properties: { active: false, replicas: 0, runningState: 'ActivationFailed' } }, ...healthyRevs(2)];
  assert.equal(classifyAirflow(app, inactiveFailed, 0).state, 'draining');
  assert.equal(classifyAirflow(app, [], 0).state, 'min=0');
  assert.equal(classifyAirflow({ properties: { ...app.properties, template: { scale: { minReplicas: 1 } } } }, [], 0).state, 'other');
  assert.equal(classifyAirflow({ properties: { ...app.properties, provisioningState: 'InProgress' } }, [], 0).state, 'InProgress');
});

test('airflow resume: a Stopped app with NO tag (an operator, or a deploy that rewrote the tags) is left stopped but the run WARNS with the start command', async () => {
  // Breaks if the resume reports a clean success: no ::warning:: line, and the detail lacks the az containerapp start command.
  const wd = world();
  wd.w.airflowStatus = 'Stopped';
  wd.w.airflowMin = 1;
  const r = await run('resume', wd);
  assert.deepEqual(airflowSeq(wd.calls), []);
  assert.match(r.item('airflow').detail, /^.*WARNING/);
  assert.match(r.item('airflow').detail, /az containerapp start -n loom-airflow/);
  assert.ok(r.lines.some((l) => l.startsWith('::warning::') && /loom-airflow/.test(l) && /az containerapp start/.test(l)), 'a ::warning:: line names the app and the start command');
  assert.equal(wd.w.airflowStatus, 'Stopped');
});

test('airflow resume: an app an operator stopped AFTER this lane set min 0 gets its range restored and is NOT started', async () => {
  // Breaks if the range is left at 0 (airflowMin stays 0) or if the app is started (post /start appears).
  const wd = world();
  wd.w.airflowStatus = 'Stopped';
  wd.w.airflowMin = 0;
  const r = await run('resume', wd);
  assert.deepEqual(airflowSeq(wd.calls), ['patch /']);
  assert.equal(wd.w.airflowMin, AIRFLOW_BICEP_MIN_REPLICAS);
  assert.equal(wd.w.airflowStatus, 'Stopped');
  assert.equal(r.item('airflow').outcome, 'done');
});

test('classifyAirflow: a Running revision is never failed, and a failure younger than 10 minutes is not yet stuck', () => {
  // Breaks if provisioningState Failed outweighs runningState Running, or if a fresh failure triggers the stop.
  const app = { properties: { provisioningState: 'Succeeded', runningStatus: 'Running', template: { scale: { minReplicas: 0 } } } };
  const now = Date.parse('2026-12-15T12:00:00Z');
  const rev = (over) => [{ name: 'r', properties: { active: true, replicas: 2, createdTime: '2026-07-12T10:00:00Z', ...over } }];
  assert.equal(classifyAirflow(app, rev({ runningState: 'Running', provisioningState: 'Failed' }), 0, now).state, 'draining');
  assert.equal(classifyAirflow(app, rev({ runningState: 'ActivationFailed', createdTime: '2026-12-15T11:55:00Z' }), 0, now).state, 'draining');
  assert.equal(classifyAirflow(app, rev({ runningState: 'ActivationFailed', createdTime: '2026-12-15T11:49:00Z' }), 0, now).state, 'stuck');
  assert.equal(classifyAirflow(app, rev({ runningState: 'ActivationFailed', createdTime: undefined }), 0, now).state, 'draining'); // no evidence of how long
});
