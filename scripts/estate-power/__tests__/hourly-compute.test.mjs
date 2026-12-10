// hourly-compute.mjs (#5691): Synapse pool re-assert, LHDS stamp AKS, loom-airflow, and the
// FHIR Private Link check after an AKS start. Every assertion names the value that breaks it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AIRFLOW_BICEP_MIN_REPLICAS, BUDGET, classifyAzFailure, classifyStampClusters, runHourlyCompute, sqlPoolIdsFromState,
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
    airflowRows: [{ id: AIRFLOW_ID, name: 'loom-airflow', tags: { 'loom-estate-id': ESTATE_ID } }],
    plsList: [{ id: PLS_ID, name: 'pls-lhds-fhir-dev01', properties: { provisioningState: 'Succeeded' } }],
    origin: { properties: { sharedPrivateLinkResource: { privateLink: { id: PLS_ID }, requestMessage: MSG } } },
    approveStatus: 0,
    graphOverride: null,
    failOn: null, // (method, url) => result | null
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
    if (base === POOL_ID && method === 'get') return OKR({ properties: { status: w.pool } });
    if (base === `${POOL_ID}/pause`) { w.pool = 'Paused'; return OKR(null); }
    if (base === `${POOL_ID}/resume`) { w.pool = 'Online'; return OKR(null); }
    for (const id of Object.keys(w.aks)) {
      if (base === id && method === 'get') return OKR({ properties: { provisioningState: 'Succeeded', powerState: { code: w.aks[id] }, nodeResourceGroup: id === AKS1 ? NODE_RG : `MC_${id.split('/')[4]}` } });
      if (base === `${id}/stop`) { w.aks[id] = 'Stopped'; return OKR(null); }
      if (base === `${id}/start`) { w.aks[id] = 'Running'; return OKR(null); }
    }
    if (base === AIRFLOW_ID && method === 'get') return OKR({ properties: { provisioningState: 'Succeeded', template: { scale: { minReplicas: w.airflowMin } } } });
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
