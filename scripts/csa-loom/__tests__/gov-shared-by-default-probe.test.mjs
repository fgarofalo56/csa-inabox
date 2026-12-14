// Unit tests for the pure assertion logic of gov-shared-by-default-probe.mjs.
// Per assertion-design.md each case names the input that breaks it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  poolHash, assertPoolsUnchanged, assertSharedPlacement, assertEventIsolation, classifyRunOutput, eventTag,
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
