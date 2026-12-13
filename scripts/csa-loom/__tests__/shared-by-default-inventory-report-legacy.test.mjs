/**
 * shared-by-default-inventory.sh --report-legacy (#5614): the REAL script runs
 * under bash with a fake `az` that serves canned ARM JSON (or a failure).
 *
 * What breaks each assertion (assertion-design.md):
 *   (i)   a per-item hub is listed and a `loom-ws-` hub is not: breaks if the
 *         hub class filter lists workspace hubs, or lists nothing.
 *   (ii)  a Stopped Loom cluster is reported "unread" and is not counted as 0
 *         databases: breaks if a failed database list folds into an empty one.
 *   (iii) a failed subscription-level namespace/cluster list gives null counts
 *         and UNREAD text, never "0 ...; unread: 0" (the pre-fix false zero).
 *   (iv)  a non-Loom (customer) cluster's databases are never listed and are
 *         counted "not Loom, skipped": breaks if the Loom-cluster filter is gone.
 *
 * Run: node --test scripts/csa-loom/__tests__/shared-by-default-inventory-report-legacy.test.mjs
 * INVENTORY_SCRIPT=<path> runs the same cases against another copy (the sandbox
 * RED check against the pre-fix script).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = process.env.INVENTORY_SCRIPT
  || path.resolve(import.meta.dirname, '..', 'shared-by-default-inventory.sh');

const NS_ID = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.EventHub/namespaces/evhns-loom-a';
const clId = (n) => `/subscriptions/s/resourceGroups/rg/providers/Microsoft.Kusto/clusters/${n}`;

const FAKE_AZ = `#!/usr/bin/env bash
case "$1 $2" in
  "account show") echo '{"id":"sub-0001","name":"Test Sub"}'; exit 0;;
  "cloud show") echo '"https://management.azure.com/"'; exit 0;;
esac
url=""; while [ $# -gt 0 ]; do [ "$1" = "--url" ] && url="$2"; shift; done
serve() { # serve <key>
  if [ -f "$FAKE_DIR/$1.fail" ]; then cat "$FAKE_DIR/$1.fail" >&2; exit 1; fi
  cat "$FAKE_DIR/$1.json"
}
case "$url" in
  *Microsoft.EventHub/namespaces\\?*) serve ns;;
  */eventhubs\\?*) serve hubs;;
  */consumergroups*) serve cg;;
  *Microsoft.Kusto/clusters\\?*) serve clusters;;
  */clusters/*/databases*) n="\${url#*/clusters/}"; n="\${n%%/*}"; serve "db-$n";;
  *Microsoft.Synapse*) echo '{"value":[]}';;
  *) echo "unexpected $url" >&2; exit 1;;
esac
`;

/** files: { 'ns.json': obj, 'clusters.fail': 'text', ... } */
function run(files, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-legacy-'));
  try {
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
    }
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'az'), FAKE_AZ, { mode: 0o755 });
    const r = spawnSync('bash', [SCRIPT, '--subscription', 'x', '--report-legacy', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_DIR: dir.replace(/\\/g, '/') },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ns = { ns: { value: [{ id: NS_ID, name: 'evhns-loom-a', sku: { tier: 'Standard' } }] } };
const hubs = (...names) => ({ hubs: { value: names.map((name) => ({ name })) }, cg: { value: [{ name: '$Default' }] } });
const clusters = (...cs) => ({ clusters: { value: cs.map(([name, state]) => ({ id: clId(name), name, properties: { state } })) } });
const dbs = (cluster, ...names) => ({ [`db-${cluster}.json`]: { value: names.map((n) => ({ name: `${cluster}/${n}` })) } });
const flat = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.includes('.') ? k : `${k}.json`, v]));

const section = (out) => out.slice(out.indexOf('== PER-ITEM backing'));

test('(i) a per-item hub is a candidate; a loom-ws- hub and platform hubs are not', () => {
  const r = run(flat({ ...ns, ...hubs('es-foo', 'es-foo-out', 'loom-ws-abc', 'loom-telemetry'), ...clusters() }));
  const s = section(r.out);
  assert.match(s, /eventstream hub {2}evhns-loom-a\/es-foo {2}\[transport\]/);
  assert.match(s, /eventstream hub {2}evhns-loom-a\/es-foo-out {2}\[sink \(-out\)\]/);
  assert.doesNotMatch(s, /loom-ws-abc|loom-telemetry/);
  assert.match(s, /counts: 2 eventstream hubs \(1 transport, 1 -out\)/);
  assert.match(s, /require an operator-approved list/);
});

test('(ii) a Stopped Loom cluster is unread, not zero databases', () => {
  const r = run({
    ...flat({ ...ns, ...hubs(), ...clusters(['adx-csa-loom-aa', 'Stopped']) }),
    'db-adx-csa-loom-aa.fail': "Cannot fetch databases while resource is in state 'Stopped'",
  });
  const s = section(r.out);
  assert.match(s, /ADX databases on cluster adx-csa-loom-aa \(state Stopped\): unread/);
  assert.match(s, /unread: 0 namespace\(s\), 1 ADX cluster\(s\)/);
  assert.equal(r.code, 4);
});

test('(iii) a failed namespace list and a failed cluster list give UNREAD, never a zero count', () => {
  const r = run({ 'ns.fail': 'AuthorizationFailed on namespaces', 'clusters.fail': 'AuthorizationFailed on clusters' });
  const s = section(r.out);
  assert.match(s, /eventstream hubs: UNREAD \(AuthorizationFailed on namespaces/);
  assert.match(s, /ADX databases: UNREAD \(AuthorizationFailed on clusters/);
  assert.match(s, /counts: eventstream hubs UNREAD, ADX databases UNREAD; unread: UNREAD namespace\(s\), UNREAD ADX cluster\(s\)/);
  assert.doesNotMatch(s, /counts: 0 eventstream hubs/);
  assert.doesNotMatch(s, /0 ADX databases/);
});

test('(iii-json) the JSON counts are null (not 0) when the lists failed', () => {
  const r = run({ 'ns.fail': 'boom', 'clusters.fail': 'boom' }, ['--json']);
  const j = JSON.parse(r.out);
  assert.equal(j.legacy.counts.eventstreamHubs, null);
  assert.equal(j.legacy.counts.adxDatabases, null);
});

test('(iv) a customer (non-Loom) cluster\'s databases are never listed, and it is counted as skipped', () => {
  const r = run(flat({
    ...ns, ...hubs(),
    ...clusters(['adx-csa-loom-aa', 'Running'], ['customer-analytics', 'Running']),
    ...dbs('adx-csa-loom-aa', 'loomdb_default', 'loomws_aaaa', 'kql_foo'),
    ...dbs('customer-analytics', 'sales_db', 'finance_db'),
  }));
  const s = section(r.out);
  assert.match(s, /ADX database {5}adx-csa-loom-aa\/kql_foo/);
  assert.doesNotMatch(s, /sales_db|finance_db|customer-analytics/);
  assert.doesNotMatch(s, /loomws_aaaa|loomdb_default/);
  assert.match(s, /1 ADX databases;.*1 ADX cluster\(s\) not Loom, skipped/);
});

test('(iv-flag) --loom-adx-cluster opts an explicitly named Loom cluster in', () => {
  const r = run(flat({
    ...ns, ...hubs(), ...clusters(['my-loom-adx', 'Running']), ...dbs('my-loom-adx', 'kql_foo'),
  }), ['--loom-adx-cluster', 'my-loom-adx']);
  assert.match(section(r.out), /ADX database {5}my-loom-adx\/kql_foo/);
});
