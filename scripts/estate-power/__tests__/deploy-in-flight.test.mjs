/**
 * deploy-in-flight.mjs (#5779). Each test names the input that would let a running
 * deploy go unseen (the incident) or let a failed read pass as "nothing running".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWorkflow, deployLanesFor, readDeploysInFlight, MAX_PAGES, IN_FLIGHT_STATUSES, STALE_QUEUED_HOURS } from '../deploy-in-flight.mjs';

const COM_LOGIN = 'clientId: "${{ secrets.AZURE_CLIENT_ID }}"';
const GOV_LOGIN = 'clientId: "${{ secrets.AZURE_GOV_CLIENT_ID }}"\n      environment: AzureUSGovernment';

// ── classifyWorkflow ───────────────────────────────────────────────────────
test('classify: a Commercial login + az deployment sub create is a Commercial lane; the same with a Gov login is GCC-High', () => {
  const run = '      run: az deployment sub create -f main.bicep';
  assert.deepEqual(classifyWorkflow(`${COM_LOGIN}\n${run}`), ['Commercial']);
  assert.deepEqual(classifyWorkflow(`${GOV_LOGIN}\n${run}`), ['GCC-High']);
  assert.deepEqual(classifyWorkflow(`${COM_LOGIN}\n${GOV_LOGIN}\n${run}`), ['GCC-High', 'Commercial'], 'a file with both logins counts for both');
});

test('classify: every MUTATION form is recognised (breaks if one alternative is dropped from the regex)', () => {
  for (const cmd of ['az deployment group create', 'az containerapp update -n x', 'az containerapp revision restart', 'az containerapp job update', 'az acr build -r r .', 'az acr task run', 'docker push img', 'uses: azure/arm-deploy@v2']) {
    assert.deepEqual(classifyWorkflow(`${COM_LOGIN}\n      run: ${cmd}`), ['Commercial'], cmd);
  }
});

test('classify: a mutation that appears ONLY in a comment is not a lane (breaks if comments are not stripped: loom-guardrails.yml would match)', () => {
  assert.deepEqual(classifyWorkflow(`${COM_LOGIN}\n      # this lane once ran az deployment sub create`), []);
});

test('classify: a mutation with no Azure login, or a GCC-only login, is not a lane for either boundary', () => {
  assert.deepEqual(classifyWorkflow('      run: az acr build .'), []);
  assert.deepEqual(classifyWorkflow('clientId: ${{ secrets.AZURE_GCC_CLIENT_ID }}\n      run: az deployment sub create'), []);
});

test('classify: a lane that delegates to a scripts/**.sh which mutates counts; an inert script does not; an unreadable one counts (unknown is never idle)', () => {
  const wf = `${COM_LOGIN}\n      run: bash scripts/csa-loom/deploy-x-job.sh`;
  assert.deepEqual(classifyWorkflow(wf, () => 'az containerapp job create --yaml j.yaml'), ['Commercial']);
  assert.deepEqual(classifyWorkflow(wf, () => '# az acr build (comment only)\necho hi'), []);
  assert.deepEqual(classifyWorkflow(wf, () => { throw new Error('ENOENT'); }), ['Commercial']);
  assert.deepEqual(classifyWorkflow(wf), [], 'without a reader, delegation is not followed');
});

// ── deployLanesFor against the REAL .github/workflows ──────────────────────
test('lanes (real repo): Commercial includes the incident lane and its roll/build lanes, and excludes Gov-only and non-mutating lanes', () => {
  const r = deployLanesFor('Commercial');
  assert.equal(r.ok, true, r.reason);
  for (const f of ['deploy-fiab-commercial.yml', 'full-app-deploy-commercial.yml', 'loom-roll-and-validate.yml', 'build-fiab-images-acr-tasks.yml', 'deploy-loom-uat.yml']) {
    assert.ok(r.files.includes(f), `Commercial must watch ${f}`);
  }
  for (const f of ['deploy-fiab-gcch.yml', 'gov-console-roll.yml', 'deploy-fiab-gcc.yml', 'estate-idle-autopause.yml', 'estate-power.yml']) {
    assert.ok(!r.files.includes(f), `Commercial must not watch ${f}`);
  }
});

test('lanes (real repo): GCC-High includes its infra deploy, console roll and image build, and not Commercial-only lanes', () => {
  const r = deployLanesFor('GCC-High');
  assert.equal(r.ok, true, r.reason);
  for (const f of ['deploy-fiab-gcch.yml', 'gov-console-roll.yml', 'gov-build-images.yml']) assert.ok(r.files.includes(f), `GCC-High must watch ${f}`);
  for (const f of ['deploy-fiab-commercial.yml', 'loom-roll-and-validate.yml', 'estate-idle-autopause.yml']) assert.ok(!r.files.includes(f), `GCC-High must not watch ${f}`);
});

test('lanes: zero derived lanes or an unreadable directory is ok:false, never an empty "nothing can deploy" list', () => {
  assert.equal(deployLanesFor('Commercial', { readdir: () => ['ci.yml'], readFile: () => 'run: npm test' }).ok, false);
  assert.equal(deployLanesFor('Commercial', { readdir: () => { throw new Error('ENOENT'); } }).ok, false);
  assert.equal(deployLanesFor('GCC', {}).ok, false, 'an unsupported boundary is refused');
});

// ── readDeploysInFlight ────────────────────────────────────────────────────
const ENV = { GITHUB_TOKEN: 'ghs_SENTINEL', GITHUB_REPOSITORY: 'owner/repo' };
const runOf = (id, file, status) => ({ id, path: `.github/workflows/${file}`, status });
function gh(pages) {
  // pages: { [status]: Array<{workflow_runs, total_count}> } ; anything else -> empty page
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization });
    const u = new URL(url);
    const list = pages[u.searchParams.get('status')] ?? [];
    const body = list[Number(u.searchParams.get('page')) - 1] ?? { total_count: 0, workflow_runs: [] };
    if (body.httpStatus) return { ok: false, status: body.httpStatus, text: async () => body.text ?? '', json: async () => ({}) };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('read: the incident run (in_progress deploy-fiab-commercial) is returned; a run of an unwatched workflow is not', async () => {
  const fetchFn = gh({ in_progress: [{ total_count: 2, workflow_runs: [runOf(49703152891, 'deploy-fiab-commercial.yml', 'in_progress'), runOf(5, 'ci.yml', 'in_progress')] }] });
  const r = await readDeploysInFlight({ lanes: ['deploy-fiab-commercial.yml'], env: ENV, fetchFn });
  assert.deepEqual(r, { ok: true, runs: [{ id: 49703152891, workflow: 'deploy-fiab-commercial.yml', status: 'in_progress' }], stale: [] });
  assert.equal(fetchFn.calls[0].auth, 'Bearer ghs_SENTINEL', 'positive: the token was sent');
});

test('read: BOTH queued and in_progress are queried (breaks if the queued listing is dropped)', async () => {
  assert.deepEqual(IN_FLIGHT_STATUSES, ['in_progress', 'queued']);
  const fetchFn = gh({ queued: [{ total_count: 1, workflow_runs: [runOf(9, 'gov-console-roll.yml', 'queued')] }] });
  const r = await readDeploysInFlight({ lanes: ['gov-console-roll.yml'], env: ENV, fetchFn });
  assert.deepEqual(r.runs, [{ id: 9, workflow: 'gov-console-roll.yml', status: 'queued' }]);
});

test('read: pages are followed until total_count (breaks if only page 1 is read: the run on page 2 is missed)', async () => {
  const filler = Array.from({ length: 100 }, (_, i) => runOf(i, 'ci.yml', 'in_progress'));
  const fetchFn = gh({ in_progress: [{ total_count: 101, workflow_runs: filler }, { total_count: 101, workflow_runs: [runOf(777, 'deploy-fiab-commercial.yml', 'in_progress')] }] });
  const r = await readDeploysInFlight({ lanes: ['deploy-fiab-commercial.yml'], env: ENV, fetchFn });
  assert.deepEqual(r.runs.map((x) => x.id), [777]);
});

test('read: more than MAX_PAGES pages is ok:false, not a partial "none running"', async () => {
  const full = { total_count: 100 * (MAX_PAGES + 1), workflow_runs: Array.from({ length: 100 }, (_, i) => runOf(i, 'ci.yml', 'in_progress')) };
  const fetchFn = gh({ in_progress: Array.from({ length: MAX_PAGES + 1 }, () => full) });
  const r = await readDeploysInFlight({ lanes: ['deploy-fiab-commercial.yml'], env: ENV, fetchFn });
  assert.equal(r.ok, false);
  assert.match(r.reason, /refusing to call a partial listing/);
});

test('read: HTTP 403, a thrown fetch, and a body with no workflow_runs are each ok:false naming why', async () => {
  const r403 = await readDeploysInFlight({ lanes: ['a.yml'], env: ENV, fetchFn: gh({ in_progress: [{ httpStatus: 403, text: 'Resource not accessible by integration' }] }) });
  assert.equal(r403.ok, false);
  assert.match(r403.reason, /HTTP 403: Resource not accessible by integration/);
  const thrown = await readDeploysInFlight({ lanes: ['a.yml'], env: ENV, fetchFn: async () => { throw new Error('ECONNRESET'); } });
  assert.match(thrown.reason, /ECONNRESET/);
  const odd = await readDeploysInFlight({ lanes: ['a.yml'], env: ENV, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ message: 'hi' }) }) });
  assert.equal(odd.ok, false);
});

test('read: no token, no repository, or no lanes is ok:false and makes no request', async () => {
  const fetchFn = gh({});
  assert.equal((await readDeploysInFlight({ lanes: ['a.yml'], env: { GITHUB_REPOSITORY: 'o/r' }, fetchFn })).ok, false);
  assert.equal((await readDeploysInFlight({ lanes: ['a.yml'], env: { GITHUB_TOKEN: 't' }, fetchFn })).ok, false);
  assert.equal((await readDeploysInFlight({ lanes: [], env: ENV, fetchFn })).ok, false);
  assert.equal(fetchFn.calls.length, 0);
});

// ── stale queued runs (ghost runs, 2026-12-17) ─────────────────────────────
// Clock is injected; `at(h)` is a created_at that is exactly h hours before NOW.
const NOW = Date.parse('2026-12-17T12:00:00Z');
const at = (h) => new Date(NOW - h * 3600e3).toISOString();
const withCreated = (id, file, status, createdAt) => ({ ...runOf(id, file, status), ...(createdAt === undefined ? {} : { created_at: createdAt }) });
const readOne = (run, status) => readDeploysInFlight({
  lanes: ['loom-dataplane-roll.yml'], env: ENV, now: NOW,
  fetchFn: gh({ [status]: [{ total_count: 1, workflow_runs: [run] }] }),
});

test('stale: a queued run 7 h old is NOT in flight and is named in `stale` (fails if the filter is removed: runs would hold it)', async () => {
  const r = await readOne(withCreated(47900596493, 'loom-dataplane-roll.yml', 'queued', at(7)), 'queued');
  assert.deepEqual(r.runs, []);
  assert.deepEqual(r.stale, [{ id: 47900596493, workflow: 'loom-dataplane-roll.yml', createdAt: at(7), ageHours: 7 }]);
});

test('stale: a queued run 5 h old still counts (fails if the cutoff is lowered below 5 h)', async () => {
  const r = await readOne(withCreated(11, 'loom-dataplane-roll.yml', 'queued', at(5)), 'queued');
  assert.deepEqual(r.runs, [{ id: 11, workflow: 'loom-dataplane-roll.yml', status: 'queued' }]);
  assert.deepEqual(r.stale, []);
});

test('stale: an in_progress run 30 h old ALWAYS counts (fails if the age filter is applied to in_progress)', async () => {
  const r = await readOne(withCreated(12, 'loom-dataplane-roll.yml', 'in_progress', at(30)), 'in_progress');
  assert.deepEqual(r.runs, [{ id: 12, workflow: 'loom-dataplane-roll.yml', status: 'in_progress' }]);
  assert.deepEqual(r.stale, []);
});

test('stale: a queued run with no created_at, or an unparseable one, COUNTS (fails if unknown age is treated as stale)', async () => {
  for (const created of [undefined, 'not-a-date', null]) {
    const r = await readOne(withCreated(13, 'loom-dataplane-roll.yml', 'queued', created), 'queued');
    assert.deepEqual(r.runs.map((x) => x.id), [13], `created_at=${String(created)}`);
    assert.deepEqual(r.stale, [], `created_at=${String(created)}`);
  }
});

test('stale: the cutoff is strict, age > 6 h is stale; exactly 6 h counts, 6 h + 1 s is stale (fails if > becomes >= or the reverse)', async () => {
  assert.equal(STALE_QUEUED_HOURS, 6);
  const exact = await readOne(withCreated(14, 'loom-dataplane-roll.yml', 'queued', at(6)), 'queued');
  assert.deepEqual(exact.runs.map((x) => x.id), [14], 'exactly 6 h is still in flight');
  assert.deepEqual(exact.stale, []);
  const over = await readOne(withCreated(15, 'loom-dataplane-roll.yml', 'queued', new Date(NOW - 6 * 3600e3 - 1000).toISOString()), 'queued');
  assert.deepEqual(over.runs, []);
  assert.deepEqual(over.stale.map((x) => x.id), [15], '6 h + 1 s is stale');
});
