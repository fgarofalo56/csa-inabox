import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DORMANT_APPS, isDormant, holdDormantApp, planRoll } from '../hold-dormant-apps.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

/** A fake `az rest` for one app: tracks runningStatus + replicas, records calls. */
function fakeAz({ status = 'Running', replicas = 1, stopWorks = true } = {}) {
  const calls = [];
  const az = (args) => {
    calls.push(args.join(' '));
    const url = args[args.indexOf('--url') + 1];
    if (args.includes('post')) {
      assert.match(url, /\/stop\?/, 'only the stop action may be POSTed');
      if (stopWorks) { status = 'Stopped'; replicas = 0; }
      return '';
    }
    return url.includes('/revisions?') ? `${replicas}\n` : `${status}\n`;
  };
  return { az, calls };
}

test('a dormant app is stopped and verified Stopped with 0 replicas', () => {
  const { az, calls } = fakeAz();
  const r = holdDormantApp({ app: 'loom-mirroring', rg: 'rg', sub: 's', az });
  assert.equal(r.held, true);
  assert.equal(r.status, 'Stopped');
  assert.equal(r.replicas, 0);
  assert.equal(calls.filter((c) => c.includes('--method post')).length, 1, 'exactly one stop POST');
});

test('a non-dormant app is untouched: zero az calls (value that breaks it: loom-console)', () => {
  const { az, calls } = fakeAz();
  const r = holdDormantApp({ app: 'loom-console', rg: 'rg', sub: 's', az });
  assert.equal(r.held, false);
  assert.equal(r.reason, 'not-dormant');
  assert.equal(calls.length, 0);
  assert.equal(isDormant('loom-console'), false);
  assert.equal(isDormant('loom-mirroring'), true);
});

test('stop that does not take fails closed (replica still running)', () => {
  const { az } = fakeAz({ stopWorks: false });
  const r = holdDormantApp({ app: 'loom-mirroring', rg: 'rg', sub: 's', az, polls: 3 });
  assert.equal(r.held, false);
  assert.equal(r.reason, 'not-stopped-after-poll');
  assert.equal(r.replicas, 1);
});

test('already Stopped: no second stop is sent', () => {
  const { az, calls } = fakeAz({ status: 'Stopped', replicas: 0 });
  const r = holdDormantApp({ app: 'loom-mirroring', rg: 'rg', sub: 's', az });
  assert.equal(r.held, true);
  assert.equal(calls.filter((c) => c.includes('--method post')).length, 0);
});

test('Stopped status with a live replica is NOT held (status alone is not enough)', () => {
  const { az } = fakeAz({ status: 'Stopped', replicas: 1, stopWorks: false });
  const r = holdDormantApp({ app: 'loom-mirroring', rg: 'rg', sub: 's', az, polls: 2 });
  assert.equal(r.held, false);
});

test('every dormant app is minReplicas 0 in bicep and min 0 in estate-resume (resume cannot bring it back)', () => {
  const bicep = read('platform/fiab/bicep/modules/admin-plane/main.bicep');
  const resume = read('scripts/measure/estate-resume.mjs');
  assert.deepEqual([...DORMANT_APPS], ['loom-mirroring'], 'update this literal list when a dormant app is added');
  for (const app of DORMANT_APPS) {
    const at = bicep.indexOf(`name: '${app}'`);
    assert.ok(at > 0, `${app} app entry not found in main.bicep`);
    assert.match(bicep.slice(at, at + 700), /minReplicas: 0/, `${app} must ship minReplicas 0`);
    assert.ok(resume.includes(`{ name: '${app}', rg: RG_ADMIN, min: 0 }`), `${app} must resume at min 0`);
  }
});

test('the commercial roll calls the hold for dormant apps right after the update, with no result discarding', () => {
  const wf = read('.github/workflows/full-app-deploy-commercial.yml');
  const upd = wf.indexOf('--revision-suffix "$SUFFIX" -o none');
  const hold = wf.indexOf('hold-dormant-apps.mjs --hold --rg "$RG" --app "$app"');
  assert.ok(upd > 0 && hold > upd, 'hold must come after the roll update');
  assert.ok(hold - upd < 1500, 'hold must be inside the same per-app loop iteration');
  const line = wf.slice(wf.lastIndexOf('\n', hold) + 1, wf.indexOf('\n', hold));
  assert.doesNotMatch(line, /\|\| true|2>\/dev\/null/);
});

// ---- roll plan: skip the image update for a dormant app that is already Stopped (#5876) ----
const statusAz = (status) => () => status;

test('plan: dormant + Stopped -> skip (value that breaks it: Stopped read as update)', () => {
  assert.deepEqual(planRoll({ app: 'loom-mirroring', rg: 'r', sub: 's', az: statusAz('Stopped\n') }), { action: 'skip', status: 'Stopped' });
});

test('plan: dormant + Running -> update (first roll keeps today path)', () => {
  assert.equal(planRoll({ app: 'loom-mirroring', rg: 'r', sub: 's', az: statusAz('Running\n') }).action, 'update');
});

test('plan: non-dormant -> update with zero az calls, even if the fake would say Stopped', () => {
  let calls = 0;
  const r = planRoll({ app: 'loom-console', rg: 'r', sub: 's', az: () => { calls += 1; return 'Stopped'; } });
  assert.equal(r.action, 'update');
  assert.equal(calls, 0);
});

test('plan: unreadable status fails closed (throws), empty read is not guessed', () => {
  assert.throws(() => planRoll({ app: 'loom-mirroring', rg: 'r', sub: 's', az: () => { throw new Error('boom'); } }), /boom/);
  assert.throws(() => planRoll({ app: 'loom-mirroring', rg: 'r', sub: 's', az: statusAz('') }), /not guessing/);
});

test('CLI --plan: non-dormant prints update (exit 0); dormant with no usable az exits non-zero', () => {
  const script = join(ROOT, 'scripts', 'ci', 'hold-dormant-apps.mjs');
  const env = { ...process.env, PATH: dirname(process.execPath) };
  const ok = spawnSync(process.execPath, [script, '--plan', '--rg', 'r', '--app', 'loom-console'], { encoding: 'utf8', env });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), 'update');
  const bad = spawnSync(process.execPath, [script, '--plan', '--rg', 'r', '--app', 'loom-mirroring'], { encoding: 'utf8', env });
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout.trim(), '', 'must not print update/skip when status is unknown');
});

test('workflow: plan precedes the update, the update runs only on "update", hold still follows', () => {
  const wf = read('.github/workflows/full-app-deploy-commercial.yml');
  const plan = wf.indexOf('PLAN=$(node scripts/ci/hold-dormant-apps.mjs --plan');
  const guard = wf.indexOf('if [[ "$PLAN" == "update" ]]; then');
  const upd = wf.indexOf('--revision-suffix "$SUFFIX" -o none');
  const hold = wf.indexOf('hold-dormant-apps.mjs --hold --rg "$RG" --app "$app"');
  assert.ok(plan > 0 && guard > plan && upd > guard && hold > upd, 'order: plan, guard, update, hold');
  assert.match(wf.slice(plan, guard), /\|\| exit 1/, 'an unreadable plan must fail the roll');
});
