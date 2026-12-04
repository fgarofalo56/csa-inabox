/**
 * orphan-classify self-test (#5615 dry-run).
 *
 * Every assertion names the input that breaks it (assertion-design.md):
 *  - "orphan not live": the job name whose 8-char prefix is one char off a live item.
 *  - "substring": a live id that is a PREFIX-EXTENSION of the candidate repo, so
 *    only whole-string equality gets it right.
 *  - "unknown": an image that does not parse -- a counter-to-orphan-on-failure.
 *  - "invariant": rows.length != listed total.
 *  - "abort": a failing population query must reject, not return [].
 * Run: node --test scripts/ci/__tests__/orphan-classify.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Abort, asaJobNameForItem, appRepoForItem, parseAppImageRepo, buildIndex,
  classifyAsa, classifyByStateRef, classifyApp, classifyWorkspace, classifyAll,
  summarize, collect, run, main, collectRefs,
} from '../../csa-loom/orphan-classify.mjs';

const ES_LIVE = 'aaaaaaaa-1111-4111-8111-111111111111';
const APP_LIVE = 'b48435b9-7d57-4e83-8f5c-5ek4aaaaaaaa';
const NOW = Date.parse('2026-12-02T00:00:00Z');

const items = [
  { id: ES_LIVE, workspaceId: 'w1', itemType: 'eventstream', asaJobName: null, state: {} },
  { id: 'cccccccc-2222-4222-8222-222222222222', workspaceId: 'w1', itemType: 'eventstream', asaJobName: 'asa-loom-recorded1', state: {} },
  { id: APP_LIVE, workspaceId: 'w1', itemType: 'loom-app-runtime', state: {} },
  { id: 'dddddddd-3333', workspaceId: 'w2', itemType: 'notebook', state: { logicApp: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Logic/workflows/uat-logic-app-keep', dfs: 'https://sauatlive0000001.dfs.core.windows.net/fs' } },
];
const workspaces = [
  { id: 'w1', name: 'Real Workspace', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'w2', name: 'uat-old', createdAt: '2026-10-01T00:00:00Z' },
  { id: 'w3', name: 'tut-new', createdAt: '2026-12-01T00:00:00Z' },
  { id: 'w4', name: 'supercharge-bad', createdAt: 'not-a-date' },
];
const idx = buildIndex(items, workspaces);

test('asa: live by derived name and by recorded name; orphan one char off', () => {
  assert.equal(classifyAsa({ name: asaJobNameForItem(ES_LIVE) }, idx).class, 'live');
  assert.equal(classifyAsa({ name: 'asa-loom-recorded1' }, idx).class, 'live');
  // 'asa-loom-aaaaaaab' differs from the live 'asa-loom-aaaaaaaa' in the last char only.
  const o = classifyAsa({ name: 'asa-loom-aaaaaaab' }, idx);
  assert.equal(o.class, 'orphan');
  assert.match(o.evidence, /asa-loom-aaaaaaab/, 'evidence must name what was looked up');
});

test('app: whole-repo equality, not substring', () => {
  const live = classifyApp({ name: 'app-x', images: [`acr.azurecr.io/${appRepoForItem(APP_LIVE)}:v1`] }, idx);
  assert.equal(live.class, 'live');
  // The candidate repo EXTENDS the live item's repo; a substring/startsWith match would call it live.
  const ext = classifyApp({ name: 'app-y', images: [`acr.azurecr.io/${appRepoForItem(APP_LIVE)}-extra:v1`] }, idx);
  assert.equal(ext.class, 'orphan');
  // ...and the live repo is a substring of the candidate in the other direction too.
  const pre = classifyApp({ name: 'app-z', images: ['acr.azurecr.io/loom-app-b48435b9:v1'] }, idx);
  assert.equal(pre.class, 'orphan');
});

test('app: an unparseable image is unknown, never orphan', () => {
  for (const images of [[], ['acr.azurecr.io/some-other-image:1'], [null]]) {
    assert.equal(classifyApp({ name: 'app-q', images }, idx).class, 'unknown', JSON.stringify(images));
  }
  assert.equal(parseAppImageRepo('acr/loom-app-abc@sha256:deadbeef'), 'loom-app-abc');
  assert.equal(parseAppImageRepo('acr/loom-app-'), null);
});

test('state-ref: exact name, ARM id segment, and storage host label are live; superstring is orphan', () => {
  assert.equal(classifyByStateRef('uat-logic-apps', { name: 'uat-logic-app-keep' }, idx).class, 'live');
  assert.equal(classifyByStateRef('uat-storage-accounts', { name: 'sauatlive0000001' }, idx).class, 'live');
  assert.equal(classifyByStateRef('uat-logic-apps', { name: 'uat-logic-app-kee' }, idx).class, 'orphan');
  assert.equal(classifyByStateRef('uat-logic-apps', { name: 'uat-logic-app-keep2' }, idx).class, 'orphan');
  assert.ok(collectRefs({ a: ['X/Y'] }).has('y'));
});

test('workspace: old orphan, young live, bad date unknown', () => {
  const c = (w) => classifyWorkspace(w, idx, NOW, 7).class;
  assert.equal(c(workspaces[1]), 'orphan');
  assert.equal(c(workspaces[2]), 'live');
  assert.equal(c(workspaces[3]), 'unknown');
});

test('summarize: invariant breaks on a dropped row and on a bad class', () => {
  const r = (cls) => ({ name: 'n', class: cls });
  assert.deepEqual(summarize('p', 3, [r('orphan'), r('live'), r('unknown')]), { population: 'p', total: 3, orphan: 1, live: 1, unknown: 1 });
  assert.throws(() => summarize('p', 3, [r('orphan'), r('live')]), Abort, 'a dropped row (listed 3, classified 2) must abort');
  assert.throws(() => summarize('p', 1, [r('maybe')]), /not one of/, 'a fourth class must abort');
  assert.throws(() => summarize('p', 1, [r('orphan'), r('orphan')]), Abort, 'an extra row must abort');
});

test('classifyAll: unknown stays out of the orphan count and totals add up', () => {
  const pop = {
    items, workspaces,
    asaJobs: [{ name: 'asa-loom-aaaaaaaa' }, { name: 'asa-loom-zzzzzzzz' }],
    logicApps: [], storage: [],
    apps: [{ name: 'app-1', images: [] }, { name: 'app-2', images: ['r/loom-app-nope:1'] }],
    jobs: [{ name: 'loom-synapse-spark-storage-fix' }],
  };
  const { summaries } = classifyAll(pop, NOW, 7);
  const by = Object.fromEntries(summaries.map((s) => [s.population, s]));
  assert.deepEqual([by['asa-jobs'].orphan, by['asa-jobs'].live, by['asa-jobs'].unknown], [1, 1, 0]);
  assert.deepEqual([by['loom-app-containers'].orphan, by['loom-app-containers'].unknown], [1, 1]);
  assert.equal(by['one-off-jobs'].unknown, 1);
  assert.equal(by['one-off-jobs'].orphan, 0, 'the one-off job must not be an orphan');
  assert.deepEqual([by.workspaces.total, by.workspaces.orphan, by.workspaces.live, by.workspaces.unknown], [3, 1, 1, 1]);
  for (const s of summaries) assert.equal(s.orphan + s.live + s.unknown, s.total, s.population);
});

// ---- collection / abort ---------------------------------------------------

const okCosmos = async () => ({ items, workspaces, cosmosAccount: 'cosmos-loom-test' });
function fakeAz(failOn) {
  return (args) => {
    const line = args.join(' ');
    if (failOn && line.includes(failOn)) throw new Error('boom: AuthorizationFailed');
    if (line.includes('streamingjobs')) return JSON.stringify([{ name: 'asa-loom-zzzzzzzz', id: '/x', resourceGroup: 'rg' }, { name: 'other-job' }]);
    if (line.includes('containerapp list')) return JSON.stringify([{ name: 'app-1', tags: { 'csa-loom': 'loom-app-runtime' }, images: ['r/loom-app-nope:1'] }, { name: 'app-2', tags: {}, images: [] }]);
    return '[]';
  };
}

test('collect: filters candidates by name and tag', async () => {
  const pop = await collect({ az: fakeAz(), subs: ['s1'], cosmosQuery: okCosmos, cosmosPick: '' });
  assert.deepEqual(pop.asaJobs.map((j) => j.name), ['asa-loom-zzzzzzzz']);
  assert.deepEqual(pop.apps.map((a) => a.name), ['app-1'], 'untagged app-2 must not be a candidate');
});

test('collect: a failed population query ABORTS, naming the population', async () => {
  for (const [fail, what] of [['streamingjobs', 'stream analytics'], ['Microsoft.Logic', 'logic apps'], ['storage account', 'storage'], ['containerapp list', 'container apps']]) {
    await assert.rejects(collect({ az: fakeAz(fail), subs: ['s1'], cosmosQuery: okCosmos, cosmosPick: '' }), (e) => e instanceof Abort && e.message.includes(what) && /UNKNOWN/.test(e.message), fail);
  }
  await assert.rejects(collect({ az: fakeAz(), subs: ['s1'], cosmosPick: '', cosmosQuery: async () => { throw new Abort('cosmos down'); } }), /cosmos down/);
});

test('main: a failed query exits 1 and writes NO artifact; success exits 0 and writes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orphan-'));
  const env = { LOOM_SUBSCRIPTIONS: 's1', OUT_DIR: dir };
  const errs = [];
  const origErr = console.error; console.error = (m) => errs.push(m);
  try {
    assert.equal(await main(env, { az: fakeAz('streamingjobs'), cosmosQuery: okCosmos, now: NOW }), 1);
    assert.equal(existsSync(join(dir, 'orphan-classification.json')), false, 'no census may be published after a failed query');
    assert.equal(await main({ ...env, LOOM_SUBSCRIPTIONS: '' }, { az: fakeAz(), cosmosQuery: okCosmos }), 1);
  } finally { console.error = origErr; }
  const log = console.log; console.log = () => {};
  try { assert.equal(await main(env, { az: fakeAz(), cosmosQuery: okCosmos, now: NOW }), 0); } finally { console.log = log; }
  const art = JSON.parse(readFileSync(join(dir, 'orphan-classification.json'), 'utf8'));
  assert.equal(art.rows.length, art.summaries.reduce((n, s) => n + s.total, 0));
  assert.ok(art.rows.some((r) => r.class === 'orphan' && r.name === 'asa-loom-zzzzzzzz'));
});

test('run: tool is read-only (no mutating az verb in source)', () => {
  const src = readFileSync(new URL('../../csa-loom/orphan-classify.mjs', import.meta.url), 'utf8');
  // Positive control: the verbs that ARE used exist, so the negative scan is not vacuous.
  assert.match(src, /'list'/);
  for (const verb of ["'delete'", "'update'", "'create'", "method: 'DELETE'", "method: 'PUT'", "method: 'PATCH'"]) {
    assert.ok(!src.includes(verb), `${verb} must not appear`);
  }
});

test('empty Cosmos read aborts: 0 items (or 0 workspaces) must not yield orphans', async () => {
  const az = fakeAz();
  for (const [label, q] of [
    ['0 items', async () => ({ items: [], workspaces, cosmosAccount: 'cosmos-loom-x' })],
    ['0 workspaces', async () => ({ items, workspaces: [], cosmosAccount: 'cosmos-loom-x' })],
  ]) {
    await assert.rejects(run({ env: { LOOM_SUBSCRIPTIONS: 's1', LOOM_COSMOS_DATABASE: 'loomdb' }, az, cosmosQuery: q, now: NOW }),
      (e) => e instanceof Abort && e.message.includes('cosmos-loom-x') && e.message.includes('loomdb'), label);
  }
  // Positive control: with items present the same job is classified orphan, so the abort is what stops it.
  const ok = await run({ env: { LOOM_SUBSCRIPTIONS: 's1' }, az, cosmosQuery: okCosmos, now: NOW });
  assert.equal(ok.rows.find((r) => r.name === 'asa-loom-zzzzzzzz').class, 'orphan');
});

test('workspace rows carry itemsCount', () => {
  assert.equal(classifyWorkspace(workspaces[1], idx, NOW, 7).itemsCount, 1, 'w2 holds exactly one item');
  assert.equal(classifyWorkspace(workspaces[3], idx, NOW, 7).itemsCount, 0);
});
