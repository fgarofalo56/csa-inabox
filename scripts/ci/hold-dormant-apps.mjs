#!/usr/bin/env node
/**
 * hold-dormant-apps.mjs - keep a DORMANT Container App at zero running
 * replicas after the roll (#5876).
 *
 * WHY. loom-mirroring is dormant by design (#5764/#5786: minReplicas 0, no
 * ingress, no probes) because the Debezium image needs a Kafka broker no
 * boundary supplies. `az containerapp update --revision-suffix` still creates a
 * revision with no scale trigger (ScaledObjectCheckFailed: no triggers defined),
 * nothing scales it to zero, and one replica crash-loops on localhost:9092
 * (exit 2 every ~3 min), writing ~2.5M rows to ContainerAppConsoleLogs_CL in 80
 * minutes. Learn's default-scale-rule text says an app with no ingress, no
 * custom rule and no minReplicas "scales to zero"; the measured estate does not
 * (the old revision is held until the new one is ready, and a worker that
 * cannot start is never ready).
 *
 * MECHANISM. The native ARM `stop` action (POST .../containerApps/{n}/stop),
 * NOT revision deactivation: gov-stop-broken-apps.yml measured that a revision
 * deactivation is reactivated by Azure (run 49613582260) while `stop` holds
 * (runningStatus=Stopped, 0 replicas in ~20 s, 2026-12-15).
 *
 * ONE SOURCE OF TRUTH: DORMANT_APPS below. The roll steps ask this script
 * (`--is-dormant <app>`), so adding an app here is the only edit needed. A
 * guard test pins each entry to minReplicas 0 in admin-plane/main.bicep and to
 * min 0 in scripts/measure/estate-resume.mjs.
 *
 * Usage:
 *   node scripts/ci/hold-dormant-apps.mjs --list
 *   node scripts/ci/hold-dormant-apps.mjs --is-dormant <app>      (exit 0 yes, 1 no)
 *   node scripts/ci/hold-dormant-apps.mjs --plan --rg <rg> --app <app>  (prints update|skip)
 *   node scripts/ci/hold-dormant-apps.mjs --hold --rg <rg> --app <app>
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** Apps that must never keep a running replica until their blocker lands. */
export const DORMANT_APPS = Object.freeze(['loom-mirroring']);

export const isDormant = (app) => DORMANT_APPS.includes(app);

const API = 'api-version=2024-03-01';

/**
 * Decide the roll step for `app`. 'update' = roll the image as today. 'skip' =
 * dormant AND already Stopped: the image update is skipped (a decided, logged
 * skip; the effect of `az containerapp update` on a Stopped app is unmeasured
 * and a red roll is P0). Throws if runningStatus cannot be read (fail closed).
 */
export function planRoll({ app, rg, sub, az }) {
  if (!isDormant(app)) return { action: 'update', status: null };
  const id = `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.App/containerApps/${app}`;
  const status = az(['rest', '--method', 'get', '--url', `${id}?${API}`, '--query', 'properties.runningStatus', '-o', 'tsv']).trim();
  if (status === '') throw new Error(`runningStatus of ${app} read back empty; not guessing`);
  return { action: status === 'Stopped' ? 'skip' : 'update', status };
}

/**
 * Stop `app` and read it back. `az(args)` returns stdout (throws on non-zero).
 * Returns { app, held, status, replicas, reason }. `held` is true ONLY when the
 * read-back shows Stopped with zero active replicas; a non-dormant app is
 * never touched (held:false, reason 'not-dormant', no az call).
 */
export function holdDormantApp({ app, rg, sub, az, polls = 18, sleep = () => {} }) {
  if (!isDormant(app)) return { app, held: false, status: null, replicas: null, reason: 'not-dormant' };
  const id = `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.App/containerApps/${app}`;
  const read = () => {
    const status = az(['rest', '--method', 'get', '--url', `${id}?${API}`, '--query', 'properties.runningStatus', '-o', 'tsv']).trim();
    const reps = az(['rest', '--method', 'get', '--url', `${id}/revisions?${API}`, '--query',
      'sum(value[?properties.active].properties.replicas)', '-o', 'tsv']).trim();
    return { status, replicas: reps === '' ? NaN : Number(reps) };
  };
  if (read().status !== 'Stopped') az(['rest', '--method', 'post', '--url', `${id}/stop?${API}`, '-o', 'none']);
  let now = { status: 'unreadable', replicas: NaN };
  for (let i = 0; i < polls; i += 1) {
    now = read();
    if (now.status === 'Stopped' && now.replicas === 0) return { app, held: true, ...now, reason: 'stopped' };
    sleep(10000);
  }
  return { app, held: false, ...now, reason: 'not-stopped-after-poll' };
}

const realAz = (args) => execFileSync('az', args, { encoding: 'utf8', shell: process.platform === 'win32' });

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes('--list')) { console.log(DORMANT_APPS.join(' ')); return 0; }
  if (argv.includes('--is-dormant')) return isDormant(get('--is-dormant')) ? 0 : 1;
  if (argv.includes('--plan')) {
    const rg = get('--rg'); const app = get('--app');
    if (!rg || !app) { console.error('::error::--plan needs --rg and --app'); return 2; }
    if (!isDormant(app)) { console.log('update'); return 0; }
    try {
      const sub = realAz(['account', 'show', '--query', 'id', '-o', 'tsv']).trim();
      const p = planRoll({ app, rg, sub, az: realAz });
      if (p.action === 'skip') console.error(`dormant+stopped: ${app} image not rolled (no replicas; roll it when it is un-dormanted, #5799)`);
      console.log(p.action);
      return 0;
    } catch (e) {
      console.error(`::error::could not establish the running status of ${app}: ${String(e.message).slice(0, 300)}. Nothing was rolled for it.`);
      return 1;
    }
  }
  if (argv.includes('--hold')) {
    const rg = get('--rg'); const app = get('--app');
    if (!rg || !app) { console.error('::error::--hold needs --rg and --app'); return 2; }
    const sub = realAz(['account', 'show', '--query', 'id', '-o', 'tsv']).trim();
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const r = holdDormantApp({ app, rg, sub, az: realAz, sleep });
    if (r.held) { console.log(`VERIFIED ${app} runningStatus=${r.status} replicas=${r.replicas}`); return 0; }
    console.error(`::error::${app} is dormant but reads runningStatus=${r.status} replicas=${r.replicas} (${r.reason}) after the roll; a replica is still running.`);
    return 1;
  }
  console.error('usage: --list | --is-dormant <app> | --hold --rg <rg> --app <app>');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main(process.argv.slice(2)));
