#!/usr/bin/env node
/**
 * acr-build-pool.mjs - helpers for the ACR Tasks build agent pool used by
 * build-fiab-images-acr-tasks.yml.
 *
 *   clamp <n>                      print the pool size to scale UP to: integer,
 *                                  clamped to [1,4]; junk/empty -> DEFAULT (never 0,
 *                                  never unbounded - a typo must not multiply spend)
 *   release --acr A --pool P [--subscription S] [--wait-seconds N<=900]
 *           [--settle-seconds N<=1800, default 600] [--cancelled-dir D]
 *                                  scale pool P to 0 and READ BACK the count.
 *
 * release is the guaranteed scale-down (the `if: always()` job or step). It does
 * NOT kill in-flight work. While the pool queue or a Queued/Started/Running ACR
 * run on that pool is non-zero, or its provisioningState is unsettled (`Queued`,
 * `Creating`, ...), it re-reads until that clears or one shared budget
 * (--wait-seconds + --settle-seconds, wall clock) is spent. If runs are still
 * listed then, the pool is left up and the message names them and who is
 * expected to release it. If the queue count is above 0 with no run listed,
 * nobody is, so it exits 1. Any read that fails is `unknown`, which exits 1 -
 * it never reports a pool released that it did not read back as 0.
 *
 * A run the lane itself cancelled can stay listed `Queued` for hours when no
 * agent processes the cancel (cjat9, 2026-12-23). `--cancelled-dir` (or env
 * ACR_CANCELLED_DIR) holds the ids acr-build-run.mjs recorded after az accepted
 * each cancel; those ids are ignored. No directory or no file = none.
 * A later workflow run has no such record, so a `Queued` run is also ignored
 * when the pool passed it over: nothing on the pool is Started or Running, and a
 * run created after it has already succeeded there.
 *
 * probeStuck / bouncePool are used by acr-build-run.mjs for a run that stays
 * Queued on an idle pool.
 *
 * Exit: 0 pool is 0, absent, or left for runs listed on it (::warning::)
 *       1 a read failed, the read-back count is not 0, or the queue count stayed
 *         above 0 with no run listed (still billing)
 *       2 usage
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

export function realAz(args, subscription) {
  const a = subscription ? [...args, '--subscription', subscription] : args;
  const r = spawnSync('az', [...a, '-o', 'json'], { encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.status !== 0) return { ok: false, err: (r.stderr || '').trim().split('\n').slice(-3).join(' | ') };
  try { return { ok: true, value: JSON.parse(r.stdout || 'null') }; }
  catch { return { ok: false, err: 'unparseable az output' }; }
}

/** @param {(args:string[])=>{ok:boolean,value?:any,err?:string}} az */
export function release(acr, pool, az, { attempts = 3, sleep = () => {}, now = () => 0, waitSeconds = 0, pollSeconds = 15, settleSeconds = 600, cancelled = [] } = {}) {
  // ONE budget for every wait in this release (busy pool and unsettled pool), so
  // the waits never multiply. It is measured on the wall clock as well as by the
  // sleeps: each busy re-check is five az reads, and counting sleeps alone would
  // let those reads run the job past its time limit.
  const started = now();
  const settle = {
    budget: waitSeconds + settleSeconds,
    waited: 0,
    state: 'unread',
    spent: () => Math.max(settle.waited, Math.floor((now() - started) / 1000)),
  };
  const opts = { attempts, sleep, pollSeconds, settle, cancelled };
  let r = releaseOnce(acr, pool, az, opts);
  let wasBusy = false;
  // A failed read AFTER a busy one is re-read too: one transient ARM error must
  // not end a long wait. A failed first read still returns at once.
  while ((r.left || (wasBusy && r.unread)) && settle.spent() < settle.budget) {
    wasBusy = true;
    sleep(pollSeconds * 1000);
    settle.waited += pollSeconds;
    r = releaseOnce(acr, pool, az, opts);
  }
  if (!r.left) return { code: r.code, msg: r.msg };
  const spent = `after ${settle.spent()}s of a ${settle.budget}s budget`;
  if (r.runIds.length > 0) {
    return {
      code: 0,
      warn: true,
      msg: `${r.msg} LEFT UP at count=${r.count} and billing ${spent}: run(s) ${r.runIds.join(', ')} still Queued/Started/Running on it. Expected to release it: the release step of the workflow that submitted them. If it has none, acr-agentpool-reaper.yml (hourly) scales it down once it has been idle 30 min.`,
    };
  }
  return {
    code: 1,
    msg: `${r.msg} Still at count=${r.count} ${spent}, and no run on this pool is listed Queued/Started/Running, so NOBODY is expected to release it (acr-agentpool-reaper.yml keeps a pool whose queue count is above 0). It is still billing. Run: az acr agentpool update -r ${acr} -n ${pool} --count 0`,
  };
}

/** Measure the pool and its in-flight work. `null` = idle and above 0: scale it. */
function assessRelease(acr, pool, az, cancelled = []) {
  const list = az(['acr', 'agentpool', 'list', '-r', acr]);
  if (!list.ok) return { code: 1, unread: true, msg: `could not list pools on ${acr}: ${list.err}. Pool left as-is.` };
  const found = (list.value || []).find((x) => x.name === pool);
  if (!found) return { code: 0, msg: `${acr}/${pool} does not exist; nothing to release.` };
  const queue = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool, '--queue-count']);
  const rows = poolRuns(acr, pool, az, ACTIVE_RUN_STATES);
  // Dropped: ids this lane recorded as cancelled, and runs the pool passed over. Never a run by age alone.
  const byLane = (rows ?? []).filter((x) => cancelled.includes(x.runId)).map((x) => x.runId);
  const rest = (rows ?? []).filter((x) => !cancelled.includes(x.runId));
  const passed = passedOver(acr, pool, az, rest);
  const listed = rest.filter((x) => !passed.includes(x.runId));
  const activeRuns = rows === null ? null : listed.length;
  const runIds = listed.map((x) => x.runId ?? '(no runId)');
  const qn = queue.ok ? Number(queue.value?.count ?? queue.value) : NaN;
  const d = decideRelease({
    exists: true,
    count: typeof found.count === 'number' ? found.count : null,
    queueCount: Number.isFinite(qn) ? qn : null,
    activeRuns,
  });
  if (d.action === 'unknown') return { code: 1, unread: true, msg: `${acr}/${pool}: ${d.reason}; whether it is idle was NOT established. Left as-is - the reaper retries hourly.` };
  if (d.action !== 'scale') {
    return { code: 0, left: d.action === 'leave', runIds: [...new Set(runIds)], count: found.count, msg: `${acr}/${pool}: ${d.action} - ${d.reason}.` };
  }
  if (byLane.length > 0) console.log(`Ignoring run(s) ${[...new Set(byLane)].join(', ')} still listed on ${acr}/${pool}: this workflow run cancelled them.`);
  if (passed.length > 0) console.log(`Ignoring run(s) ${[...new Set(passed)].join(', ')} still listed Queued on ${acr}/${pool}: a run created later has already succeeded on it and none is Started or Running.`);
  return null;
}

/**
 * Runs on `pool` in any of `states`, or null when that could not be read.
 * FAIL CLOSED on a renamed field: live `az acr task list-runs` rows carry
 * `agentPoolName` (null for default-agent runs, "loombuild2" for pool runs;
 * measured 2026-10-21, 60 rows). If rows exist but NONE has the key, a filter
 * on it would count 0 for every pool, so the read counts as unreadable.
 */
function poolRuns(acr, pool, az, states) {
  const out = [];
  for (const st of states) {
    const runs = az(['acr', 'task', 'list-runs', '-r', acr, '--run-status', st, '--top', '100']);
    if (!runs.ok) return null;
    const rows = runs.value || [];
    if (rows.length > 0 && !rows.some((x) => Object.prototype.hasOwnProperty.call(x, 'agentPoolName'))) return null;
    out.push(...rows.filter((x) => x.agentPoolName === pool));
  }
  return out;
}

/**
 * Ids of the `Queued` runs in `rows` that the pool passed over: no run in `rows`
 * is Started or Running, and a run created after them has succeeded on the pool.
 * An unreadable list or time passes nothing over, so the pool stays up.
 */
function passedOver(acr, pool, az, rows) {
  if (rows.length === 0 || rows.some((x) => x.status !== 'Queued')) return [];
  const done = poolRuns(acr, pool, az, ['Succeeded']);
  const newest = Math.max(...(done ?? []).map((x) => Date.parse(x.createTime)).filter(Number.isFinite));
  return rows.filter((x) => x.runId && Date.parse(x.createTime) < newest).map((x) => x.runId);
}

/**
 * Is the pool idle while run `runId` waits for it? `stuck` is true only when the
 * pool reads back settled (`Succeeded`) AND no OTHER run on it is Started or
 * Running. Anything unreadable is NOT stuck.
 * @returns {{stuck:boolean, count:number|null, reason:string}}
 */
export function probeStuck(acr, pool, runId, az) {
  const no = (reason) => ({ stuck: false, count: null, reason });
  const show = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
  if (!show.ok || typeof show.value?.count !== 'number') return no(`pool ${pool} could not be read`);
  if (show.value.provisioningState !== 'Succeeded') return no(`pool ${pool} provisioningState is ${show.value.provisioningState ?? 'unreadable'}, not Succeeded`);
  const rows = poolRuns(acr, pool, az, ['Started', 'Running']);
  if (rows === null) return no(`the runs on pool ${pool} could not be read`);
  const others = rows.filter((x) => x.runId !== runId);
  if (others.length > 0) return no(`run(s) ${others.map((x) => x.runId).join(', ')} Started/Running on pool ${pool}`);
  return { stuck: true, count: show.value.count, reason: `pool ${pool} is Succeeded at count=${show.value.count} with no other run Started or Running` };
}

/**
 * Scale `pool` to 0, read it back, then restore its count and read that back.
 * The idle check is repeated immediately before the update to 0; ARM has no
 * conditional update, so a run that starts between that read and the update is
 * still exposed. The restore is attempted even when the 0 was not confirmed.
 * @returns {{ok:boolean, bounced:boolean, msg:string}}
 */
export function bouncePool(acr, pool, runId, az, { attempts = 3, sleep = () => {}, waitSeconds = 900 } = {}) {
  const p = probeStuck(acr, pool, runId, az);
  if (!p.stuck) return { ok: true, bounced: false, msg: `${acr}/${pool} NOT bounced: ${p.reason}.` };
  const want = Math.max(MIN_COUNT, p.count);
  let down = 'no attempt ran';
  let zero = false;
  for (let i = 1; i <= attempts && !zero; i += 1) {
    const up = az(['acr', 'agentpool', 'update', '-r', acr, '-n', pool, '--count', '0']);
    const back = up.ok ? az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]) : up;
    zero = up.ok && back.ok && back.value?.count === 0;
    if (!zero) {
      down = !up.ok ? `update: ${up.err}` : !back.ok ? `read-back: ${back.err}` : `read-back count=${back.value?.count}`;
      if (i < attempts) sleep(i * 15_000);
    }
  }
  const restored = acquire(acr, pool, want, az, { sleep, waitSeconds });
  if (!zero) return { ok: false, bounced: false, msg: `${acr}/${pool} scale to 0 NOT confirmed after ${attempts} attempts (last: ${down}). Restore: ${restored.msg}` };
  if (restored.code !== 0) return { ok: false, bounced: false, msg: `${acr}/${pool} read back 0, but did not return to ${want}: ${restored.msg}` };
  return { ok: true, bounced: true, msg: `${acr}/${pool} bounced: read back 0, then ${restored.msg}` };
}

/** Run ids recorded as cancelled, one per line, in every file of `dir`. */
export function readCancelledIds(dir) {
  if (!dir) return [];
  try {
    return readdirSync(dir)
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split(/\r?\n/))
      .filter((x) => /^[A-Za-z0-9_-]+$/.test(x));
  } catch (e) {
    if (e.code !== 'ENOENT') console.log(`::warning::could not read the cancelled-run record in ${dir} (${e.message}); no run is ignored.`);
    return [];
  }
}

function releaseOnce(acr, pool, az, { attempts, sleep, pollSeconds, settle, cancelled }) {
  const first = assessRelease(acr, pool, az, cancelled);
  if (first) return first;
  // Bounded retry (#5082): one transient ARM error must not leave the pool
  // billing. Each round is update + READ BACK; only a read-back of 0 passes.
  let last = 'no attempt ran';
  for (let i = 1; i <= attempts; i += 1) {
    // An unsettled pool rejects updates (RegistryStatusConflict, run
    // 51180110672), so wait it out as acquire() does.
    let cur = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
    let waitedNow = false;
    while (cur.ok && isUnsettled(cur.value?.provisioningState) && settle.spent() < settle.budget) {
      settle.state = cur.value.provisioningState;
      sleep(pollSeconds * 1000);
      settle.waited += pollSeconds;
      waitedNow = true;
      cur = az(['acr', 'agentpool', 'show', '-r', acr, '-n', pool]);
    }
    if (cur.ok) settle.state = cur.value?.provisioningState ?? settle.state;
    // A build may have started during a wait or a retry backoff: decide again
    // on fresh reads before every update that follows one.
    const again = waitedNow || i > 1 ? assessRelease(acr, pool, az, cancelled) : null;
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
    msg: `${acr}/${pool} scale-down NOT confirmed after ${attempts} attempts (last: ${last}; last observed provisioningState: ${settle.state}; waited ${settle.spent()}s of a ${settle.budget}s budget for it to settle). It is still billing. Run: az acr agentpool update -r ${acr} -n ${pool} --count 0`,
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
      cancelled: readCancelledIds(arg('--cancelled-dir') ?? process.env.ACR_CANCELLED_DIR),
      sleep: (ms) => spawnSync(process.execPath, ['-e', `setTimeout(()=>{},${ms})`]),
      now: Date.now,
    });
    console.log(r.code ? `::error::${r.msg}` : r.warn ? `::warning::${r.msg}` : r.msg);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ACR build pool release\n\n${r.msg}\n\nNote: if this run was CANCELLED or this job could not run, the pool may stay scaled up until the hourly acr-agentpool-reaper collects it.\n`);
    return r.code;
  }
  console.error('usage: acr-build-pool.mjs clamp <n> | release --acr A --pool P');
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
