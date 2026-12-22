#!/usr/bin/env node
/**
 * acr-build-pool.mjs - helpers for the ACR Tasks build agent pool used by
 * build-fiab-images-acr-tasks.yml.
 *
 *   clamp <n>                      print the pool size to scale UP to: integer,
 *                                  clamped to [1,4]; junk/empty -> DEFAULT (never 0,
 *                                  never unbounded - a typo must not multiply spend)
 *   release --acr A --pool P [--subscription S] [--wait-seconds N<=900]
 *           [--settle-seconds N<=1800, default 600]
 *                                  scale pool P to 0 and READ BACK the count.
 *
 * release is the guaranteed scale-down (final `if: always()` job). It does NOT
 * kill in-flight work: if the pool queue or any Queued/Started/Running ACR run
 * on that pool is non-zero, it leaves the pool alone (the hourly
 * acr-agentpool-reaper.yml collects it once idle). Any read that fails is
 * `unknown`, which exits 1 - it never reports a pool released that it did not
 * read back as 0. A pool whose provisioningState is unsettled (`Queued`,
 * `Creating`, ...) is waited out before each update (--settle-seconds in total), and
 * the in-flight-work check is re-run after any such wait.
 *
 * Exit: 0 pool is 0, absent, or deliberately left for in-flight work (said so)
 *       1 a read failed or the read-back count is not 0 (still billing)
 *       2 usage
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MIN_COUNT = 1;
export const MAX_COUNT = 4;
export const DEFAULT_COUNT = 2;
export const ACTIVE_RUN_STATES = ['Queued', 'Started', 'Running'];

export function clampCount(raw, fallback = DEFAULT_COUNT) {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_COUNT, Math.max(MIN_COUNT, n));
}

/**
 * Pure decision over measured values; `null` = could not be read.
 * @returns {{action:'noop'|'leave'|'scale'|'unknown', reason:string}}
 */
export function decideRelease(p) {
  if (p.exists === false) return { action: 'noop', reason: 'pool does not exist' };
  if (p.count === null || p.queueCount === null || p.activeRuns === null) {
    return { action: 'unknown', reason: 'count, queue or active runs could not be read' };
  }
  if (p.count === 0) return { action: 'noop', reason: 'already at 0' };
  if (p.queueCount > 0) return { action: 'leave', reason: `${p.queueCount} run(s) queued on it` };
  if (p.activeRuns > 0) return { action: 'leave', reason: `${p.activeRuns} run(s) active on it` };
  return { action: 'scale', reason: `count=${p.count}, nothing queued or active` };
}

function realAz(args, subscription) {
  const a = subscription ? [...args, '--subscription', subscription] : args;
  const r = spawnSync('az', [...a, '-o', 'json'], { encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.status !== 0) return { ok: false, err: (r.stderr || '').trim().split('\n').slice(-3).join(' | ') };
  try { return { ok: true, value: JSON.parse(r.stdout || 'null') }; }
  catch { return { ok: false, err: 'unparseable az output' }; }
}

/** @param {(args:string[])=>{ok:boolean,value?:any,err?:string}} az */
export function release(acr, pool, az, { attempts = 3, sleep = () => {}, waitSeconds = 0, pollSeconds = 15, settleSeconds = 600 } = {}) {
  // Bounded drain wait (Gov/blue-green rolls): while the ONLY thing stopping the
  // scale-down is a non-empty queue or an active run, poll up to waitSeconds
  // (never longer) and re-assess. Any other outcome returns at once. After the
  // budget the pool is still left alone (it may be another lane's work), but the
  // message says so and the reaper collects it once idle.
  const rounds = Math.max(0, Math.ceil(waitSeconds / pollSeconds));
  // ONE settle budget for the whole release, shared by every drain round, so the
  // two waits ADD (waitSeconds + settleSeconds) and never multiply.
  const settle = { budget: settleSeconds, waited: 0, state: 'unread' };
  const opts = { attempts, sleep, pollSeconds, settle };
  let r = releaseOnce(acr, pool, az, opts);
  for (let i = 0; i < rounds && r.left; i += 1) {
    sleep(pollSeconds * 1000);
    r = releaseOnce(acr, pool, az, opts);
  }
  if (r.left && rounds > 0) r.msg += ` Still busy after waiting ${waitSeconds}s; acr-agentpool-reaper.yml scales it down once idle.`;
  return { code: r.code, msg: r.msg };
}

/** Measure the pool and its in-flight work. `null` = idle and above 0: scale it. */
function assessRelease(acr, pool, az) {
  const list = az(['acr', 'agentpool', 'list', '-r', acr]);
  if (!list.ok) return { code: 1, msg: `could not list pools on ${acr}: ${list.err}. Pool left as-is.` };
  const found = (list.value || []).find((x) => x.name === pool);
  if (!found) return { code: 0, msg: `${acr}/${pool} does not exist; nothing to release.` };
  const queue = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool, '--queue-count']);
  let activeRuns = 0;
  for (const st of ACTIVE_RUN_STATES) {
    const runs = az(['acr', 'task', 'list-runs', '-r', acr, '--run-status', st, '--top', '100']);
    if (!runs.ok) { activeRuns = null; break; }
    const rows = runs.value || [];
    // FAIL CLOSED on a renamed field: live `az acr task list-runs` rows carry
    // `agentPoolName` (null for default-agent runs, "loombuild2" for pool runs;
    // measured 2026-10-21, 60 rows). If rows exist but NONE has the key, the
    // filter below would count 0 for every pool and scale one down under an
    // active build, so treat the read as unreadable instead.
    if (rows.length > 0 && !rows.some((x) => Object.prototype.hasOwnProperty.call(x, 'agentPoolName'))) {
      activeRuns = null;
      break;
    }
    activeRuns += rows.filter((x) => x.agentPoolName === pool).length;
  }
  const qn = queue.ok ? Number(queue.value?.count ?? queue.value) : NaN;
  const d = decideRelease({
    exists: true,
    count: typeof found.count === 'number' ? found.count : null,
    queueCount: Number.isFinite(qn) ? qn : null,
    activeRuns,
  });
  if (d.action === 'unknown') return { code: 1, msg: `${acr}/${pool}: ${d.reason}; whether it is idle was NOT established. Left as-is - the reaper retries hourly.` };
  if (d.action !== 'scale') return { code: 0, left: d.action === 'leave', msg: `${acr}/${pool}: ${d.action} - ${d.reason}.` };
  return null;
}

function releaseOnce(acr, pool, az, { attempts, sleep, pollSeconds, settle }) {
  const first = assessRelease(acr, pool, az);
  if (first) return first;
  // Bounded retry (#5082): one transient ARM error must not leave the pool
  // billing. Each round is update + READ BACK; only a read-back of 0 passes.
  let last = 'no attempt ran';
  for (let i = 1; i <= attempts; i += 1) {
    // An unsettled pool rejects updates (RegistryStatusConflict, run
    // 51180110672), so wait it out as acquire() does.
    let cur = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
    let waitedNow = false;
    while (cur.ok && isUnsettled(cur.value?.provisioningState) && settle.waited < settle.budget) {
      settle.state = cur.value.provisioningState;
      sleep(pollSeconds * 1000);
      settle.waited += pollSeconds;
      waitedNow = true;
      cur = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
    }
    if (cur.ok) settle.state = cur.value?.provisioningState ?? settle.state;
    // A build may have started during a wait or a retry backoff: decide again
    // on fresh reads before every update that follows one.
    const again = waitedNow || i > 1 ? assessRelease(acr, pool, az) : null;
    if (again) return again;
    const up = az(['acr', 'agentpool', 'update', '-r', acr, '-n', pool, '--count', '0']);
    const back = up.ok ? az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]) : up;
    if (up.ok && back.ok && back.value?.count === 0) {
      return { code: 0, msg: `${acr}/${pool} scaled to 0; read-back count=0 (attempt ${i}).` };
    }
    last = !up.ok ? `update: ${up.err}` : !back.ok ? `read-back: ${back.err}` : `read-back count=${back.value?.count}`;
    if (i < attempts) sleep(i * 15_000);
  }
  return {
    code: 1,
    msg: `${acr}/${pool} scale-down NOT confirmed after ${attempts} attempts (last: ${last}; last observed provisioningState: ${settle.state}; waited ${settle.waited}s of a ${settle.budget}s budget for it to settle). It is still billing. Run: az acr agentpool update -r ${acr} -n ${pool} --count 0`,
  };
}

/**
 * Resolve which apps build on the pool. input: 'default' (or empty) -> the
 * default list; 'none' -> no app; else a comma list. Names must match
 * ^[a-z0-9-]+$ (anything else throws, so a typo with a space/quote cannot
 * reach a shell `case`).
 */
export function resolvePoolApps(input, dflt) {
  const raw = String(input ?? '').trim();
  if (raw === '' || raw === 'default') return String(dflt ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (raw === 'none') return [];
  const names = raw.split(',').map((x) => x.trim()).filter(Boolean);
  for (const n of names) if (!/^[a-z0-9-]+$/.test(n)) throw new Error(`invalid app name in pool_apps: ${JSON.stringify(n)}`);
  return names;
}

export const SETTLED_PROVISIONING_STATES = ['Succeeded', 'Failed', 'Canceled'];

/** True when ARM reports an in-flight operation on the pool (e.g. `Queued`, `Updating`). */
export function isUnsettled(state) {
  return typeof state === 'string' && state !== '' && !SETTLED_PROVISIONING_STATES.includes(state);
}

/**
 * Scale pool to `want` and read it back.
 *
 * A pool whose provisioningState is not settled (`Queued`, `Updating`, ...)
 * rejects every update with RegistryStatusConflict. Runs 50929078602 and
 * 50983425694 hit exactly that for the whole 5-attempt / 150 s window and failed
 * the console build, so the state is WAITED OUT first: before each update, poll
 * `show` every `pollSeconds` until the state settles or the shared `waitSeconds`
 * budget (default 600 s) is spent. Once spent we still try the update (the state
 * may be stale), and the failure message names the last observed state and the
 * wait actually spent; it never claims a cause it did not read (R7).
 * Bounded: `attempts` rounds, `waitSeconds` of waiting in total.
 * @param {(args:string[])=>{ok:boolean,value?:any,err?:string}} az
 */
export function acquire(acr, pool, want, az, { attempts = 5, sleep = () => {}, waitSeconds = 600, pollSeconds = 15 } = {}) {
  const list = az(['acr', 'agentpool', 'list', '-r', acr]);
  if (!list.ok) return { code: 1, msg: `could not list pools on ${acr}: ${list.err}` };
  if (!(list.value || []).some((x) => x.name === pool)) {
    const c = az(['acr', 'agentpool', 'create', '-r', acr, '-n', pool, '--tier', 'S3']);
    if (!c.ok) {
      const again = az(['acr', 'agentpool', 'list', '-r', acr]);
      if (!again.ok || !(again.value || []).some((x) => x.name === pool)) {
        return { code: 1, msg: `could not create pool ${pool} on ${acr}: ${c.err}` };
      }
    }
  }
  let last = 'no read';
  let lastState = 'unread';
  let waited = 0;
  for (let i = 1; i <= attempts; i += 1) {
    let cur = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
    while (cur.ok && !(typeof cur.value?.count === 'number' && cur.value.count >= want)
      && isUnsettled(cur.value?.provisioningState) && waited < waitSeconds) {
      lastState = cur.value.provisioningState;
      sleep(pollSeconds * 1000);
      waited += pollSeconds;
      cur = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
    }
    if (cur.ok) lastState = cur.value?.provisioningState ?? lastState;
    if (cur.ok && typeof cur.value?.count === 'number' && cur.value.count >= want) {
      return { code: 0, msg: `${acr}/${pool} at count=${cur.value.count} (wanted >= ${want}) after ${i} read(s), waited ${waited}s for the pool to settle.` };
    }
    last = cur.ok ? `count=${cur.value?.count}` : cur.err;
    const up = az(['acr', 'agentpool', 'update', '-r', acr, '-n', pool, '--count', String(want)]);
    if (!up.ok) last = `update: ${up.err}`;
    if (i < attempts) sleep(i * 15_000);
  }
  const fin = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
  if (fin.ok && typeof fin.value?.count === 'number' && fin.value.count >= want) {
    return { code: 0, msg: `${acr}/${pool} at count=${fin.value.count} (wanted >= ${want}) on the final read.` };
  }
  if (fin.ok) lastState = fin.value?.provisioningState ?? lastState;
  return {
    code: 1,
    msg: `${acr}/${pool} did NOT reach count ${want} after ${attempts} attempts (last: ${last}; last observed provisioningState: ${lastState}; waited ${waited}s of a ${waitSeconds}s budget for it to settle). Pool-routed images will fail; default-agent images still build. Check: az acr agentpool show -r ${acr} -n ${pool} --query "[provisioningState,count]"; once it settles, re-run the failed jobs of this workflow run.`,
  };
}

/**
 * The two release waits from the CLI. A typo or negative must not mean "wait
 * forever": --wait-seconds (drain) defaults to 0, cap 900; --settle-seconds
 * (unsettled provisioningState) defaults to 600, cap 1800.
 */
export function releaseWaits(argv) {
  const num = (k, dflt, max) => {
    const i = argv.indexOf(k);
    const n = i >= 0 ? Number.parseInt(argv[i + 1], 10) : NaN;
    return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : dflt;
  };
  return { waitSeconds: num('--wait-seconds', 0, 900), settleSeconds: num('--settle-seconds', 600, 1800) };
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv[0] === 'clamp') {
    console.log(String(clampCount(argv[1])));
    return 0;
  }
  if (argv[0] === 'pool-apps') {
    try {
      console.log(resolvePoolApps(arg('--input'), arg('--default')).join(','));
      return 0;
    } catch (e) {
      console.log(`::error::${e.message}`);
      return 2;
    }
  }
  if (argv[0] === 'acquire') {
    const acr = arg('--acr');
    const pool = arg('--pool');
    if (!acr || !pool) { console.error('usage: acr-build-pool.mjs acquire --acr A --pool P --count N [--subscription S]'); return 2; }
    const want = clampCount(arg('--count'));
    const sub = arg('--subscription') ?? '';
    const r = acquire(acr, pool, want, (a) => realAz(a, sub), {
      sleep: (ms) => spawnSync(process.execPath, ['-e', `setTimeout(()=>{},${ms})`]),
    });
    console.log(r.code ? `::error::${r.msg}` : r.msg);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ACR build pool acquire\n\n${r.msg}\n`);
    return r.code;
  }
  if (argv[0] === 'release') {
    const acr = arg('--acr');
    const pool = arg('--pool');
    if (!acr || !pool) { console.error('usage: acr-build-pool.mjs release --acr A --pool P [--subscription S]'); return 2; }
    const sub = arg('--subscription') ?? '';
    const r = release(acr, pool, (a) => realAz(a, sub), {
      ...releaseWaits(argv),
      sleep: (ms) => spawnSync(process.execPath, ['-e', `setTimeout(()=>{},${ms})`]),
    });
    console.log(r.code ? `::error::${r.msg}` : r.msg);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ACR build pool release\n\n${r.msg}\n\nNote: if this run was CANCELLED or this job could not run, the pool may stay scaled up until the hourly acr-agentpool-reaper collects it.\n`);
    return r.code;
  }
  console.error('usage: acr-build-pool.mjs clamp <n> | release --acr A --pool P');
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
