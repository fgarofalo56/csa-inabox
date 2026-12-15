// hourly-compute.mjs (#5691): the LHDS stamp's Application Gateway and PostgreSQL flexible
// server stop and start WITH the stamp AKS. Every assertion names the value that breaks it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOLD_TAG, classifyStampDependents, dependentOrder, runHourlyCompute, setHold, stampDependentsQuery,
} from '../hourly-compute.mjs';
import { fakeClock } from './_fakes.mjs';

const SUB = '99999999-0000-0000-0000-000000000009';
const RG = 'rg-csa-loom-health-dev01-centralus';
const arm = (type, name, rg = RG) => `/subscriptions/${SUB}/resourceGroups/${rg}/providers/${type}/${name}`;
const AKS = arm('Microsoft.ContainerService/managedClusters', 'aks-lhds-dev01');
const GW = arm('Microsoft.Network/applicationGateways', 'agw-lhds-dev01');
const PG = arm('Microsoft.DBforPostgreSQL/flexibleServers', 'pg-lhds-dev01');
const PGR = arm('Microsoft.DBforPostgreSQL/flexibleServers', 'pg-lhds-dev01-r1');
const STAMP = { 'lhds-stamp': 'dev01' };
const OKR = (o) => ({ status: 0, stdout: JSON.stringify(o), stderr: '', error: null });
const ERR = (stderr) => ({ status: 1, stdout: '', stderr, error: null });

const row = (id, type, tags = STAMP, extra = {}) => ({ id, name: id.split('/').pop(), type, resourceGroup: RG, tags, replicationRole: '', ...extra });
const ROWS = {
  aks: () => [row(AKS, 'microsoft.containerservice/managedclusters')],
  deps: () => [
    row(GW, 'microsoft.network/applicationgateways'),
    row(PG, 'microsoft.dbforpostgresql/flexibleservers', STAMP, { replicationRole: 'Primary' }),
    row(PGR, 'microsoft.dbforpostgresql/flexibleservers', STAMP, { replicationRole: 'AsyncReplica' }),
  ],
};

/** A stateful fake of one stamp. `order` records every state-changing verb in the sequence Azure saw it. */
function stamp(over = {}) {
  const w = {
    aks: 'Running', gw: 'Running', pg: 'Ready', pgr: 'Ready',
    aksRows: ROWS.aks(), depRows: ROWS.deps(), tags: {}, failOn: null, depGraphFails: false,
    stuck: new Set(), // ids whose verbs are accepted but never change the state (read-back must catch it)
    order: [],
    ...over,
  };
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] !== 'rest') return ERR(`unexpected ${args.join(' ')}`);
    const method = args[args.indexOf('--method') + 1];
    const url = args[args.indexOf('--url') + 1];
    const body = args.includes('--body') ? JSON.parse(args[args.indexOf('--body') + 1]) : null;
    const forced = w.failOn?.(method, url);
    if (forced) return forced;
    if (url.includes('Microsoft.ResourceGraph')) {
      const q = body.query;
      let data = [];
      if (q.includes('managedclusters')) data = w.aksRows;
      else if (q.includes('applicationgateways')) {
        if (w.depGraphFails) return ERR('AuthorizationFailed');
        data = q.includes('=~') ? w.depRows.filter((r) => q.includes(`'${r.resourceGroup}'`)) : w.depRows;
      }
      return OKR({ totalRecords: data.length, count: data.length, data });
    }
    const base = url.split('?')[0];
    const verb = (id, key, prop, stoppedWord, upWord, name) => {
      if (base === `${id}/stop`) { w.order.push(`stop:${name}`); if (!w.stuck.has(id)) w[key] = stoppedWord; return OKR(null); }
      if (base === `${id}/start`) { w.order.push(`start:${name}`); if (!w.stuck.has(id)) w[key] = upWord; return OKR(null); }
      return null;
    };
    if (base === AKS && method === 'get') {
      return OKR({ tags: w.tags[AKS] ?? {}, properties: { provisioningState: 'Succeeded', powerState: { code: w.aks }, nodeResourceGroup: 'MC_node' } });
    }
    const a = verb(AKS, 'aks', null, 'Stopped', 'Running', 'aks'); if (a) return a;
    if (base === GW && method === 'get') return OKR({ tags: w.tags[GW] ?? {}, properties: { provisioningState: 'Succeeded', operationalState: w.gw } });
    const g = verb(GW, 'gw', null, 'Stopped', 'Running', 'gw'); if (g) return g;
    if (base === PG && method === 'get') return OKR({ tags: w.tags[PG] ?? {}, properties: { state: w.pg } });
    const p = verb(PG, 'pg', null, 'Stopped', 'Ready', 'pg'); if (p) return p;
    if (base === PGR && method === 'get') return OKR({ tags: {}, properties: { state: w.pgr } });
    const r = verb(PGR, 'pgr', null, 'Stopped', 'Ready', 'pgr'); if (r) return r;
    if (base.endsWith('/privateLinkServices')) return OKR({ value: [] });
    if (base.endsWith('/providers/Microsoft.Resources/tags/default')) {
      const id = base.slice(0, -'/providers/Microsoft.Resources/tags/default'.length);
      if (method === 'get') return OKR({ properties: { tags: w.tags[id] ?? {} } });
      w.tags[id] = { ...(w.tags[id] ?? {}), ...body.properties.tags };
      return OKR({ properties: { tags: w.tags[id] } });
    }
    return ERR(`unrouted ${method} ${url}`);
  };
  return { w, calls, spawn };
}
// The Front Door profile query must answer an empty, complete set on resume (no Front Door path in this fake).
const withCdn = (s) => {
  const inner = s.spawn;
  s.spawn = (cmd, args) => {
    if (args[0] === 'rest' && args.join(' ').includes('Microsoft.ResourceGraph') && args.join(' ').includes('cdn/profiles')) return OKR({ totalRecords: 0, count: 0, data: [] });
    return inner(cmd, args);
  };
  return s;
};

function run(action, s, extra = {}) {
  const clock = fakeClock();
  const lines = [];
  return runHourlyCompute({ action, states: [], estateId: 'estate-x', ...extra.args }, {
    spawn: withCdn(s).spawn, sleep: clock.sleep, now: clock.now, out: (l) => lines.push(l), ...extra.deps,
  }).then((r) => ({ ...r, lines, item: (kind, name) => r.items.find((i) => i.kind === kind && (name === undefined || i.name === name)) }));
}
const sends = (s) => s.calls.filter((c) => c.includes('post') && /\/(stop|start)\?/.test(c[c.indexOf('--url') + 1])).length;
const FUTURE = () => new Date(Date.parse('2026-10-13T12:00:00Z') + 3600e3).toISOString().replace(/\.\d{3}Z$/, 'Z');

test('pause order: AKS, then gateway, then PostgreSQL primary, then its replica; each read back Stopped', async () => {
  // Breaks if the gateway/PostgreSQL stop is removed (order has only the aks entry), if they run before the AKS,
  // or if the replica is stopped before the primary (Learn: stop the primary first).
  const s = stamp();
  const r = await run('pause', s);
  assert.deepEqual(s.w.order, ['stop:aks', 'stop:gw', 'stop:pg', 'stop:pgr']);
  assert.deepEqual([s.w.aks, s.w.gw, s.w.pg, s.w.pgr], ['Stopped', 'Stopped', 'Stopped', 'Stopped']);
  assert.equal(r.item('appgw', 'agw-lhds-dev01').outcome, 'done');
  assert.equal(r.item('postgres', 'pg-lhds-dev01').outcome, 'done');
  assert.equal(r.ok, true);
});

test('resume order: gateway, PostgreSQL replica, PostgreSQL primary, THEN the AKS (replica before primary per Learn)', async () => {
  // Breaks if the AKS starts first, if the primary starts before its replica, or if a dependency start is dropped.
  const s = stamp({ aks: 'Stopped', gw: 'Stopped', pg: 'Stopped', pgr: 'Stopped' });
  const r = await run('resume', s);
  assert.deepEqual(s.w.order, ['start:gw', 'start:pgr', 'start:pg', 'start:aks']);
  assert.deepEqual([s.w.aks, s.w.gw, s.w.pg, s.w.pgr], ['Running', 'Running', 'Ready', 'Ready']);
  assert.equal(r.ok, true);
});

test('resume: a PostgreSQL server that never reads Ready keeps the AKS from starting and the run NOT ok', async () => {
  // Breaks if the AKS is started regardless of a dependency that is not verified up (order would contain start:aks).
  const s = stamp({ aks: 'Stopped', gw: 'Stopped', pg: 'Stopped', pgr: 'Stopped', stuck: new Set([PG]) });
  const r = await run('resume', s);
  assert.ok(!s.w.order.includes('start:aks'), `AKS must not start: ${s.w.order.join(',')}`);
  assert.equal(r.item('postgres', 'pg-lhds-dev01').outcome, 'failed');
  assert.match(r.item('postgres', 'pg-lhds-dev01').detail, /NOT verified Ready within/);
  assert.equal(r.item('aks').outcome, 'failed');
  assert.match(r.item('aks').detail, /was NOT started/);
  assert.equal(r.ok, false);
});

test('pause: a stop that is accepted but reads back Ready is "not verified", never success', async () => {
  // Breaks if the 2xx on the verb is trusted: outcome would be done and ok true.
  const s = stamp({ stuck: new Set([PG]) });
  const r = await run('pause', s);
  assert.equal(r.item('postgres', 'pg-lhds-dev01').outcome, 'failed');
  assert.match(r.item('postgres', 'pg-lhds-dev01').detail, /NOT verified Stopped/);
  assert.equal(r.ok, false);
});

test('pause: a PostgreSQL server whose read fails is "not verified" (unreadable is never success)', async () => {
  // Breaks if a failed GET is read as Stopped/absent: outcome would not be failed.
  const s = stamp({ failOn: (m, u) => (m === 'get' && u.split('?')[0] === PG ? ERR('AuthorizationFailed: 403 Forbidden') : null) });
  const r = await run('pause', s);
  assert.equal(r.item('postgres', 'pg-lhds-dev01').outcome, 'failed');
  assert.match(r.item('postgres', 'pg-lhds-dev01').detail, /permission/);
  assert.equal(r.ok, false);
});

test('a hold on the stamp AKS holds the whole stamp: nothing is stopped, gateway and PostgreSQL report held', async () => {
  // Breaks if the dependents ignore the AKS hold: sends() would be > 0 and gateway/pg would read Stopped.
  const s = stamp({ tags: { [AKS]: { [HOLD_TAG]: FUTURE() } } });
  const r = await run('pause', s);
  assert.equal(sends(s), 0, 'no stop/start verb is sent to any stamp resource');
  assert.equal(r.item('aks').outcome, 'held');
  for (const n of ['agw-lhds-dev01', 'pg-lhds-dev01', 'pg-lhds-dev01-r1']) {
    const i = r.items.find((x) => x.name === n);
    assert.equal(i.outcome, 'held', n);
    assert.match(i.detail, /held/);
  }
  assert.equal([s.w.gw, s.w.pg, s.w.pgr].join(), 'Running,Ready,Ready');
  assert.equal(r.ok, true);
});

test('a hold on an ALREADY-STOPPED AKS still keeps the gateway and PostgreSQL up (the hold is read even when the AKS needs no stop)', async () => {
  // Breaks if the hold is only read inside the AKS stop path: converge answers "already" for a Stopped cluster and the gateway would stop.
  const s = stamp({ aks: 'Stopped', tags: { [AKS]: { [HOLD_TAG]: FUTURE() } } });
  const r = await run('pause', s);
  assert.equal(sends(s), 0);
  assert.equal(r.item('appgw').outcome, 'held');
  assert.equal(s.w.gw, 'Running');
});

test('an EXPIRED hold on the AKS is not a hold: the stamp pauses (positive control for the hold tests)', async () => {
  // Breaks if any tag on the AKS blocks the stamp: the order below would be empty.
  const s = stamp({ tags: { [AKS]: { [HOLD_TAG]: '2026-10-13T11:00:00Z' } } });
  await run('pause', s);
  assert.deepEqual(s.w.order, ['stop:aks', 'stop:gw', 'stop:pg', 'stop:pgr']);
});

test('estate PAUSED re-assert: a PostgreSQL server Azure restarted after 7 days (AKS still Stopped) is stopped again', async () => {
  // Breaks if the dependents are only handled when the AKS stop is sent: with the AKS already Stopped nothing would stop pg.
  const s = stamp({ aks: 'Stopped', gw: 'Stopped', pg: 'Ready', pgr: 'Stopped' });
  const r = await run('pause', s);
  assert.deepEqual(s.w.order, ['stop:pg'], 'only the server that came back is stopped; already-stopped ones are left alone');
  assert.equal(r.item('postgres', 'pg-lhds-dev01').outcome, 'done');
  assert.equal(r.item('postgres', 'pg-lhds-dev01-r1').outcome, 'already');
  assert.equal(r.ok, true);
});

test('pause: an AKS stop that is not verified leaves the gateway and PostgreSQL running and the run NOT ok', async () => {
  // Breaks if dependents are stopped under a cluster that could still be running.
  const s = stamp({ stuck: new Set([AKS]) });
  const r = await run('pause', s);
  assert.deepEqual(s.w.order, ['stop:aks']);
  assert.equal(r.item('appgw').outcome, 'failed');
  assert.equal(r.ok, false);
});

test('dependents discovery that fails is a failed item (never "nothing to do") and the AKS is still handled', async () => {
  // Breaks if a failed Resource Graph read is treated as an empty set: ok would be true with no stamp-deps failure.
  const s = stamp({ depGraphFails: true });
  const r = await run('pause', s);
  assert.equal(r.item('stamp-deps').outcome, 'failed');
  assert.deepEqual(s.w.order, ['stop:aks']);
  assert.equal(r.ok, false);
});

test('dry run sends nothing and reports "would" for every stamp resource', async () => {
  // Breaks if the dependents ignore dryRun: sends() would be > 0.
  const s = stamp();
  const r = await run('pause', s, { args: { dryRun: true } });
  assert.equal(sends(s), 0);
  assert.equal(r.item('appgw').outcome, 'would');
  assert.equal(r.item('postgres', 'pg-lhds-dev01').outcome, 'would');
});

test('classifyStampDependents: only stamp-tagged gateways/servers in rg-csa-loom-health-*; exempt and production are held; replicas are flagged', () => {
  // Breaks if the rg prefix or the stamp tag re-check is dropped (the foreign rows would be acted on),
  // or if the replica role is not read (order would put the replica before its primary).
  const rows = [
    row(GW, 'microsoft.network/applicationgateways'),
    row(PG, 'microsoft.dbforpostgresql/flexibleservers', STAMP, { replicationRole: 'Primary' }),
    row(PGR, 'microsoft.dbforpostgresql/flexibleservers', STAMP, { replicationRole: 'AsyncReplica' }),
    { ...row(arm('Microsoft.Network/applicationGateways', 'agw-console', 'rg-csa-loom-admin-centralus'), 'microsoft.network/applicationgateways'), resourceGroup: 'rg-csa-loom-admin-centralus' },
    row(arm('Microsoft.Network/applicationGateways', 'agw-untagged'), 'microsoft.network/applicationgateways', {}),
    row(arm('Microsoft.Network/applicationGateways', 'agw-exempt'), 'microsoft.network/applicationgateways', { ...STAMP, 'loom-estate-pause': 'exempt' }),
    row(arm('Microsoft.DBforPostgreSQL/flexibleServers', 'pg-prod'), 'microsoft.dbforpostgresql/flexibleservers', { ...STAMP, 'loom-health-tier': 'production' }),
    row(arm('Microsoft.Sql/servers', 'sql-x'), 'microsoft.sql/servers'),
  ];
  const { act, held } = classifyStampDependents(rows);
  assert.deepEqual(act.map((d) => d.name), ['agw-lhds-dev01', 'pg-lhds-dev01', 'pg-lhds-dev01-r1']);
  assert.deepEqual(act.map((d) => d.replica), [false, false, true]);
  assert.deepEqual(held.map((d) => d.name), ['agw-exempt', 'pg-prod']);
  assert.match(held[1].reason, /production/);
});

test('dependentOrder: pause = gateway, primary, replica; resume = gateway, replica, primary (literal expectations)', () => {
  // Breaks if the replica flag is ignored or the two directions share one order.
  const act = [{ kind: 'postgres', name: 'p', replica: false }, { kind: 'postgres', name: 'r', replica: true }, { kind: 'appgw', name: 'g', replica: false }];
  assert.deepEqual(dependentOrder(act, 'pause').map((d) => d.name), ['g', 'p', 'r']);
  assert.deepEqual(dependentOrder(act, 'resume').map((d) => d.name), ['g', 'r', 'p']);
});

test('stampDependentsQuery names both types, the prefix and the stamp tag; an rg filter is added only when asked', () => {
  // Breaks if either resource type or the stamp-tag filter is dropped from the discovery query.
  const q = stampDependentsQuery();
  assert.match(q, /microsoft\.network\/applicationgateways/);
  assert.match(q, /microsoft\.dbforpostgresql\/flexibleservers/);
  assert.match(q, /startswith 'rg-csa-loom-health-'/);
  assert.match(q, /tags\['lhds-stamp'\]/);
  assert.doesNotMatch(q, /resourceGroup =~/);
  assert.match(stampDependentsQuery('rg-csa-loom-health-x'), /resourceGroup =~ 'rg-csa-loom-health-x'/);
});

test('setHold --ensure-running starts gateway and PostgreSQL BEFORE the AKS and fails when one is not verified up', async () => {
  // Breaks if the probe lanes bring up only the AKS (order would be [start:aks]) or ignore a dependency that stays down.
  const clock = fakeClock();
  const up = stamp({ aks: 'Stopped', gw: 'Stopped', pg: 'Stopped', pgr: 'Stopped' });
  const r1 = await setHold({ id: AKS, minutes: 60, ensureRunning: true }, { spawn: up.spawn, sleep: clock.sleep, now: clock.now });
  assert.equal(r1.ok, true, r1.lines.join('\n'));
  assert.deepEqual(up.w.order, ['start:gw', 'start:pgr', 'start:pg', 'start:aks']);
  assert.ok(up.w.tags[AKS][HOLD_TAG], 'the hold is on the AKS');
  const down = stamp({ aks: 'Stopped', gw: 'Stopped', pg: 'Stopped', pgr: 'Stopped', stuck: new Set([PG]) });
  const clock2 = fakeClock(); // ONE clock for sleep and now, or the budget never runs out
  const r2 = await setHold({ id: AKS, minutes: 60, ensureRunning: true }, { spawn: down.spawn, sleep: clock2.sleep, now: clock2.now });
  assert.equal(r2.ok, false);
  assert.ok(!down.w.order.includes('start:aks'));
});

test('an exempt (or production) stamp AKS leaves the gateway and PostgreSQL alone in BOTH directions', async () => {
  // Breaks if the held-AKS branch is removed: the dependents would be stopped/started under a cluster left as is.
  for (const [action, state] of [['pause', { aks: 'Running', gw: 'Running', pg: 'Ready', pgr: 'Ready' }], ['resume', { aks: 'Running', gw: 'Stopped', pg: 'Stopped', pgr: 'Stopped' }]]) {
    const s = stamp({ ...state, aksRows: [row(AKS, 'microsoft.containerservice/managedclusters', { ...STAMP, 'loom-estate-pause': 'exempt' })] });
    const r = await run(action, s);
    assert.equal(sends(s), 0, `${action}: no verb sent`);
    assert.equal(r.item('aks').outcome, 'held');
    assert.equal(r.item('appgw').outcome, 'held');
    assert.equal(r.ok, true);
  }
});

test('resume: a failed dependents read must NOT start the AKS (only the pause direction was covered before)', async () => {
  // Breaks if an unreadable gateway/PostgreSQL set is treated as "none": order would contain start:aks and ok would be true.
  const s = stamp({ aks: 'Stopped', gw: 'Stopped', pg: 'Stopped', pgr: 'Stopped', depGraphFails: true });
  const r = await run('resume', s);
  assert.deepEqual(s.w.order, [], 'nothing is started when the stamp dependents are not established');
  assert.equal(r.item('stamp-deps').outcome, 'failed');
  assert.equal(r.item('aks').outcome, 'failed');
  assert.match(r.item('aks').detail, /could not be discovered/);
  assert.equal(r.ok, false);
});

test('pause: a gateway and PostgreSQL with NO AKS row are left running and the output says why (mid-greenfield deploy)', async () => {
  // Breaks if dependents-only stamps are stopped on their own tags: order would be [stop:gw, stop:pg, stop:pgr].
  const s = stamp({ aksRows: [] });
  const r = await run('pause', s);
  assert.deepEqual(s.w.order, []);
  for (const n of ['agw-lhds-dev01', 'pg-lhds-dev01', 'pg-lhds-dev01-r1']) {
    const i = r.items.find((x) => x.name === n);
    assert.equal(i.outcome, 'held', n);
    assert.match(i.detail, /no stamp AKS was found/);
  }
  assert.equal(r.ok, true);
});

test('setHold --ensure-running prints "0 dependents found" when the read succeeds and returns nothing', async () => {
  // Breaks if the empty result is silent: the line would be absent from the output.
  const s = stamp({ aks: 'Stopped', depRows: [] });
  const clock = fakeClock();
  const r = await setHold({ id: AKS, minutes: 60, ensureRunning: true }, { spawn: s.spawn, sleep: clock.sleep, now: clock.now });
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.ok(r.lines.some((l) => /^0 stamp dependents found in rg-csa-loom-health-dev01-centralus/.test(l)), r.lines.join('\n'));
  assert.deepEqual(s.w.order, ['start:aks']);
});
