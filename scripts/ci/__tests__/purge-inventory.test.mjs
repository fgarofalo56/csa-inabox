#!/usr/bin/env node
/**
 * #5611 / #5615 - the purge's reads: the dry-run preview and the "backends
 * without a live item" report. Each test names the input that breaks it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  backendsWithoutLiveItem, isWorkspaceHub, listArm, main, previewLines, sharedHubBase, workspaceBackends,
} from '../../csa-loom/purge-inventory.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WS = '11111111-aaaa-bbbb-cccc-000000000001';
const ES = 'eeeeeeee-1111-2222-3333-444444444444';
const NOW = Date.parse('2026-12-10T00:00:00Z');

const es = (over = {}) => ({ id: ES, workspaceId: WS, itemType: 'eventstream', state: {}, ...over });
const ok = (rows) => ({ ok: true, rows });
const arm = (over = {}) => ({ asa: ok([]), logic: ok([]), hubs: ok([]), subscriptions: 2, ...over });
const job = (name, tags) => ({ name, resourceGroup: 'rg', tags });

test('workflow installs no package: the runner python3 has no pip (input: the pip step restored)', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/loom-uat-purge.yml'), 'utf8');
  assert.doesNotMatch(wf, /\bpip3? install\b/);
  const sh = fs.readFileSync(path.join(ROOT, 'scripts/csa-loom/purge-test-workspaces.sh'), 'utf8');
  assert.doesNotMatch(sh, /azure\.cosmos|azure\.identity/);
  assert.match(sh, /purge-inventory\.mjs" snapshot/);
});

test('workflow: the orphan report is its own step after the purge (input: folded into the purge step)', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/loom-uat-purge.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(wf.indexOf('purge-inventory.mjs orphans') > wf.indexOf('- name: Purge\n'));
  const sh = fs.readFileSync(path.join(ROOT, 'scripts/csa-loom/purge-test-workspaces.sh'), 'utf8');
  assert.doesNotMatch(sh, /purge-inventory\.mjs" orphans/);
});

test('hub matching is exact per workspace (input: prefix match, so ws "abc" claims "loom-ws-abcd")', () => {
  assert.equal(sharedHubBase(WS), `loom-ws-${WS}`);
  for (const n of [`loom-ws-${WS}`, `loom-ws-${WS}-2`, `loom-ws-${WS}-out`]) assert.equal(isWorkspaceHub(n, WS), true, n);
  assert.equal(isWorkspaceHub('loom-ws-abcd', 'abc'), false);
  assert.equal(isWorkspaceHub('loom-ws-abc-1', 'abc'), false);
});

test('preview: derived ASA job counts only with this item tag (input: match on name alone)', () => {
  const name = 'asa-loom-eeeeeeee';
  const mine = workspaceBackends(WS, [es()], arm({ asa: ok([job(name, { loomItemId: ES })]) }));
  assert.deepEqual(mine.asaJobs, [name]);
  const foreign = workspaceBackends(WS, [es()], arm({ asa: ok([job(name, { loomItemId: 'other' })]) }));
  assert.deepEqual(foreign.asaJobs, []);
});

test('preview: unlisted kinds read UNKNOWN, never none (input: treat a failed listing as [])', () => {
  const bad = { ok: false, rows: [], error: 'boom' };
  const b = workspaceBackends(WS, [es()], arm({ asa: bad, hubs: bad }));
  assert.match(b.asaJobs[0], /^UNKNOWN/);
  assert.match(b.eventHubs[0], /^UNKNOWN/);
});

test('preview: recorded dedicated hub and shared hub are removed, logic apps retained', () => {
  const items = [
    es({ state: { provisioning: { secondaryIds: { eventHub: 'uat-hub', asaJobName: 'asa-x' } } } }),
    { id: 'l1', workspaceId: WS, itemType: 'logic-app', state: { logicAppName: 'uat-logic-app-1' } },
  ];
  const [line] = previewLines({
    ids: [WS], items, now: NOW, automationOid: 'OID-1',
    workspaces: [{ id: WS, name: 'uat-a', tenantId: 'oid-1', createdAt: '2026-12-01T00:00:00Z' }],
    arm: arm({ hubs: ok([{ namespace: 'ns', name: `loom-ws-${WS}` }]) }),
  });
  assert.equal(line, `  uat-a  id=${WS}  age=9d  owned-by-purge-identity=yes  event-hubs=uat-hub,ns/loom-ws-${WS}  asa-jobs=asa-x  logic-apps-retained=uat-logic-app-1`);
  assert.doesNotMatch(line, /oid-1/i, 'no object id of a user in a public log');
});

test('preview: a hub another workspace also records is not listed as removed (input: drop the shared check)', () => {
  const rec = { provisioning: { secondaryIds: { eventHub: 'h1' } } };
  const b = workspaceBackends(WS, [es({ state: rec }), es({ id: 'e2', workspaceId: 'w2', state: rec })], arm());
  assert.deepEqual(b.eventHubs, []);
});

test('orphans: only backends with no live tag, name or workspace are reported', () => {
  const [asa, logic, hubs] = backendsWithoutLiveItem({
    items: [es(), { id: 'l1', workspaceId: WS, itemType: 'logic-app', state: { logicAppName: 'uat-logic-app-live' } }],
    workspaces: [{ id: WS }],
    arm: arm({
      asa: ok([job('asa-loom-tagged', { loomItemId: ES }), job('asa-loom-eeeeeeee'), job('asa-loom-gone', { loomItemId: 'dead' }), job('customer-job')]),
      logic: ok([job('uat-logic-app-live'), job('uat-logic-app-gone')]),
      hubs: ok([{ namespace: 'ns', name: `loom-ws-${WS}-2` }, { namespace: 'ns', name: 'loom-ws-dead' }, { namespace: 'ns', name: 'orders' }]),
    }),
  });
  assert.deepEqual([asa.total, asa.gone.map((g) => g.split(':')[0])], [3, ['rg/asa-loom-gone']]);
  assert.deepEqual([logic.total, logic.gone.map((g) => g.split(':')[0])], [2, ['rg/uat-logic-app-gone']]);
  assert.deepEqual([hubs.total, hubs.gone.map((g) => g.split(':')[0])], [2, ['ns/loom-ws-dead']]);
});

/** az fake: two subscriptions; `failOn` makes any call containing that word throw. */
const fakeAz = (failOn) => (args) => {
  const line = args.join(' ');
  if (failOn && line.includes(failOn)) throw new Error('AuthorizationFailed');
  if (line.startsWith('account list')) return '["s1","s2"]';
  if (line.startsWith('eventhubs namespace list')) return '[{"name":"ns","resourceGroup":"rg"}]';
  if (line.startsWith('eventhubs eventhub list')) return '["loom-ws-dead"]';
  return '[]';
};

test('one failed ARM listing makes that kind unknown, the others still read (input: swallow to [])', () => {
  const r = listArm(fakeAz('StreamAnalytics'));
  assert.equal(r.asa.ok, false);
  assert.equal(r.logic.ok, true);
  assert.equal(r.hubs.rows.length, 2);
  assert.throws(() => listArm(fakeAz('account list')), /az account list FAILED/);
});

const cosmos = ({ fail, items = [es()] } = {}) => async (container) => {
  if (container === fail) throw new Error('HTTP 403');
  return container === 'items' ? items : [{ id: WS, name: 'uat-a', tenantId: 't', createdAt: '2026-12-01T00:00:00Z' }];
};
async function run(cmd, opts, extra = []) {
  const out = [];
  const rc = await main([cmd, ...extra], { env: {}, az: fakeAz(opts.failAz), query: cosmos(opts), log: (l) => out.push(l), now: NOW });
  return { rc, text: out.join('\n') };
}

test('orphans: a failed or empty Cosmos read reports nothing as gone (input: failed read treated as empty)', async () => {
  for (const opts of [{ fail: 'items' }, { fail: 'workspaces' }, { items: [] }]) {
    const r = await run('orphans', opts);
    assert.equal(r.rc, 1, JSON.stringify(opts));
    assert.match(r.text, /ABORTED/);
    assert.doesNotMatch(r.text, /loom-ws-dead/);
  }
  const good = await run('orphans', {});
  assert.equal(good.rc, 0, good.text);
  assert.match(good.text, /ns\/loom-ws-dead/);
});

test('script end to end: selects from the snapshot, previews, fails a dry-run whose preview failed (input: exit 0 anyway)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-sh-'));
  const ws = JSON.stringify([
    { id: 'w1', name: 'uat-old', createdAt: '2020-01-01T00:00:00Z' },
    { id: 'w2', name: 'sales', createdAt: '2020-01-01T00:00:00Z' },
  ]);
  // A `node` stand-in: writes the snapshot, echoes the ids it was given to preview.
  const stub = [
    '#!/usr/bin/env bash',
    'shift; cmd="$1"; shift',
    'while [[ $# -gt 0 ]]; do [[ "$1" == "--out" ]] && OUT="$2"; [[ "$1" == "--ids-file" ]] && IDS="$2"; shift 2; done',
    `if [[ "$cmd" == "snapshot" ]]; then echo '${ws}' > "$OUT"; exit 0; fi`,
    'for id in $(tr -d "\\r" < "$IDS"); do echo "  previewed id=$id"; done',
    'exit "$PREVIEW_EXIT"',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'node'), `${stub}\n`, { mode: 0o755 });
  const sh = path.join(ROOT, 'scripts/csa-loom/purge-test-workspaces.sh');
  const go = (previewExit) => spawnSync('bash',
    ['-c', 'PATH="$(cd "$1" && pwd):$PATH" exec bash "$2" --cosmos-endpoint https://x.invalid', '_', dir, sh],
    { encoding: 'utf8', env: { ...process.env, PREVIEW_EXIT: previewExit } });
  const good = go('0');
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /Selected for purge\s+: 1\b/);
  assert.match(good.stdout, /previewed id=w1/);
  assert.doesNotMatch(good.stdout, /id=w2/);
  assert.equal(go('1').status, 1);
});

test('preview: exit is non-zero when a kind could not be listed (input: return 0 regardless)', async () => {
  const ids = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'purge-')), 'ids');
  fs.writeFileSync(ids, `${WS}\n`);
  assert.equal((await run('preview', {}, ['--ids-file', ids])).rc, 0);
  const bad = await run('preview', { failAz: 'eventhubs namespace' }, ['--ids-file', ids]);
  assert.equal(bad.rc, 1);
  assert.match(bad.text, /event-hubs=UNKNOWN/);
});
