/**
 * A pool run no agent picks up (cjat9, 2026-12-23: Queued 65 min on an idle
 * loombuild2; `cancel-run` was accepted and it stayed listed Queued).
 * acr-build-run.mjs cancels it, bounces the pool once and re-submits;
 * acr-build-pool.mjs release() ignores only the ids recorded as cancelled.
 *
 * Every az call goes to a fake. Run: node --test scripts/ci/__tests__/acr-stuck-queue.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bouncePool, probeStuck, readCancelledIds, release } from '../acr-build-pool.mjs';
import { submitRun, waitRun } from '../acr-build-run.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const MIN = 60_000;
const OPT = { registry: 'acr', maxMs: 105 * MIN, pollMs: 30_000 };

/**
 * One registry with pool `p`. `script(world)` runs on every clock tick and moves
 * runs along. `fail` maps a verb to a predicate that makes that az call fail.
 */
function world({ count = 1, state = 'Succeeded', script = () => {}, fail = {}, cancelOk = true, pooled = true } = {}) {
  const w = {
    clock: 0, count, state, script, fail, calls: [], out: [], err: [], records: [], followed: [], submits: 0,
    runs: { r1: { status: 'Queued', pool: 'p' } },
  };
  const failed = (verb, a) => w.fail[verb]?.(w, a);
  const rows = (status) => Object.entries(w.runs)
    .filter(([, r]) => r.status === status)
    .map(([runId, r]) => ({ runId, agentPoolName: r.pool }));
  w.az = (a) => {
    const j = a.join(' ');
    w.calls.push(j);
    if (j.startsWith('acr agentpool list')) return { ok: true, value: [{ name: 'p', count: w.count }] };
    if (j.includes('--queue-count')) return { ok: true, value: { count: 0 } };
    if (j.startsWith('acr agentpool show')) {
      return failed('show', a) ? { ok: false, err: 'ARM 503' } : { ok: true, value: { count: w.count, provisioningState: w.state } };
    }
    if (j.startsWith('acr agentpool update')) {
      const want = Number(a[a.indexOf('--count') + 1]);
      if (failed('update', want)) return { ok: false, err: 'conflict' };
      w.count = want;
      return { ok: true, value: {} };
    }
    if (j.startsWith('acr task list-runs')) {
      return failed('list', a) ? { ok: false, err: 'denied' } : { ok: true, value: rows(a[a.indexOf('--run-status') + 1]) };
    }
    return { ok: false, err: `unexpected ${j}` };
  };
  w.io = {
    submit: () => {
      w.submits += 1;
      const id = `r${w.submits + 1}`;
      w.calls.push(`submit:${id}`);
      w.runs[id] = { status: 'Queued', pool: 'p', submittedAt: w.clock };
      return { status: 0, stdout: `{"runId":"${id}"}`, stderr: '' };
    },
    show: (id) => (failed('showRun', id) ? { ok: false, err: 'ARM 503' } : { ok: true, value: { ...w.runs[id] } }),
    // The observed ACR behaviour: accepted, and the run stays listed Queued.
    cancel: (id) => { w.calls.push(`cancel:${id}`); return cancelOk ? { ok: true } : { ok: false, err: 'denied' }; },
    startLogs: () => ({ stop() {} }),
    tailLogs: () => '',
    sleep: (ms) => { w.clock += ms; w.script(w); },
    now: () => w.clock,
    log: (m) => w.out.push(m),
    err: (m) => w.err.push(m),
    record: (id) => w.records.push(id),
    onRun: (id) => w.followed.push(id),
    ...(pooled ? {
      pool: 'p',
      probe: (id) => probeStuck('acr', 'p', id, w.az),
      bounce: (id) => bouncePool('acr', 'p', id, w.az),
      resubmit: () => submitRun(w.io),
    } : {}),
  };
  w.wait = () => waitRun(w.io, 'r1', OPT);
  w.has = (prefix) => w.calls.filter((c) => c.startsWith(prefix));
  w.updates = () => w.has('acr agentpool update').map((c) => Number(c.split('--count ')[1]));
  return w;
}

/** The re-submitted run r2 starts at once and succeeds. */
const secondRuns = (w) => { if (w.runs.r2) w.runs.r2.status = w.clock - w.runs.r2.submittedAt >= MIN ? 'Succeeded' : 'Running'; };

test('stuck: cancel, then 0, then the original count, then one re-submit that succeeds', async () => {
  const w = world({ count: 2, script: secondRuns });
  assert.equal(await w.wait(), 0);
  assert.deepEqual(w.updates(), [0, 2], 'restoring anything but the original count 2 turns this red');
  assert.equal(w.submits, 1);
  const at = (p) => w.calls.findIndex((c) => c.startsWith(p));
  assert.ok(at('cancel:r1') >= 0 && at('cancel:r1') < at('acr agentpool update'), 'the run is cancelled before the pool moves');
  assert.ok(at('acr agentpool update') < at('submit:r2'));
  assert.deepEqual(w.records, ['r1']);
  assert.deepEqual(w.followed, ['r1', 'r2']);
});

test('stuck: nothing happens before 10 minutes plus the 60 s confirmation', async () => {
  let cancelledAt = null;
  const w = world({ script: (x) => { secondRuns(x); if (cancelledAt === null && x.has('cancel:').length) cancelledAt = x.clock; } });
  const inner = w.io.cancel;
  w.io.cancel = (id) => { cancelledAt ??= w.clock; return inner(id); };
  await w.wait();
  assert.equal(cancelledAt, 11.5 * MIN, 'a 0 s threshold or a missing confirmation moves this instant');
});

test('normal queue: a run that starts after 9 minutes is left alone', async () => {
  const w = world({ script: (x) => { if (x.clock >= 9 * MIN) x.runs.r1.status = x.clock >= 20 * MIN ? 'Succeeded' : 'Running'; } });
  assert.equal(await w.wait(), 0);
  assert.deepEqual([w.has('cancel:').length, w.updates().length, w.submits], [0, 0, 0]);
});

test('active neighbour: 40 minutes Queued behind a Running run never bounces, nor does its hand-over', async () => {
  const w = world({
    script: (x) => {
      x.runs.other.status = x.clock >= 40 * MIN ? 'Succeeded' : 'Running';
      // The agent takes our run 30 s after the neighbour finishes.
      if (x.clock >= 40.5 * MIN) x.runs.r1.status = x.clock >= 50 * MIN ? 'Succeeded' : 'Running';
    },
  });
  w.runs.other = { status: 'Running', pool: 'p' };
  assert.equal(await w.wait(), 0);
  assert.deepEqual([w.has('cancel:').length, w.updates().length, w.submits], [0, 0, 0], 'killing or re-queueing beside a neighbour turns this red');
  assert.match(w.out.join('\n'), /run\(s\) other Started\/Running on pool p/);
});

test('second stuck: one bounce only, then a failure naming both runs; both ids recorded', async () => {
  const w = world();
  assert.equal(await w.wait(), 1);
  assert.deepEqual(w.updates(), [0, 1], 'a second bounce adds two more updates');
  assert.equal(w.submits, 1);
  assert.match(w.err.join('\n'), /run r2, re-submitted after r1, also stayed Queued with no startTime for \d+ min on agent pool p/);
  assert.match(w.err.join('\n'), /bounced once between them.*was not established/);
  assert.deepEqual(w.records, ['r1', 'r2']);
});

test('bounce failure: the 0 is not confirmed => fail, no re-submit, the message says so', async () => {
  const w = world({ fail: { update: (_x, want) => want === 0 } });
  assert.equal(await w.wait(), 1);
  assert.equal(w.submits, 0);
  assert.match(w.err.join('\n'), /scale to 0 NOT confirmed after 3 attempts \(last: update: conflict\)/);
  assert.equal(w.count, 1);
  assert.deepEqual(w.records, ['r1']);
});

test('bounce failure: 0 read back but the pool does not return => fail, no re-submit', async () => {
  const w = world({ fail: { update: (_x, want) => want > 0 } });
  assert.equal(await w.wait(), 1);
  assert.equal(w.submits, 0);
  assert.match(w.err.join('\n'), /read back 0, but did not return to 1/);
});

test('a neighbour that appears after the cancel is not bounced; the run is queued again', async () => {
  const w = world({ script: secondRuns });
  const inner = w.io.cancel;
  w.io.cancel = (id) => { w.runs.other = { status: 'Running', pool: 'p' }; return inner(id); };
  assert.equal(await w.wait(), 0);
  assert.deepEqual(w.updates(), [], 'an update here would kill the neighbour');
  assert.equal(w.submits, 1);
  assert.match(w.out.join('\n'), /NOT bounced: run\(s\) other/);
});

test('a cancel az refuses: no bounce, no re-submit, no record (the run may still push)', async () => {
  const w = world({ cancelOk: false, script: (x) => { if (x.clock >= 20 * MIN) x.runs.r1.status = 'Succeeded'; } });
  assert.equal(await w.wait(), 0);
  assert.deepEqual([w.updates().length, w.submits, w.records.length], [0, 0, 0]);
  assert.match(w.out.join('\n'), /could not be cancelled \(denied\), so it is not re-submitted/);
});

const UNREADABLE = {
  'the pool cannot be shown': { fail: { show: () => true } },
  'the runs cannot be listed': { fail: { list: () => true } },
  'the pool is still Creating': { state: 'Creating' },
};
for (const [name, opts] of Object.entries(UNREADABLE)) {
  test(`not stuck when ${name}`, async () => {
    const w = world({ ...opts, script: (x) => { if (x.clock >= 40 * MIN) x.runs.r1.status = 'Succeeded'; } });
    assert.equal(await w.wait(), 0);
    assert.deepEqual([w.has('cancel:').length, w.updates().length, w.submits], [0, 0, 0]);
  });
}

test('not stuck when rows carry no agentPoolName (renamed field)', () => {
  const w = world();
  const az = (a) => (a.includes('list-runs') ? { ok: true, value: [{ runId: 'x', pool: 'p' }] } : w.az(a));
  assert.equal(probeStuck('acr', 'p', 'r1', az).stuck, false);
  assert.equal(probeStuck('acr', 'p', 'r1', w.az).stuck, true, 'control: the same pool with readable rows is stuck');
});

test('not stuck: an unreadable run status, a startTime, or default agents', async () => {
  const cases = [
    world({ fail: { showRun: (x) => x.clock % MIN !== 0 }, script: (x) => { if (x.clock >= 30 * MIN) x.runs.r1.status = 'Succeeded'; } }),
    world({ script: (x) => { x.runs.r1.startTime = 'set'; if (x.clock >= 30 * MIN) x.runs.r1.status = 'Succeeded'; } }),
    world({ pooled: false, script: (x) => { if (x.clock >= 60 * MIN) x.runs.r1.status = 'Succeeded'; } }),
  ];
  for (const w of cases) {
    assert.equal(await w.wait(), 0);
    assert.deepEqual([w.has('cancel:').length, w.updates().length, w.submits], [0, 0, 0]);
  }
});

test('release: a recorded cancelled run does not hold the pool; unrecorded it does', () => {
  const held = world();
  assert.match(release('acr', 'p', held.az, { settleSeconds: 0 }).msg, /run\(s\) r1 still/);
  assert.deepEqual(held.updates(), [], 'no record => behave as before');
  const freed = world();
  const r = release('acr', 'p', freed.az, { settleSeconds: 0, cancelled: ['r1'] });
  assert.equal(r.code, 0);
  assert.deepEqual(freed.updates(), [0]);
});

test('release: any OTHER Queued, Started or Running run still holds the pool', () => {
  for (const status of ['Queued', 'Started', 'Running']) {
    const w = world();
    w.runs.other = { status, pool: 'p' };
    const r = release('acr', 'p', w.az, { settleSeconds: 0, cancelled: ['r1'] });
    assert.deepEqual(w.updates(), [], `${status} neighbour scaled down`);
    assert.match(r.msg, /run\(s\) other still/);
  }
});

test('readCancelledIds: every file, CRLF, junk dropped, missing directory = none', () => {
  const d = mkdtempSync(join(tmpdir(), 'acrc-'));
  try {
    writeFileSync(join(d, 'a.txt'), 'r1\r\n');
    writeFileSync(join(d, 'b.txt'), 'r2\nnot an id\n');
    assert.deepEqual(readCancelledIds(d).sort(), ['r1', 'r2']);
    assert.deepEqual(readCancelledIds(join(d, 'absent')), []);
    assert.deepEqual(readCancelledIds(undefined), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- the CLI, with a fake `az` as the only az on PATH ---------------------
const FAKE_AZ = `#!/usr/bin/env node
const fs = require('fs');
const f = process.env.FAKE_AZ_STATE;
const s = JSON.parse(fs.readFileSync(f, 'utf8'));
const a = process.argv.slice(2);
const j = a.join(' ');
s.calls.push(j);
const val = (k) => a[a.indexOf(k) + 1];
let out = '';
if (j.startsWith('acr agentpool list')) out = [{ name: 'p', count: s.count }];
else if (j.includes('--queue-count')) out = { count: 0 };
else if (j.startsWith('acr agentpool show')) out = { count: s.count, provisioningState: 'Succeeded' };
else if (j.startsWith('acr agentpool update')) { s.count = Number(val('--count')); out = {}; }
else if (j.startsWith('acr task list-runs')) out = [];
else if (j.startsWith('acr task show-run')) out = { status: val('--run-id') === 'r1' ? 'Queued' : 'Succeeded' };
else if (j.startsWith('acr build')) out = { runId: 'r2' };
fs.writeFileSync(f, JSON.stringify(s));
if (out) process.stdout.write(JSON.stringify(out));
`;

test('CLI wait: stuck run is recorded, the pool bounced, r2 submitted and exported; release then scales to 0', () => {
  const d = mkdtempSync(join(tmpdir(), 'acrs-'));
  try {
    const bin = join(d, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'az'), FAKE_AZ);
    chmodSync(join(bin, 'az'), 0o755);
    writeFileSync(join(bin, 'package.json'), '{"type":"commonjs"}');
    writeFileSync(join(bin, 'az.cmd'), `@"${process.execPath}" "%~dp0az" %*\r\n`);
    const state = join(d, 'state.json');
    writeFileSync(state, JSON.stringify({ count: 1, calls: [] }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
    const system = process.platform === 'win32' ? [join(process.env.SystemRoot, 'System32')] : ['/bin'];
    env.PATH = [bin, dirname(process.execPath), ...system].join(delimiter);
    env.FAKE_AZ_STATE = state;
    env.GITHUB_ENV = join(d, 'github_env');
    const cancelled = join(d, 'cancelled', 'loom-console-1.txt');
    const run = (script, args) => spawnSync(process.execPath, [join(HERE, '..', script), ...args], { env, encoding: 'utf8', timeout: 90_000 });
    const w = run('acr-build-run.mjs', ['wait', '--registry', 'acr', '--run-id', 'r1', '--cancelled-file', cancelled,
      '--stuck-seconds', '0', '--confirm-seconds', '0', '--poll-seconds', '0',
      '--', '--registry', 'acr', '--agent-pool', 'p', '--image', 'x:v1', 'ctx']);
    assert.equal(w.status, 0, `${w.stdout}\n${w.stderr}`);
    assert.equal(readFileSync(cancelled, 'utf8'), 'r1\n');
    assert.equal(readFileSync(env.GITHUB_ENV, 'utf8'), 'ACR_RUN_ID=r2\n');
    const calls = JSON.parse(readFileSync(state, 'utf8')).calls;
    assert.ok(calls.some((c) => c.startsWith('acr build --no-wait --no-logs -o json --registry acr --agent-pool p')), calls.join('\n'));
    assert.deepEqual(calls.filter((c) => c.startsWith('acr agentpool update')).map((c) => /--count (\d)/.exec(c)[1]), ['0', '1']);
    env.ACR_CANCELLED_DIR = dirname(cancelled);
    const r = run('acr-build-pool.mjs', ['release', '--acr', 'acr', '--pool', 'p']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.equal(JSON.parse(readFileSync(state, 'utf8')).count, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- workflow wiring -------------------------------------------------------
test('workflow: wait gets the record file and the build args; pool_release gets the artifacts', () => {
  const text = readFileSync(process.env.ACR_STUCK_TEST_WF ?? join(ROOT, '.github', 'workflows', 'build-fiab-images-acr-tasks.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(text, /acr-build-run\.mjs" wait \\\n[^\n]*\\\n\s+--cancelled-file "\$\{RUNNER_TEMP:-\/tmp\}\/acr-cancelled\/[^\n]*\\\n\s+-- "\$\{BUILD_ARGS\[@\]\}"\n/, 'without the build args nothing can bounce');
  assert.match(text, /name: acr-cancelled-runs-\$\{\{ matrix\.name \}\}-\$\{\{ github\.run_attempt \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/acr-cancelled\/\n/);
  const release_ = text.slice(text.indexOf('\n  pool_release:'));
  assert.match(release_, /pattern: acr-cancelled-runs-\*\n\s+path: \$\{\{ runner\.temp \}\}\/acr-cancelled\n\s+merge-multiple: true/);
  assert.match(release_, /if: always\(\)\n\s+env:\n\s+ACR: [^\n]*\n\s+ACR_CANCELLED_DIR: \$\{\{ runner\.temp \}\}\/acr-cancelled\n/, 'a failed fetch must not skip the release');
});
