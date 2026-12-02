#!/usr/bin/env node
/**
 * post-roll-health-gate — the BLOCKING post-roll health probe for the six apps
 * the immutable-tag roll (#5524) newly moves onto a commit-SHA image.
 *
 * WHY. Until #5524 nothing rolled mcp-bridge, wrangler-host, dbt-runner,
 * transform-runner, duckdb or migrate, so a broken image for one of them could
 * never surface. The operator approved widening the roll set ON CONDITION that
 * the post-roll probe covers them, so a broken one turns the roll red.
 * .github/scripts/fiab-post-provision-validate.sh only gates loom-console and
 * reports every other app informationally; this gate is the blocking half.
 *
 * HOW IT REACHES THE APPS. Every Loom app has VNet-internal ingress, so a
 * runner cannot curl them. Like fiab-post-provision-validate.sh it runs the
 * request INSIDE the replica (`az containerapp exec`, TTY faked via script(1),
 * payload shipped as one base64 argv token because the slim images carry no
 * curl). A scale-to-zero app (minReplicas 0) has no replica to exec into, so
 * it is probed THROUGH a running loom-console replica instead: exec into the
 * console and request the app's INTERNAL FQDN health URL (read from ARM
 * `properties.configuration.ingress.fqdn`, never hard-coded). That request goes
 * over the environment's internal ingress and WAKES the app through its HTTP
 * scale rule, so the gate sees a real status, retried until a deadline that
 * covers a cold start. There is NO revision-state-only pass: if the console
 * exec itself fails the app is UNVERIFIED and the gate FAILS (R6).
 *
 * FAIL CLOSED. An app that is not healthy, whose health could not be
 * established, or whose ARM lookup errored, fails the gate and the output names
 * the app and what was seen. The only non-failing non-200 outcome is ARM
 * answering ResourceNotFound (this estate does not carry the app - the roll
 * itself skips it the same way), and it is printed as ABSENT, not omitted.
 *
 * Usage: node scripts/ci/post-roll-health-gate.mjs --rg <resource-group>
 *          [--retries 12] [--interval 20]
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * The covered apps. `path`/`port` are read from each app's own source:
 *   loom-mcp-bridge       apps/fiab-mcp-bridge/Dockerfile HEALTHCHECK (and src/server.mjs:163)
 *   loom-wrangler-host    apps/fiab-wrangler-host/app/main.py  @app.get("/healthz")
 *   loom-dbt-runner       apps/fiab-dbt-runner/app/main.py     @app.get("/health")
 *   loom-transform-runner apps/loom-transform-runner/app/main.py @app.get("/health")
 *   loom-duckdb           apps/loom-duckdb/app/main.py         @app.get("/health")  (Flight SQL :8815 is not HTTP)
 *   loom-migrate          apps/loom-migrate/app/main.py        @app.get("/health")
 * Every Dockerfile EXPOSEs / serves 8080.
 */
export const HEALTH_TARGETS = Object.freeze([
  { app: 'loom-mcp-bridge', path: '/.well-known/health', port: 8080 },
  { app: 'loom-wrangler-host', path: '/healthz', port: 8080 },
  { app: 'loom-dbt-runner', path: '/health', port: 8080 },
  { app: 'loom-transform-runner', path: '/health', port: 8080 },
  { app: 'loom-duckdb', path: '/health', port: 8080 },
  { app: 'loom-migrate', path: '/health', port: 8080 },
  // #5524 — apps/fiab-prpt-renderer/app.py `@app.get("/api/health")`; gunicorn binds 8080.
  { app: 'loom-prpt-renderer', path: '/api/health', port: 8080 },
]);

const SAFE_NAME = /^[A-Za-z0-9._()-]+$/;
const SAFE_FQDN = /^[A-Za-z0-9.-]+$/;
export const CONSOLE_APP = 'loom-console';

/** The exact internal health URL the console requests. Throws on an unsafe FQDN. */
export function buildInternalUrl(fqdn, path) {
  if (typeof fqdn !== 'string' || !SAFE_FQDN.test(fqdn)) throw new Error(`refusing to probe unsafe ingress fqdn ${JSON.stringify(fqdn)}`);
  return `https://${fqdn}${path}`;
}

/** Exec command that makes a RUNNING console replica GET `url` with node fetch. */
export function buildConsoleFetchCommand(rg, url) {
  if (!SAFE_NAME.test(rg)) throw new Error(`refusing to build a shell command from unsafe name ${JSON.stringify(rg)}`);
  const njs = `fetch('${url}',{signal:AbortSignal.timeout(40000)}).then((r)=>console.log('HCODE',r.status)).catch(()=>console.log('HCODE ERR'));`;
  const b64 = Buffer.from(njs).toString('base64');
  return `az containerapp exec --resource-group ${rg} --name ${CONSOLE_APP} --command "node -e eval(atob(process.argv[1])) ${b64}"`;
}

/** Request `url` from inside the console. Returns '200' | '500' | 'ERR' | '' (exec itself produced nothing). */
export function consoleFetch(rg, url) {
  const r = spawnSync('script', ['-qec', buildConsoleFetchCommand(rg, url), '/dev/null'], { encoding: 'utf8', timeout: 120_000 });
  const m = /HCODE ([0-9A-Z]+)/.exec(String(r.stdout || '').replace(/\r/g, ''));
  return m ? m[1] : '';
}

/** Build the quote-free in-replica probe command (same shape as the shell gate). */
export function buildExecCommands(rg, target) {
  for (const v of [rg, target.app]) {
    if (!SAFE_NAME.test(v)) throw new Error(`refusing to build a shell command from unsafe name ${JSON.stringify(v)}`);
  }
  const url = `http://127.0.0.1:${target.port}${target.path}`;
  const njs = `const h=require('http');h.get('${url}',{timeout:8000},(r)=>{console.log('HCODE',r.statusCode);r.resume();}).on('error',()=>console.log('HCODE ERR'));`;
  const pys = `import urllib.request\ntry:\n    print('HCODE', urllib.request.urlopen('${url}', timeout=8).status)\nexcept Exception:\n    print('HCODE ERR')`;
  const nb64 = Buffer.from(njs).toString('base64');
  const pb64 = Buffer.from(pys).toString('base64');
  const base = `az containerapp exec --resource-group ${rg} --name ${target.app} --command`;
  return [
    `${base} "node -e eval(atob(process.argv[1])) ${nb64}"`,
    `${base} "python -c exec(__import__('base64').b64decode('${pb64}'))"`,
  ];
}

/** Default in-replica probe: node first, then python. Returns '200' | '503' | 'ERR' | '' (no output). */
export function execProbe(rg, target) {
  for (const cmd of buildExecCommands(rg, target)) {
    const r = spawnSync('script', ['-qec', cmd, '/dev/null'], { encoding: 'utf8', timeout: 90_000 });
    const m = /HCODE ([0-9A-Z]+)/.exec(String(r.stdout || '').replace(/\r/g, ''));
    if (m) return m[1];
  }
  return '';
}

/** `az <args> -o json`; returns { ok, json, text }. */
export function azJson(args) {
  const r = spawnSync('az', [...args, '-o', 'json'], { encoding: 'utf8', timeout: 120_000 });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status !== 0) return { ok: false, text };
  try {
    return { ok: true, json: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, text: `unparseable az output: ${text.slice(0, 200)}` };
  }
}

/**
 * Judge one app. Pure over `deps` so tests drive every branch.
 * deps: { az(args) -> {ok,json,text}, exec(target) -> string,
 *         consoleFetch(url) -> string, sleep(ms), now() -> ms }
 * @returns {{app:string, verdict:'healthy'|'absent'|'unhealthy', detail:string}}
 */
export function judgeApp(rg, target, deps, { retries = 12, intervalMs = 20_000, deadlineMs = 120_000 } = {}) {
  const { app, path, port } = target;
  const show = deps.az(['containerapp', 'show', '-g', rg, '-n', app]);
  if (!show.ok) {
    if (/ResourceNotFound|could not be found|was not found/i.test(show.text || '')) {
      return { app, verdict: 'absent', detail: `ARM answered ResourceNotFound for ${app} in ${rg}; this estate does not carry it, nothing to probe` };
    }
    return { app, verdict: 'unhealthy', detail: `could not establish whether ${app} exists (az said: ${String(show.text).slice(0, 200).trim()}); refusing to skip it` };
  }
  const props = show.json?.properties ?? {};
  const rev = props.latestRevisionName;
  const minReplicas = props.template?.scale?.minReplicas ?? 0;

  const ctx = `revision ${rev ?? '?'}, minReplicas=${minReplicas}`;

  if (minReplicas === 0) {
    // PRIMARY signal for a scale-to-zero app: request its INTERNAL FQDN health
    // URL from inside a running console replica. The request wakes the app via
    // its HTTP scale rule; retry until the deadline covers a cold start.
    const fqdn = props.configuration?.ingress?.fqdn;
    if (!fqdn) {
      return { app, verdict: 'unhealthy', detail: `${app} reports no ingress fqdn in ARM, so there is no health surface to reach (${ctx}); UNVERIFIED, failing closed` };
    }
    const url = buildInternalUrl(fqdn, path);
    const t0 = deps.now();
    let last = '';
    let attempt = 0;
    for (;;) {
      attempt++;
      last = deps.consoleFetch(url);
      if (last === '200') return { app, verdict: 'healthy', detail: `GET ${url} -> 200 via a running ${CONSOLE_APP} replica (attempt ${attempt}, scale-to-zero app woken)` };
      if (deps.now() - t0 + intervalMs >= deadlineMs) break;
      deps.sleep(intervalMs);
    }
    const seen = last === ''
      ? `the ${CONSOLE_APP} exec returned no HTTP status at all, so the app is UNVERIFIED (R6: failing closed, not passing on revision state)`
      : last === 'ERR' ? 'the request from the console errored (connection refused/reset/timeout)' : `HTTP ${last}`;
    return { app, verdict: 'unhealthy', detail: `GET ${url} after ${attempt} attempts over ${Math.round((deps.now() - t0) / 1000)}s: ${seen} (${ctx})` };
  }

  // minReplicas >= 1: a replica exists, so probe it in-replica.
  let last = '';
  for (let i = 1; i <= retries; i++) {
    last = deps.exec(target);
    if (last === '200') return { app, verdict: 'healthy', detail: `GET ${path} :${port} -> 200 in-replica (attempt ${i}, revision ${rev})` };
    if (i < retries) deps.sleep(intervalMs);
  }
  const revShow = rev ? deps.az(['containerapp', 'revision', 'show', '-g', rg, '--revision', rev]) : { ok: false, text: 'no latestRevisionName' };
  const rp = revShow.ok ? revShow.json?.properties ?? {} : {};
  const seen = last === '' ? 'no HTTP status came back (exec transport failed or the replica is not running)' : `HTTP ${last}`;
  return { app, verdict: 'unhealthy', detail: `GET ${path} :${port} after ${retries} attempts: ${seen} (${ctx}, runningState=${rp.runningState ?? 'unknown'}, healthState=${rp.healthState ?? 'unknown'}, replicas=${rp.replicas ?? 0})` };
}

export function runGate(rg, deps, opts, targets = HEALTH_TARGETS) {
  const results = targets.map((t) => judgeApp(rg, t, deps, opts));
  return { results, failed: results.filter((r) => r.verdict === 'unhealthy') };
}

function main(argv) {
  const get = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const rg = get('--rg');
  if (!rg) { console.error('::error::post-roll-health-gate: --rg is required'); return 2; }
  const retries = Number(get('--retries', '12'));
  const intervalMs = Number(get('--interval', '20')) * 1000;
  const deps = {
    az: azJson,
    exec: (t) => execProbe(rg, t),
    consoleFetch: (url) => consoleFetch(rg, url),
    now: () => Date.now(),
    sleep: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
  };
  const { results, failed } = runGate(rg, deps, { retries, intervalMs });
  console.log(`-- post-roll health gate: ${results.length} app(s) (${rg}) --`);
  for (const r of results) {
    const mark = { healthy: 'OK    ', absent: 'ABSENT', unhealthy: 'FAIL  ' }[r.verdict];
    console.log(`  ${mark} ${r.app}: ${r.detail}`);
    if (r.verdict === 'unhealthy') console.log(`::error::${r.app} is not healthy after the roll: ${r.detail}`);
    if (r.verdict === 'absent') console.log(`::warning::${r.app}: ${r.detail}`);
  }
  if (failed.length) {
    console.log(`::error::post-roll health gate FAILED for ${failed.map((f) => f.app).join(', ')}. The roll is NOT validated.`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
