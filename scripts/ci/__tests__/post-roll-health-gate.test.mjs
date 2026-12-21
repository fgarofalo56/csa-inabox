import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HEALTH_TARGETS, judgeApp, runGate, buildExecCommands, buildInternalUrl, buildConsoleFetchCommand } from '../post-roll-health-gate.mjs';
import { ROLL_APPS } from '../deploy-image-roles.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const GATE_SRC = join(HERE, '..', 'post-roll-health-gate.mjs');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

// LITERAL list (not derived from HEALTH_TARGETS, which would make the check
// vacuous): the six apps no lane rolled before #5552 plus loom-prpt-renderer (#5524).
const NEWLY_ROLLED = ['loom-mcp-bridge', 'loom-wrangler-host', 'loom-dbt-runner', 'loom-transform-runner', 'loom-duckdb', 'loom-migrate', 'loom-prpt-renderer'];

/** Apps in `required` that `targets` does not probe. Non-empty = a coverage hole. */
const uncovered = (targets, required) => required.filter((a) => !targets.some((t) => t.app === a));

test('every newly-rolled app is probed, and each is a real ROLL_APPS member', () => {
  assert.deepEqual(uncovered(HEALTH_TARGETS, NEWLY_ROLLED), []);
  for (const a of NEWLY_ROLLED) assert.ok(ROLL_APPS.includes(a), `${a} is not in ROLL_APPS`);
  assert.equal(HEALTH_TARGETS.length, 7, 'no duplicate or extra targets');
});

test('each probed path is a route the app source really declares (lifted from the source)', () => {
  const src = {
    'loom-mcp-bridge': ['apps/fiab-mcp-bridge/src/server.mjs', /path === '(\/\.well-known\/health)'/],
    'loom-wrangler-host': ['apps/fiab-wrangler-host/app/main.py', /@app\.get\("(\/healthz)"\)/],
    'loom-dbt-runner': ['apps/fiab-dbt-runner/app/main.py', /@app\.get\("(\/health)"\)/],
    'loom-transform-runner': ['apps/loom-transform-runner/app/main.py', /@app\.get\("(\/health)"\)/],
    'loom-duckdb': ['apps/loom-duckdb/app/main.py', /@app\.get\("(\/health)"\)/],
    'loom-migrate': ['apps/loom-migrate/app/main.py', /@app\.get\("(\/health)"\)/],
    // Lifted from the Flask source: breaks if the route or the gate's path drifts.
    'loom-prpt-renderer': ['apps/fiab-prpt-renderer/app.py', /@app\.get\("(\/api\/health)"\)/],
  };
  for (const t of HEALTH_TARGETS) {
    const [file, re] = src[t.app];
    const m = re.exec(read(file));
    assert.ok(m, `${t.app}: ${file} no longer declares its health route`);
    assert.equal(t.path, m[1], `${t.app}: gate probes ${t.path} but the app serves ${m[1]}`);
  }
});

test('each probed port is the one the app Dockerfile serves/exposes', () => {
  const dockerfiles = {
    'loom-mcp-bridge': 'apps/fiab-mcp-bridge/Dockerfile',
    'loom-wrangler-host': 'apps/fiab-wrangler-host/Dockerfile',
    'loom-dbt-runner': 'apps/fiab-dbt-runner/Dockerfile',
    'loom-transform-runner': 'apps/loom-transform-runner/Dockerfile',
    'loom-duckdb': 'apps/loom-duckdb/Dockerfile',
    'loom-migrate': 'apps/loom-migrate/Dockerfile',
    'loom-prpt-renderer': 'apps/fiab-prpt-renderer/Dockerfile',
  };
  for (const t of HEALTH_TARGETS) {
    assert.match(read(dockerfiles[t.app]), new RegExp(`EXPOSE[^\\n]*\\b${t.port}\\b`), `${t.app} does not EXPOSE ${t.port}`);
  }
});

// ---- judgeApp branches ------------------------------------------------------
const T = { app: 'loom-duckdb', path: '/health', port: 8080 };
const FQDN = 'loom-duckdb.internal.example-env.centralus.azurecontainerapps.io';
const showOk = (min = 1, fqdn = FQDN) => ({ ok: true, json: { properties: { latestRevisionName: 'loom-duckdb--r1', configuration: { ingress: { fqdn } }, template: { scale: { minReplicas: min } } } } });
const revOk = (p) => ({ ok: true, json: { properties: p } });
/** `fetches` = what the console exec returns per call; `codes` = what the in-replica exec returns. A fake clock: sleep advances now. */
function deps({ show = showOk(), rev = revOk({ replicas: 1, runningState: 'Running', healthState: 'Healthy' }), codes = ['200'], fetches = ['200'] }) {
  const calls = { exec: 0, fetch: 0, urls: [] };
  let clock = 0;
  return {
    calls,
    az: (a) => (a[1] === 'show' ? show : rev),
    exec: () => codes[Math.min(calls.exec++, codes.length - 1)],
    consoleFetch: (url) => { calls.urls.push(url); return fetches[Math.min(calls.fetch++, fetches.length - 1)]; },
    sleep: (ms) => { clock += ms; },
    now: () => clock,
  };
}
const OPTS = { retries: 3, intervalMs: 10_000, deadlineMs: 120_000 };
const MIN0 = { show: showOk(0) };

test('buildInternalUrl builds the exact internal health URL from the ARM fqdn, and rejects an unsafe one', () => {
  assert.equal(buildInternalUrl(FQDN, '/health'), 'https://loom-duckdb.internal.example-env.centralus.azurecontainerapps.io/health');
  assert.throws(() => buildInternalUrl("x.io/'+process.exit()+'", '/health'), /unsafe ingress fqdn/);
  assert.throws(() => buildInternalUrl(undefined, '/health'), /unsafe ingress fqdn/);
});

test('console fetch command targets loom-console and carries the exact URL in its payload', () => {
  const url = buildInternalUrl(FQDN, '/health');
  const cmd = buildConsoleFetchCommand('rg-1', url);
  assert.ok(cmd.startsWith('az containerapp exec --resource-group rg-1 --name loom-console --command "node -e eval(atob(process.argv[1])) '));
  const b64 = cmd.slice(cmd.lastIndexOf(' ') + 1, -1);
  assert.equal(Buffer.from(b64, 'base64').toString(), `fetch('${url}',{signal:AbortSignal.timeout(40000)}).then((r)=>console.log('HCODE',r.status)).catch(()=>console.log('HCODE ERR'));`);
  assert.throws(() => buildConsoleFetchCommand('rg; rm -rf /', url), /unsafe name/);
});

test('HAPPY: a min-0 app answering 200 through the console passes, via the exact internal URL', () => {
  const d = deps({ ...MIN0 });
  const r = judgeApp('rg', T, d, OPTS);
  assert.equal(r.verdict, 'healthy');
  assert.deepEqual(d.calls.urls, ['https://loom-duckdb.internal.example-env.centralus.azurecontainerapps.io/health']);
  assert.equal(d.calls.exec, 0, 'a scale-to-zero app is NOT probed via in-replica exec');
});

test('BREAKS on 500: a min-0 app serving 500 through the console path FAILS and names the status', () => {
  const r = judgeApp('rg', T, deps({ ...MIN0, fetches: ['500'] }), OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /HTTP 500/);
});

test('cold start: 503 then ERR then 200 passes within the deadline (the wake-up retry is real)', () => {
  const d = deps({ ...MIN0, fetches: ['503', 'ERR', '200'] });
  const r = judgeApp('rg', T, d, OPTS);
  assert.equal(r.verdict, 'healthy');
  assert.match(r.detail, /attempt 3/);
});

test('BREAKS on deadline: a min-0 app that never answers FAILS, after retrying up to the deadline and no longer', () => {
  const d = deps({ ...MIN0, fetches: ['ERR'] });
  const r = judgeApp('rg', T, d, OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /errored/);
  // 120s deadline / 10s interval: attempts at t=0..110 => 12; a 200 on attempt 13 must NOT be reached.
  assert.equal(d.calls.fetch, 12, 'bounded by the deadline');
  const late = deps({ ...MIN0, fetches: [...Array(12).fill('ERR'), '200'] });
  assert.equal(judgeApp('rg', T, late, OPTS).verdict, 'unhealthy', 'an answer after the deadline is too late');
});

test('BREAKS on console exec failure: no HTTP status from the console FAILS as UNVERIFIED, never a WEAK pass', () => {
  const r = judgeApp('rg', T, deps({ ...MIN0, fetches: [''], rev: revOk({ replicas: 0, runningState: 'Running', healthState: 'None' }) }), OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /UNVERIFIED/);
});

test('a min-0 app with no ingress fqdn in ARM FAILS (no health surface to reach, reported not skipped)', () => {
  const r = judgeApp('rg', T, deps({ show: showOk(0, null) }), OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /no ingress fqdn/);
});

test('min-1 app (mcp-bridge shape): in-replica 200 passes; a 503 that never clears FAILS after the full retry budget', () => {
  assert.equal(judgeApp('rg', T, deps({}), OPTS).verdict, 'healthy');
  const d = deps({ codes: ['503'] });
  const r = judgeApp('rg', T, d, OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /HTTP 503/);
  assert.equal(d.calls.exec, 3);
  assert.equal(d.calls.fetch, 0, 'a min-1 app does not go through the console');
});

test('min-1 crash loop: no HTTP status at all is UNHEALTHY with the revision state', () => {
  const r = judgeApp('rg', T, deps({ codes: [''], rev: revOk({ replicas: 0, runningState: 'Degraded', healthState: 'Unhealthy' }) }), OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /runningState=Degraded/);
});

test('ResourceNotFound is ABSENT (reported); any OTHER az failure fails closed', () => {
  const nf = judgeApp('rg', T, deps({ show: { ok: false, text: '(ResourceNotFound) The Resource was not found' } }), OPTS);
  assert.equal(nf.verdict, 'absent');
  const denied = judgeApp('rg', T, deps({ show: { ok: false, text: 'AuthorizationFailed' } }), OPTS);
  assert.equal(denied.verdict, 'unhealthy');
  assert.match(denied.detail, /refusing to skip/);
});

test('runGate: one broken min-0 app fails the gate and only that app is in `failed`', () => {
  const d = {
    az: (a) => (a[1] === 'show'
      ? { ok: true, json: { properties: { latestRevisionName: 'r', configuration: { ingress: { fqdn: `${a[a.indexOf('-n') + 1]}.internal.env.example` } }, template: { scale: { minReplicas: a[a.indexOf('-n') + 1] === 'loom-mcp-bridge' ? 1 : 0 } } } } }
      : revOk({ replicas: 1 })),
    exec: () => '200',
    consoleFetch: (url) => (url === 'https://loom-migrate.internal.env.example/health' ? '500' : '200'),
    sleep: () => {},
    now: () => 0,
  };
  const { results, failed } = runGate('rg', d, { retries: 1, intervalMs: 10_000, deadlineMs: 0 });
  assert.equal(results.length, 7);
  assert.deepEqual(failed.map((f) => f.app), ['loom-migrate']);
});

test('exec command refuses an unsafe resource-group / app name (no shell injection)', () => {
  assert.throws(() => buildExecCommands('rg; rm -rf /', T), /unsafe name/);
  assert.throws(() => buildExecCommands('rg', { ...T, app: 'x$(id)' }), /unsafe name/);
  const [nodeCmd] = buildExecCommands('rg-1', T);
  assert.ok(nodeCmd.startsWith('az containerapp exec --resource-group rg-1 --name loom-duckdb --command'));
});

// ---- workflow wiring ----------------------------------------------------------
test('full-app-deploy-commercial runs the gate after the roll, un-swallowed', () => {
  const wf = read('.github/workflows/full-app-deploy-commercial.yml').replace(/\r/g, '');
  const start = wf.indexOf('      - name: Post-roll health gate (newly-rolled apps)');
  assert.ok(start > wf.indexOf('- name: Roll Container Apps'), 'gate step must exist, after the roll step');
  const rest = wf.slice(start + 10);
  const end = rest.search(/\n(      - name:|  [a-z0-9-]+:\n)/);
  const step = rest.slice(0, end > 0 ? end : undefined);
  assert.match(step, /node scripts\/ci\/post-roll-health-gate\.mjs --rg "\$RG"/);
  assert.match(step, /RG: \$\{\{ needs\.resolve\.outputs\.rg \}\}/);
  assert.doesNotMatch(step, /continue-on-error|\|\|\s*true/, 'a swallowed gate cannot turn the roll red');
  assert.match(step, /--rg "\$RG"|--rg '\$\{\{ needs\.resolve\.outputs\.rg \}\}'|--rg "\$\{\{ needs\.resolve\.outputs\.rg \}\}"/);
});

// ---- MUTATION (sandbox copy) --------------------------------------------------
test('MUTATION — dropping one app\'s probe target from a SANDBOX COPY of the gate makes the coverage check RED', async () => {
  const src = readFileSync(GATE_SRC, 'utf8');
  const line = src.split('\n').find((l) => l.includes("app: 'loom-duckdb', path:"));
  assert.ok(line, 'the duckdb target line must exist for the mutation to mean anything');
  const mutated = src.replace(line + '\n', '');
  assert.notEqual(mutated, src, 'the mutation must change the source');
  const dir = mkdtempSync(join(tmpdir(), 'prhg-'));
  try {
    writeFileSync(join(dir, 'post-roll-health-gate.mjs'), mutated);
    const m = await import(pathToFileURL(join(dir, 'post-roll-health-gate.mjs')).href);
    assert.deepEqual(uncovered(m.HEALTH_TARGETS, NEWLY_ROLLED), ['loom-duckdb'], 'the mutant must be caught');
    assert.deepEqual(uncovered(HEALTH_TARGETS, NEWLY_ROLLED), [], 'the real gate is untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(readFileSync(GATE_SRC, 'utf8'), src, 'tracked file untouched');
});

test('MUTATION — making the console-failure last resort PASS (sandbox copy) flips every fail-closed scenario', async () => {
  const src = readFileSync(GATE_SRC, 'utf8');
  const needle = "return { app, verdict: 'unhealthy', detail: `GET ${url} after";
  assert.ok(src.includes(needle), 'the mutation site must exist');
  const mutated = src.replace(needle, "return { app, verdict: 'healthy', detail: `GET ${url} after");
  assert.notEqual(mutated, src);
  const dir = mkdtempSync(join(tmpdir(), 'prhg-weak-'));
  try {
    writeFileSync(join(dir, 'post-roll-health-gate.mjs'), mutated);
    const m = await import(pathToFileURL(join(dir, 'post-roll-health-gate.mjs')).href);
    const scenarios = [{ ...MIN0, fetches: [''] }, { ...MIN0, fetches: ['500'] }, { ...MIN0, fetches: ['ERR'] }];
    for (const s of scenarios) {
      assert.equal(judgeApp('rg', T, deps(s), OPTS).verdict, 'unhealthy', 'the real gate fails closed');
      assert.equal(m.judgeApp('rg', T, deps(s), OPTS).verdict, 'healthy', 'the mutant passes, so the tests asserting unhealthy go RED against it');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- #5873: worker replica gate (no HTTP listener, revision health lies) ----
import { judgeWorker, runWorkerGate, WORKER_APPS, KNOWN_BLOCKED_WORKERS, summariseReplicas } from '../post-roll-health-gate.mjs';

/** A replica as `az containerapp replica list` returns it (shape read live, 2026-12-21). */
const replica = (restartCount, runningState = 'Running') => ({
  name: 'w--r1-1-abc',
  properties: { containers: [{ name: 'w', restartCount, runningState, runningStateDetails: '' }] },
});
const workerDeps = ({ min = 0, replicas = [], showOk = true, listOk = true, showText = '' } = {}) => ({
  az: (args) => {
    if (args[1] === 'show') return showOk ? { ok: true, json: { properties: { latestRevisionName: 'w--r1-1', template: { scale: { minReplicas: min } } } } } : { ok: false, text: showText };
    if (args[1] === 'replica') return listOk ? { ok: true, json: replicas } : { ok: false, text: 'throttled' };
    throw new Error(`unexpected az ${args.join(' ')}`);
  },
});

test('WORKER_APPS is the literal set of no-listener workers', () => {
  assert.deepEqual([...WORKER_APPS], ['loom-activator', 'loom-mirroring', 'loom-direct-lake-shim']);
});

test('a replica with restartCount 13 FAILS even though its state reads Running (the 2026-12-20 mirroring shape)', () => {
  const r = judgeWorker('rg', 'loom-activator', workerDeps({ min: 0, replicas: [replica(13)] }));
  assert.equal(r.verdict, 'unhealthy', r.detail); // breaks if restartCount is ignored
  assert.match(r.detail, /restarts=13/);
});

test('restartCount 0 and Running is healthy (positive pair)', () => {
  assert.equal(judgeWorker('rg', 'loom-activator', workerDeps({ replicas: [replica(0)] })).verdict, 'healthy');
});

test('a Waiting replica (CrashLoopBackOff) fails even at restartCount 0', () => {
  assert.equal(judgeWorker('rg', 'loom-activator', workerDeps({ replicas: [replica(0, 'Waiting')] })).verdict, 'unhealthy');
});

test('zero replicas: healthy only when minReplicas is 0; unhealthy when min is 1', () => {
  assert.equal(judgeWorker('rg', 'loom-activator', workerDeps({ min: 0, replicas: [] })).verdict, 'healthy');
  assert.equal(judgeWorker('rg', 'loom-activator', workerDeps({ min: 1, replicas: [] })).verdict, 'unhealthy');
});

test('unreadable replicas or unreadable app fail closed; only ResourceNotFound is absent', () => {
  assert.equal(judgeWorker('rg', 'loom-activator', workerDeps({ listOk: false })).verdict, 'unhealthy');
  assert.equal(judgeWorker('rg', 'loom-activator', workerDeps({ showOk: false, showText: 'throttled' })).verdict, 'unhealthy');
  assert.equal(judgeWorker('rg', 'loom-activator', workerDeps({ showOk: false, showText: 'ResourceNotFound' })).verdict, 'absent');
});

test('loom-mirroring crash loop is BLOCKED (tracked #5799), not silent and not red; the same replica on any other worker is red', () => {
  const reps = [replica(13)];
  const m = judgeWorker('rg', 'loom-mirroring', workerDeps({ replicas: reps }));
  assert.equal(m.verdict, 'blocked');
  assert.match(m.detail, /#5799/);
  assert.match(m.detail, /restarts=13/, 'the crash is still reported');
  assert.equal(judgeWorker('rg', 'loom-direct-lake-shim', workerDeps({ replicas: reps })).verdict, 'unhealthy');
  assert.deepEqual(Object.keys(KNOWN_BLOCKED_WORKERS), ['loom-mirroring']);
  assert.equal(runWorkerGate('rg', workerDeps({ replicas: reps })).failed.length, 2, 'activator + shim fail; mirroring does not');
});

test('summariseReplicas reads restartCount from the live ARM field names', () => {
  assert.deepEqual(summariseReplicas([replica(7)]).map((r) => r.restartCount), [7]);
});

test('MUTATION — ignoring restartCount (sandbox copy) passes the 13-restart replica', async () => {
  const src = readFileSync(GATE_SRC, 'utf8');
  const needle = 'r.restartCount > 0 || !/^running$/i.test(r.state)';
  assert.ok(src.includes(needle), 'the mutation site must exist');
  const dir = mkdtempSync(join(tmpdir(), 'prhg-restart-'));
  try {
    writeFileSync(join(dir, 'post-roll-health-gate.mjs'), src.replace(needle, '!/^running$/i.test(r.state)'));
    const m = await import(pathToFileURL(join(dir, 'post-roll-health-gate.mjs')).href);
    const d = workerDeps({ replicas: [replica(13)] });
    assert.equal(judgeWorker('rg', 'loom-activator', d).verdict, 'unhealthy', 'real gate fails');
    assert.equal(m.judgeWorker('rg', 'loom-activator', d).verdict, 'healthy', 'mutant passes, so the restart test goes RED against it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
