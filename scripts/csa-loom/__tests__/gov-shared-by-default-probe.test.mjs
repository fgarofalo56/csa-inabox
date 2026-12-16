// Unit tests for the pure assertion logic of gov-shared-by-default-probe.mjs.
// Per assertion-design.md each case names the input that breaks it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  poolHash, assertPoolsUnchanged, assertSharedPlacement, assertEventIsolation, classifyRunOutput, eventTag, sourceSaveRequests, assertSourceNode, selectProbePools, poolsInWorkspace, workspaceNameOf,
} from '../gov-shared-by-default-probe.mjs';

const WS = 'ws-1';
const item = (id, over = {}) => ({
  id,
  state: { provisioning: { secondaryIds: { shared: 'true', eventHub: `loom-ws-${WS}`, eventHubNamespace: 'ns1', consumerGroups: JSON.stringify([`cg-${id}`]), ...over } } },
});
const ev = (tag, extra = {}) => ({ body: { tag }, ...extra });

test('poolHash ignores the three volatile keys and key order, but not a real property', () => {
  const base = { properties: { nodeSize: 'Small', sparkConfigProperties: { a: 1, b: 2 }, provisioningState: 'Succeeded', creationDate: 'x', lastSucceededTimestamp: 't1' } };
  const reordered = { properties: { sparkConfigProperties: { b: 2, a: 1 }, nodeSize: 'Small', provisioningState: 'Updating', creationDate: 'y', lastSucceededTimestamp: 't2' } };
  assert.equal(poolHash(base), poolHash(reordered), 'volatile keys / order must not change the hash');
  const withProp = { properties: { ...base.properties, sparkConfigProperties: { a: 1, b: 2, 'spark.loom.smoke5614': 'v' } } };
  assert.notEqual(poolHash(base), poolHash(withProp), 'a leaked Spark property must change the hash');
});

test('assertPoolsUnchanged: equal passes; a changed hash, a vanished pool and an empty snapshot all fail', () => {
  assert.deepEqual(assertPoolsUnchanged({ p1: 'aaaaaaaaaaaaaa' }, { p1: 'aaaaaaaaaaaaaa' }), []);
  const changed = assertPoolsUnchanged({ p1: 'aaaaaaaaaaaaaa' }, { p1: 'bbbbbbbbbbbbbb' });
  assert.equal(changed.length, 1);
  assert.match(changed[0], /spec changed/);
  assert.match(assertPoolsUnchanged({ p1: 'a' }, {})[0], /disappeared/);
  assert.match(assertPoolsUnchanged({}, {})[0], /not established/, 'zero pools must not read as unchanged');
});

test('assertSharedPlacement: two items on one shared hub with distinct groups pass', () => {
  assert.deepEqual(assertSharedPlacement([item('a'), item('b')], WS).problems, []);
});

test('assertSharedPlacement fails on a dedicated item, a different hub, a shared consumer group, and a wrong hub name', () => {
  assert.ok(assertSharedPlacement([item('a'), item('b', { shared: 'false' })], WS).problems.some((p) => /shared is 'false'/.test(p)));
  assert.ok(assertSharedPlacement([item('a'), item('b', { eventHub: 'loom-ws-other' })], WS).problems.some((p) => /different hubs/.test(p)));
  assert.ok(assertSharedPlacement([item('a'), item('b', { consumerGroups: JSON.stringify(['cg-a']) })], WS).problems.some((p) => /claimed by items/.test(p)));
  assert.ok(assertSharedPlacement([item('a', { eventHub: 'x' }), item('b', { eventHub: 'x' })], WS).problems.some((p) => /is not 'loom-ws-ws-1'/.test(p)));
  assert.ok(assertSharedPlacement([item('a')], WS).problems.some((p) => /at least 2/.test(p)));
});

test('assertEventIsolation passes when each item sees exactly its own two events', () => {
  const r = assertEventIsolation([
    { id: 'a', tag: 'ta', expected: 2, events: [ev('ta'), ev('ta')] },
    { id: 'b', tag: 'tb', expected: 2, events: [ev('tb'), ev('tb')] },
  ]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.counts, { a: 2, b: 2 });
});

test('assertEventIsolation fails on a cross-item leak (item a also sees tb) even with its own count right', () => {
  const r = assertEventIsolation([
    { id: 'a', tag: 'ta', expected: 2, events: [ev('ta'), ev('ta'), ev('tb')] },
    { id: 'b', tag: 'tb', expected: 2, events: [ev('tb'), ev('tb')] },
  ]);
  assert.ok(r.problems.some((p) => /item a: LEAK/.test(p)), `expected a LEAK for item a, got ${JSON.stringify(r.problems)}`);
});

test('assertEventIsolation fails on loss, duplication, a foreign loomItemId stamp, and a string body leak', () => {
  assert.ok(assertEventIsolation([{ id: 'a', tag: 'ta', expected: 2, events: [ev('ta')] }]).problems.some((p) => /sees 1 of its own/.test(p)));
  assert.ok(assertEventIsolation([{ id: 'a', tag: 'ta', expected: 2, events: [ev('ta'), ev('ta'), ev('ta')] }]).problems.some((p) => /sees 3 of its own/.test(p)));
  assert.ok(assertEventIsolation([{ id: 'a', tag: 'ta', expected: 1, events: [ev('ta', { properties: { loomItemId: 'b' } })] }]).problems.some((p) => /stamped for another item/.test(p)));
  assert.equal(eventTag({ body: JSON.stringify({ tag: 'tb' }) }), 'tb');
  assert.ok(assertEventIsolation([{ id: 'a', tag: 'ta', expected: 1, events: [ev('ta'), { body: JSON.stringify({ tag: 'tb' }) }] }]).problems.some((p) => /LEAK/.test(p)));
});

test('classifyRunOutput: pass only on the exact unique marker; MISSING, error, ok:false fail; no output is pending', () => {
  const U = 'u123';
  assert.equal(classifyRunOutput({ ok: true, output: { status: 'ok', textPlain: 'SBD5614=u123\n' } }, U).verdict, 'pass');
  assert.equal(classifyRunOutput({ ok: true, output: { status: 'ok', textPlain: 'SBD5614=MISSING' } }, U).verdict, 'fail');
  assert.equal(classifyRunOutput({ ok: true, output: { status: 'ok', textPlain: 'SBD5614=u999' } }, U).verdict, 'fail', 'a different value is not a pass');
  assert.equal(classifyRunOutput({ ok: true, output: { status: 'error', ename: 'X', evalue: 'y' } }, U).verdict, 'fail');
  assert.equal(classifyRunOutput({ ok: false, error: 'dead' }, U).verdict, 'fail');
  assert.equal(classifyRunOutput({ ok: true, status: 'running' }, U).verdict, 'pending');
});

// ---- topology save before send (#5614, run 49450076666: 404 source_not_found) ----
const savedItem = (id, over = {}) => ({
  id,
  state: { sources: [{ kind: 'custom-app', name: 'probe-source', consumerGroup: `cg-${id}`, provisionedEndpoint: { entityPath: `loom-ws-${WS}`, userProperties: { loomItemId: id } }, ...over }] },
});

test("sourceSaveRequests: PUT the custom-app topology (sources + source) then POST /source for node 0, with the item's own group", () => {
  const [put, post] = sourceSaveRequests('a', 'cg-a');
  assert.equal(put.method, 'PUT');
  assert.equal(put.path, '/api/items/eventstream/a');
  const node = { kind: 'custom-app', name: 'probe-source', consumerGroup: 'cg-a' };
  assert.deepEqual(put.body, { config: { sources: [node], source: node } });
  assert.equal(post.method, 'POST');
  assert.equal(post.path, '/api/items/eventstream/a/source');
  assert.equal(post.body.nodeIdx, 0);
  assert.equal(post.body.kind, 'custom-app');
  assert.equal(post.body.config.consumerGroup, 'cg-a', 'a stream saved with $Default would read the wrong group');
});

test('assertSourceNode: passes the provisioned shared-hub node; a fresh item (no sources) fails', () => {
  assert.deepEqual(assertSourceNode(savedItem('a'), WS, 'cg-a').problems, []);
  const fresh = assertSourceNode({ id: 'a', state: {} }, WS, 'cg-a');
  assert.ok(fresh.problems.some((p) => /no source node saved/.test(p)), `got ${JSON.stringify(fresh.problems)}`);
});

test('assertSourceNode fails on a different hub, $Default group, unprovisioned endpoint, wrong kind and a foreign stamp', () => {
  const bad = (over) => assertSourceNode(savedItem('a', over), WS, 'cg-a').problems.join('|');
  assert.match(bad({ provisionedEndpoint: { entityPath: 'loom-ws-other', userProperties: { loomItemId: 'a' } } }), /expected the shared 'loom-ws-ws-1'/);
  assert.match(bad({ consumerGroup: '$Default' }), /own 'cg-a'/);
  assert.match(bad({ provisionedEndpoint: undefined }), /resolves to hub 'undefined'/);
  assert.match(bad({ kind: 'eventhub' }), /expected 'custom-app'/);
  assert.match(bad({ provisionedEndpoint: { entityPath: `loom-ws-${WS}`, userProperties: { loomItemId: 'b' } } }), /loomItemId stamp is 'b'/);
});

test('probe() saves + reads back the source node BEFORE the first POST /events (wiring, source-order)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../gov-shared-by-default-probe.mjs', import.meta.url), 'utf-8');
  const body = src.slice(src.indexOf('async function probe()'));
  const save = body.indexOf('sourceSaveRequests(ids[i]');
  const check = body.indexOf('assertSourceNode(back');
  const send = body.indexOf("call('POST', `/api/items/eventstream/${ids[i]}/events`");
  assert.ok(save > 0 && check > save && send > check, `order must be save(${save}) < read-back(${check}) < send(${send}), all present`);
});

// ---- pool scoping to the console's Synapse workspace (#5614) ----
const pid = (w, n) => ({ id: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.Synapse/workspaces/${w}/bigdatapools/${n}`, name: n });
const GCCH_ROWS = [pid('syn-dev', 'devsparkpool'), pid('syn-loom--usgovvirginia', 'loompool'), pid('syn-loom--usgovvirginia', 'zeta')];

test('selectProbePools: a pool in ANOTHER workspace is ignored even though it sorts first (devsparkpool < loompool)', () => {
  const r = selectProbePools(GCCH_ROWS, 'syn-loom--usgovvirginia', '');
  assert.deepEqual(r.pools, ['loompool', 'zeta']);
  assert.equal(r.runPool, 'loompool', 'would be devsparkpool if the workspace filter were missing');
  assert.match(r.rule, /alphabetically-first/);
});

test('selectProbePools: the console-configured pool wins over alphabetical order, exactly or by prefix', () => {
  assert.equal(selectProbePools(GCCH_ROWS, 'SYN-LOOM--usgovvirginia', 'zeta').runPool, 'zeta');
  const rows = [pid('w', 'loompool2'), pid('w', 'aaa')];
  const r = selectProbePools(rows, 'https://w.dev.azuresynapse.usgovcloudapi.net', 'loompool');
  assert.equal(r.runPool, 'loompool2', 'prefix resolution like spark-pool-resolver (loompool -> loompool2)');
  assert.match(r.rule, /prefix/);
});

test('selectProbePools fails closed: empty workspace, no pool in workspace, hint absent from workspace, ambiguous hint', () => {
  assert.match(selectProbePools(GCCH_ROWS, '', '').problems[0], /LOOM_SYNAPSE_WORKSPACE is empty/);
  assert.match(selectProbePools(GCCH_ROWS, 'syn-other', '').problems[0], /no Spark pool was found/);
  assert.match(selectProbePools(GCCH_ROWS, 'syn-loom--usgovvirginia', 'devsparkpool').problems[0], /not among the pools/, 'a pool that exists only OUTSIDE the workspace must not be accepted');
  assert.match(selectProbePools([pid('w', 'lp1'), pid('w', 'lp2')], 'w', 'lp').problems[0], /matches 2 pools/);
});

test('poolsInWorkspace / workspaceNameOf: only the console workspace rows survive (snapshot scope)', () => {
  assert.deepEqual(poolsInWorkspace(GCCH_ROWS, 'syn-loom--usgovvirginia').map((r) => r.name), ['loompool', 'zeta']);
  assert.deepEqual(poolsInWorkspace(GCCH_ROWS, ''), [], 'empty workspace selects nothing, never everything');
  assert.equal(workspaceNameOf('https://Syn-X.dev.azuresynapse.usgovcloudapi.net/'), 'syn-x');
});
