/**
 * orphan-delete-approved self-test (#5615 delete half). Every test names the
 * input that breaks it (assertion-design.md). Nothing here touches Azure: az and
 * Cosmos are injected fakes over a mutable `world`.
 *  - count: artifact has 3 asa orphans, expected_counts says 2 (and says 4).
 *  - confirm: DELETE-<id> with one char off / a different run id.
 *  - storage: population `uat-storage-accounts` must never be deleted.
 *  - stale: a row orphan in the artifact whose item now exists in live Cosmos.
 *  - failed re-verify: the live ARM listing no longer has the row / new resourceId.
 *  - empty cosmos: 0 items.
 *  - survivor: az reports success for a delete that did not remove the resource.
 * Run: node --test scripts/ci/__tests__/orphan-delete-approved.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  sha256Hex, validateRunMeta, validateRunFile, parseInputs, selectApproved, deleteOne, deleteArgs, run, main, ALLOWED_POPULATIONS,
} from '../../csa-loom/orphan-delete-approved.mjs';
import { Abort } from '../../csa-loom/orphan-classify.mjs';

const SUB = '00000000-0000-0000-0000-0000000000aa';
const rid = (type, name) => `/subscriptions/${SUB}/resourceGroups/rg-x/providers/${type}/${name}`;
const asaId = (n) => rid('Microsoft.StreamAnalytics/streamingjobs', n);
const logicId = (n) => rid('Microsoft.Logic/workflows', n);
const appId = (n) => rid('Microsoft.App/containerApps', n);
const NOW = Date.parse('2026-12-03T00:00:00Z');
const ES_LIVE = 'aaaaaaaa-1111-4111-8111-111111111111';

const arow = (population, name, resourceId, cls = 'orphan') => ({ population, name, class: cls, evidence: 'e', resourceId, resourceGroup: 'rg-x' });
const baseRows = () => [
  arow('asa-jobs', 'asa-loom-orph0001', asaId('asa-loom-orph0001')),
  arow('asa-jobs', 'asa-loom-orph0002', asaId('asa-loom-orph0002')),
  arow('asa-jobs', 'asa-loom-aaaaaaaa', asaId('asa-loom-aaaaaaaa'), 'live'),
  arow('uat-logic-apps', 'uat-logic-app-old1', logicId('uat-logic-app-old1')),
  arow('loom-app-containers', 'app-orph', appId('app-orph')),
  arow('uat-storage-accounts', 'sauatk6mvh5sm6z7do', rid('Microsoft.Storage/storageAccounts', 'sauatk6mvh5sm6z7do')),
];

function makeWorld() {
  return {
    asa: [{ name: 'asa-loom-orph0001', id: asaId('asa-loom-orph0001') }, { name: 'asa-loom-orph0002', id: asaId('asa-loom-orph0002') }, { name: 'asa-loom-aaaaaaaa', id: asaId('asa-loom-aaaaaaaa') }],
    logic: [{ name: 'uat-logic-app-old1', id: logicId('uat-logic-app-old1') }],
    apps: [{ name: 'app-orph', id: appId('app-orph'), tags: { 'csa-loom': 'loom-app-runtime' }, images: ['acr.azurecr.io/loom-app-zzzzzzzz:v1'] }],
    storage: [{ name: 'sauatk6mvh5sm6z7do', id: rid('Microsoft.Storage/storageAccounts', 'sauatk6mvh5sm6z7do') }],
    items: [{ id: ES_LIVE, workspaceId: 'w1', itemType: 'eventstream', state: {} }],
    workspaces: [{ id: 'w1', name: 'Real', createdAt: '2026-01-01T00:00:00Z' }],
    deleteCalls: [],
    deleteBehavior: (args, w) => { // default: really delete
      const id = args[args.indexOf('--ids') + 1].toLowerCase();
      for (const k of ['asa', 'logic', 'apps', 'storage']) w[k] = w[k].filter((r) => r.id.toLowerCase() !== id);
    },
  };
}
const fakeAz = (w) => (args) => {
  const a = args.join(' ');
  if (a.includes('Microsoft.StreamAnalytics/streamingjobs')) return JSON.stringify(w.asa);
  if (a.includes('Microsoft.Logic/workflows')) return JSON.stringify(w.logic);
  if (a.startsWith('storage account list')) return JSON.stringify(w.storage);
  if (a.startsWith('containerapp job list')) return '[]';
  if (a.startsWith('containerapp list')) return JSON.stringify(w.apps);
  throw new Error(`unexpected az read: ${a}`);
};
const fakeAzAsync = (w) => async (args) => { w.deleteCalls.push(args); w.deleteBehavior(args, w); return ''; };
const cosmos = (w) => async () => ({ items: w.items, workspaces: w.workspaces, cosmosAccount: 'cosmos-loom-test' });
const io = (w, extra = {}) => ({ az: fakeAz(w), azAsync: fakeAzAsync(w), cosmosQuery: cosmos(w), now: NOW, sleep: async () => {}, ...extra });

function mkEnv(rows, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'odel-'));
  const body = JSON.stringify({ meta: { subs: over.META_SUBS ?? [SUB] }, summaries: [], rows });
  writeFileSync(join(dir, 'orphan-classification.json'), body);
  writeFileSync(join(dir, 'run-meta.json'), JSON.stringify({ ...GOOD_META, ...(over.META ?? {}) }));
  const sha = sha256Hex(Buffer.from(body));
  delete over.META; delete over.META_SUBS;
  return {
    ARTIFACT_SHA256: sha, RUN_META_FILE: join(dir, 'run-meta.json'),
    CLASSIFIER_RUN_ID: '47045562938', CONFIRM: `DELETE-47045562938-${sha.slice(0, 12)}`,
    POPULATIONS: 'asa-jobs,uat-logic-apps,loom-app-containers',
    EXPECTED_COUNTS: 'asa-jobs=2,uat-logic-apps=1,loom-app-containers=1',
    ARTIFACT_DIR: dir, LOOM_SUBSCRIPTIONS: SUB, OUT_DIR: join(dir, 'out'), ...over,
  };
}
const GOOD_META = { path: '.github/workflows/orphan-classify-commercial.yml', conclusion: 'success', head_branch: 'main', event: 'workflow_dispatch' };
const go = (env, w, extra = {}) => run({ env, ...io(w, extra) });

test('happy path: exactly the 4 approved orphans deleted, storage and live untouched', async () => {
  const w = makeWorld();
  const r = await go(mkEnv(baseRows()), w);
  assert.deepEqual(r.counts, { selected: 4, deleted: 4, skipped: 0, failed: 0, stillPresent: 0 });
  assert.equal(w.deleteCalls.length, 4);
  const ids = w.deleteCalls.map((c) => c[c.indexOf('--ids') + 1]);
  assert.ok(!ids.some((i) => /storageaccounts/i.test(i)), 'storage must never be deleted');
  assert.ok(!ids.includes(asaId('asa-loom-aaaaaaaa')), 'the live job must never be deleted');
  assert.deepEqual(w.deleteCalls.find((c) => c[0] === 'containerapp'), ['containerapp', 'delete', '--ids', appId('app-orph'), '--yes']);
});

test('count mismatch aborts before any delete (3 orphans vs expected 2, and 2 vs expected 4)', async () => {
  const w = makeWorld();
  const rows = [...baseRows(), arow('asa-jobs', 'asa-loom-orph0003', asaId('asa-loom-orph0003'))];
  await assert.rejects(go(mkEnv(rows), w), (e) => e instanceof Abort && /asa-jobs: artifact has 3 orphan rows but expected_counts says 2/.test(e.message));
  await assert.rejects(go(mkEnv(baseRows(), { EXPECTED_COUNTS: 'asa-jobs=4,uat-logic-apps=1,loom-app-containers=1' }), w), (e) => e instanceof Abort && /has 2 orphan rows but expected_counts says 4/.test(e.message));
  assert.equal(w.deleteCalls.length, 0);
});

test('wrong confirm aborts (one char off, case, trailing space, empty)', async () => {
  const w = makeWorld();
  const sha = sha256Hex(Buffer.from(JSON.stringify({ meta: { subs: [SUB] }, summaries: [], rows: baseRows() })));
  const good = `DELETE-47045562938-${sha.slice(0, 12)}`;
  // 'DELETE-47045562938' is the OLD run-id-only form: without the sha prefix it must be refused.
  for (const c of ['DELETE-47045562938', `DELETE-47045562939-${sha.slice(0, 12)}`, good.replace('DELETE', 'delete'), `${good} `, `DELETE-47045562938-${sha.slice(0, 11)}${sha[11] === '0' ? '1' : '0'}`, '']) {
    await assert.rejects(go(mkEnv(baseRows(), { CONFIRM: c }), w), (e) => e instanceof Abort && /confirm does not equal "DELETE-47045562938-[0-9a-f]{12}"/.test(e.message), JSON.stringify(c));
  }
  assert.equal(w.deleteCalls.length, 0);
});

test('storage population is refused, as input and by the allow-list literal', async () => {
  const w = makeWorld();
  await assert.rejects(go(mkEnv(baseRows(), { POPULATIONS: 'asa-jobs,uat-storage-accounts', EXPECTED_COUNTS: 'asa-jobs=2,uat-storage-accounts=1' }), w), (e) => e instanceof Abort && /uat-storage-accounts" is REFUSED/.test(e.message));
  for (const p of ['workspaces', 'one-off-jobs', 'bogus']) {
    assert.throws(() => parseInputs({ ...mkEnv(baseRows()), POPULATIONS: p, EXPECTED_COUNTS: `${p}=1` }), Abort, p);
  }
  assert.deepEqual(ALLOWED_POPULATIONS, ['asa-jobs', 'uat-logic-apps', 'loom-app-containers']);
  assert.equal(w.deleteCalls.length, 0);
});

test('expected_counts must name exactly the requested populations', () => {
  assert.throws(() => parseInputs({ ...mkEnv(baseRows()), EXPECTED_COUNTS: 'asa-jobs=2,uat-logic-apps=1' }), /missing \[loom-app-containers\]/);
  assert.throws(() => parseInputs({ ...mkEnv(baseRows()), POPULATIONS: 'asa-jobs', EXPECTED_COUNTS: 'asa-jobs=2,uat-logic-apps=1' }), /not requested \[uat-logic-apps\]/);
});

test('a row that became live is SKIPPED, not deleted (item now exists in live Cosmos)', async () => {
  const w = makeWorld();
  // asa-loom-orph0001 was orphan in the artifact; an eventstream item whose id slug is "orph0001" now exists.
  w.items.push({ id: 'orph0001-1111-4111-8111-111111111111', workspaceId: 'w1', itemType: 'eventstream', state: {} });
  const r = await go(mkEnv(baseRows()), w);
  assert.equal(r.counts.deleted, 3);
  assert.equal(r.counts.skipped, 1);
  assert.match(r.skipped[0].reason, /live classification is live, not orphan/);
  assert.ok(w.asa.some((j) => j.name === 'asa-loom-orph0001'), 'the now-live job must still exist');
  assert.ok(!w.deleteCalls.some((c) => c.includes(asaId('asa-loom-orph0001'))));
});

test('a failed re-verify is skipped: row missing from live ARM, or resourceId changed', async () => {
  const w = makeWorld();
  w.asa = w.asa.filter((j) => j.name !== 'asa-loom-orph0002');
  w.logic = [{ name: 'uat-logic-app-old1', id: logicId('uat-logic-app-old1').replace('rg-x', 'rg-other') }];
  const r = await go(mkEnv(baseRows()), w);
  assert.deepEqual(r.counts, { selected: 4, deleted: 2, skipped: 2, failed: 0, stillPresent: 0 });
  assert.ok(r.skipped.some((s) => /no longer present/.test(s.reason)));
  assert.ok(r.skipped.some((s) => /resourceId changed/.test(s.reason)));
  assert.ok(!w.deleteCalls.some((c) => c.includes(logicId('uat-logic-app-old1'))), 'old resourceId must not be deleted');
});

test('0 Cosmos items aborts everything, nothing deleted', async () => {
  const w = makeWorld();
  w.items = [];
  await assert.rejects(go(mkEnv(baseRows()), w), (e) => e instanceof Abort && /returned 0 items/.test(e.message));
  assert.equal(w.deleteCalls.length, 0);
});

test('read-back finds a survivor: counted stillPresent, and main() exits 1', async () => {
  const survivor = (args, ww) => { // az claims success but the Logic App is not actually removed
    const id = args[args.indexOf('--ids') + 1].toLowerCase();
    if (/microsoft\.logic/.test(id)) return;
    for (const k of ['asa', 'apps']) ww[k] = ww[k].filter((r) => r.id.toLowerCase() !== id);
  };
  const w = makeWorld();
  w.deleteBehavior = survivor;
  const r = await go(mkEnv(baseRows()), w);
  assert.equal(r.counts.deleted, 4);
  assert.equal(r.counts.stillPresent, 1);
  assert.equal(r.stillPresent[0].name, 'uat-logic-app-old1');
  const w2 = makeWorld();
  w2.deleteBehavior = survivor;
  assert.equal(await main(mkEnv(baseRows()), io(w2)), 1);
  const w3 = makeWorld();
  assert.equal(await main(mkEnv(baseRows()), io(w3)), 0, 'positive control: the same run without a survivor exits 0');
});

test('a delete failure is reported with az stderr and fails the run; permanent errors are not retried', async () => {
  const w = makeWorld();
  let calls = 0;
  const azAsync = async () => { calls++; throw Object.assign(new Error('x'), { stderr: 'AuthorizationFailed: no delete right' }); };
  const r = await go(mkEnv(baseRows()), w, { azAsync });
  assert.equal(r.counts.failed, 4);
  assert.match(r.failed[0].error, /AuthorizationFailed/);
  assert.equal(calls, 4, 'permission errors: exactly one attempt per row');
  assert.equal(await main(mkEnv(baseRows()), io(makeWorld(), { azAsync })), 1);
});

test('transient errors retry with bounded backoff then FAIL CLOSED; one transient then success deletes', async () => {
  const row = arow('asa-jobs', 'a', asaId('a'));
  let n = 0; const sleeps = [];
  const flaky = async () => { n++; if (n < 3) throw Object.assign(new Error('t'), { stderr: 'HTTP 503 ServerBusy' }); return ''; };
  const ok = await deleteOne(row, flaky, async (ms) => sleeps.push(ms));
  assert.equal(ok.result, 'deleted'); assert.equal(ok.attempts, 3); assert.deepEqual(sleeps, [2000, 4000]);
  let m = 0;
  const dead = async () => { m++; throw Object.assign(new Error('t'), { stderr: '429 TooManyRequests' }); };
  const bad = await deleteOne(row, dead, async () => {});
  assert.equal(bad.result, 'failed'); assert.equal(m, 4); assert.match(bad.error, /persisted over 4 attempts/);
});

test('concurrency is bounded', async () => {
  const w = makeWorld();
  const names = Array.from({ length: 20 }, (_, i) => `asa-loom-o${String(i).padStart(7, '0')}`);
  const rows = names.map((n) => arow('asa-jobs', n, asaId(n)));
  w.asa = names.map((n) => ({ name: n, id: asaId(n) }));
  let cur = 0; let max = 0;
  const azAsync = async (args) => { cur++; max = Math.max(max, cur); await new Promise((r) => setTimeout(r, 5)); cur--; w.deleteBehavior(args, w); return ''; };
  const r = await go(mkEnv(rows, { POPULATIONS: 'asa-jobs', EXPECTED_COUNTS: 'asa-jobs=20', CONCURRENCY: '3' }), w, { azAsync });
  assert.equal(r.counts.deleted, 20);
  assert.ok(max <= 3 && max >= 2, `max in flight ${max}`);
});

test('selectApproved rejects an orphan row whose resourceId is the wrong resource type', () => {
  const rows = [arow('asa-jobs', 'x', rid('Microsoft.Storage/storageAccounts', 'x'))];
  assert.throws(() => selectApproved({ rows }, ['asa-jobs'], { 'asa-jobs': 1 }), /not a \/providers\/microsoft\.streamanalytics/);
  assert.deepEqual(deleteArgs(arow('uat-logic-apps', 'l', logicId('l'))), ['resource', 'delete', '--ids', logicId('l')]);
});

test('main writes the JSON artifact with the five counts', async () => {
  const w = makeWorld();
  const env = mkEnv(baseRows());
  assert.equal(await main(env, io(w)), 0);
  const j = JSON.parse(readFileSync(join(env.OUT_DIR, 'orphan-delete-result.json'), 'utf8'));
  assert.deepEqual(j.counts, { selected: 4, deleted: 4, skipped: 0, failed: 0, stillPresent: 0 });
});

// ---- provenance (review BLOCK on #5625) -----------------------------------

for (const [field, bad] of [
  ['path', '.github/workflows/some-other-workflow.yml'],
  ['conclusion', 'failure'],
  ['head_branch', 'feat/some-pr-branch'],
  ['event', 'pull_request'],
]) {
  test(`provenance: ${field}=${JSON.stringify(bad)} aborts naming the field, nothing deleted`, async () => {
    const w = makeWorld();
    await assert.rejects(go(mkEnv(baseRows(), { META: { [field]: bad } }), w), (e) => e instanceof Abort && e.message.includes(`field "${field}"`), field);
    assert.equal(w.deleteCalls.length, 0);
    assert.throws(() => validateRunMeta({ ...GOOD_META, [field]: bad }), new RegExp(`field "${field}"`));
  });
}

test('provenance: schedule is accepted; missing metadata fails closed', async () => {
  validateRunMeta({ ...GOOD_META, event: 'schedule' });
  assert.throws(() => validateRunMeta(null), /provenance unverified/);
  const w = makeWorld();
  const env = mkEnv(baseRows());
  env.RUN_META_FILE = join(env.ARTIFACT_DIR, 'does-not-exist.json');
  await assert.rejects(go(env, w), /provenance unverified/);
  assert.equal(validateRunFile(env.RUN_META_FILE), 1);
  assert.equal(w.deleteCalls.length, 0);
});

test('sha256 mismatch aborts: an artifact other than the approved one is refused', async () => {
  const w = makeWorld();
  const env = mkEnv(baseRows());
  const other = '0'.repeat(63) + (env.ARTIFACT_SHA256.endsWith('0') ? '1' : '0');
  const env2 = { ...env, ARTIFACT_SHA256: other, CONFIRM: `DELETE-47045562938-${other.slice(0, 12)}` };
  await assert.rejects(go(env2, w), (e) => e instanceof Abort && /sha256 is [0-9a-f]{64} but artifact_sha256 says/.test(e.message));
  assert.equal(w.deleteCalls.length, 0);
  assert.throws(() => parseInputs({ ...env, ARTIFACT_SHA256: 'abc' }), /not 64 hex/);
});

test('sha256Hex is over the raw bytes: known vector', () => {
  assert.equal(sha256Hex(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a permission error that CONTAINS "NotFound" text is FAILED, never skipped; real absent codes are skipped', async () => {
  const row = arow('asa-jobs', 'a', asaId('a'));
  const perm = async () => { throw Object.assign(new Error('x'), { stderr: 'AuthorizationFailed: The client does not have authorization ... NotFound role assignment for scope' }); };
  const r = await deleteOne(row, perm, async () => {});
  assert.equal(r.result, 'failed');
  for (const s of ['(ResourceNotFound) The Resource was not found', 'ResourceGroupNotFound: rg', 'ERROR: (404) Not Found']) {
    const a = async () => { throw Object.assign(new Error('x'), { stderr: s }); };
    assert.equal((await deleteOne(row, a, async () => {})).result, 'skipped', s);
  }
});
