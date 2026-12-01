import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HEALTH_TARGETS, judgeApp, runGate, buildExecCommands } from '../post-roll-health-gate.mjs';
import { ROLL_APPS } from '../deploy-image-roles.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const GATE_SRC = join(HERE, '..', 'post-roll-health-gate.mjs');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

// LITERAL list (not derived from HEALTH_TARGETS, which would make the check
// vacuous): the six apps no lane rolled before #5524.
const NEWLY_ROLLED = ['loom-mcp-bridge', 'loom-wrangler-host', 'loom-dbt-runner', 'loom-transform-runner', 'loom-duckdb', 'loom-migrate'];

/** Apps in `required` that `targets` does not probe. Non-empty = a coverage hole. */
const uncovered = (targets, required) => required.filter((a) => !targets.some((t) => t.app === a));

test('every newly-rolled app is probed, and each is a real ROLL_APPS member', () => {
  assert.deepEqual(uncovered(HEALTH_TARGETS, NEWLY_ROLLED), []);
  for (const a of NEWLY_ROLLED) assert.ok(ROLL_APPS.includes(a), `${a} is not in ROLL_APPS`);
  assert.equal(HEALTH_TARGETS.length, 6, 'no duplicate or extra targets');
});

test('each probed path is a route the app source really declares (lifted from the source)', () => {
  const src = {
    'loom-mcp-bridge': ['apps/fiab-mcp-bridge/src/server.mjs', /path === '(\/\.well-known\/health)'/],
    'loom-wrangler-host': ['apps/fiab-wrangler-host/app/main.py', /@app\.get\("(\/healthz)"\)/],
    'loom-dbt-runner': ['apps/fiab-dbt-runner/app/main.py', /@app\.get\("(\/health)"\)/],
    'loom-transform-runner': ['apps/loom-transform-runner/app/main.py', /@app\.get\("(\/health)"\)/],
    'loom-duckdb': ['apps/loom-duckdb/app/main.py', /@app\.get\("(\/health)"\)/],
    'loom-migrate': ['apps/loom-migrate/app/main.py', /@app\.get\("(\/health)"\)/],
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
  };
  for (const t of HEALTH_TARGETS) {
    assert.match(read(dockerfiles[t.app]), new RegExp(`EXPOSE[^\\n]*\\b${t.port}\\b`), `${t.app} does not EXPOSE ${t.port}`);
  }
});

// ---- judgeApp branches ------------------------------------------------------
const T = { app: 'loom-duckdb', path: '/health', port: 8080 };
const showOk = (min = 1) => ({ ok: true, json: { properties: { latestRevisionName: 'loom-duckdb--r1', template: { scale: { minReplicas: min } } } } });
const revOk = (p) => ({ ok: true, json: { properties: p } });
function deps({ show = showOk(), rev = revOk({ replicas: 1, runningState: 'Running', healthState: 'Healthy' }), codes = ['200'] }) {
  const calls = { exec: 0, sleeps: 0 };
  return {
    calls,
    az: (a) => (a[1] === 'show' ? show : rev),
    exec: () => codes[Math.min(calls.exec++, codes.length - 1)],
    sleep: () => { calls.sleeps++; },
  };
}
const OPTS = { retries: 3, intervalMs: 0 };

test('a 200 is healthy; a 503 that never clears is UNHEALTHY and names the app and the status', () => {
  assert.equal(judgeApp('rg', T, deps({}), OPTS).verdict, 'healthy');
  const d = deps({ codes: ['503'] });
  const r = judgeApp('rg', T, d, OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /HTTP 503/);
  assert.match(r.detail, /\/health/);
  assert.equal(d.calls.exec, 3, 'retried the full budget before failing');
});

test('warm-up: 503 then 200 passes (the retry is real)', () => {
  const r = judgeApp('rg', T, deps({ codes: ['503', 'ERR', '200'] }), OPTS);
  assert.equal(r.verdict, 'healthy');
  assert.match(r.detail, /attempt 3/);
});

test('crash loop with min replicas 1: no HTTP status at all is UNHEALTHY, not skipped', () => {
  const r = judgeApp('rg', T, deps({ codes: [''], rev: revOk({ replicas: 0, runningState: 'Degraded', healthState: 'Unhealthy' }) }), OPTS);
  assert.equal(r.verdict, 'unhealthy');
  assert.match(r.detail, /no HTTP status/);
  assert.match(r.detail, /runningState=Degraded/);
});

test('scale-to-zero with no replica: revision-state only is reported WEAK, a Failed revision is UNHEALTHY', () => {
  const idle = revOk({ replicas: 0, runningState: 'Running', healthState: 'None' });
  const weak = judgeApp('rg', T, deps({ show: showOk(0), rev: idle, codes: [''] }), OPTS);
  assert.equal(weak.verdict, 'state-only');
  assert.match(weak.detail, /WEAKER than a 200/);
  const failed = revOk({ replicas: 0, runningState: 'Failed', healthState: 'Unhealthy' });
  assert.equal(judgeApp('rg', T, deps({ show: showOk(0), rev: failed, codes: [''] }), OPTS).verdict, 'unhealthy');
});

test('ResourceNotFound is ABSENT (reported); any OTHER az failure fails closed', () => {
  const nf = judgeApp('rg', T, deps({ show: { ok: false, text: '(ResourceNotFound) The Resource was not found' } }), OPTS);
  assert.equal(nf.verdict, 'absent');
  const denied = judgeApp('rg', T, deps({ show: { ok: false, text: 'AuthorizationFailed' } }), OPTS);
  assert.equal(denied.verdict, 'unhealthy');
  assert.match(denied.detail, /refusing to skip/);
});

test('runGate: one broken app fails the gate and only that app is in `failed`', () => {
  const d = {
    az: (a) => (a[1] === 'show' ? showOk() : revOk({ replicas: 1, runningState: 'Running', healthState: 'Healthy' })),
    exec: (t) => (t.app === 'loom-migrate' ? '500' : '200'),
    sleep: () => {},
  };
  const { results, failed } = runGate('rg', d, OPTS);
  assert.equal(results.length, 6);
  assert.deepEqual(failed.map((f) => f.app), ['loom-migrate']);
});

test('exec command refuses an unsafe resource-group / app name (no shell injection)', () => {
  assert.throws(() => buildExecCommands('rg; rm -rf /', T), /unsafe name/);
  assert.throws(() => buildExecCommands('rg', { ...T, app: 'x$(id)' }), /unsafe name/);
  const [nodeCmd] = buildExecCommands('rg-1', T);
  assert.match(nodeCmd, /--resource-group rg-1 --name loom-duckdb --command/);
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
