#!/usr/bin/env node
/**
 * Give the Console and loom-duckdb the key they share, outside a bicep deploy.
 *
 * loom-duckdb runs a query only when the Console signed it, and accepts only
 * signed Flight tickets (`apps/loom-duckdb/app/tickets.py`). Bicep sets the key
 * on both apps (`loomFlightTicketSecret` in admin-plane/main.bicep), but an image
 * roll applies no template. This script computes the SAME value, from the
 * internal token the running Console holds, and writes it where it is missing.
 * Running it again changes nothing.
 *
 *   node scripts/csa-loom/ensure-flight-ticket-secret.mjs --rg <rg> [--console <app>] [--engine <app>]
 *   node scripts/csa-loom/ensure-flight-ticket-secret.mjs --github-env --rg <rg> [--console <app>]
 *
 * `--github-env` changes no app. It writes LOOM_FLIGHT_TICKET_SECRET to
 * $GITHUB_ENV for a bicep deploy of the module, and prints only the mask, which
 * the runner reads from stdout: do not redirect it.
 *
 * It never prints the key or the token. An estate without the engine is left
 * alone; any other failure to read or write is an error, and exits 1.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SECRET_NAME = 'flight-ticket-secret';
export const SECRET_ENV = 'LOOM_FLIGHT_TICKET_SECRET';
export const KEY_ID_ENV = 'LOOM_FLIGHT_TICKET_KEY_ID';
export const TOKEN_SECRET = 'loom-internal-token';
const PURPOSE = 'loom-flight-ticket-v1';

/** ARM's and bicep's `guid(...)`: a version 5 UUID of the values joined with `-`. */
export function armGuid(...values) {
  const namespace = Buffer.from('11fb06fb712d4ddd98c7e71bbd588830', 'hex');
  const h = createHash('sha1').update(namespace).update(values.join('-'), 'utf8').digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export const ticketSecret = (internalToken) => armGuid(internalToken, PURPOSE);

export function runAz(args) {
  const r = spawnSync('az', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
}

const log = (line) => process.stderr.write(`[flight-ticket-secret] ${line}\n`);

/** The app from ARM, or null when ARM says that it is not there. */
export function readApp(az, rg, name) {
  const r = az(['containerapp', 'show', '-g', rg, '-n', name, '-o', 'json']);
  if (r.status === 0) return JSON.parse(r.stdout);
  if (/ResourceNotFound|ResourceGroupNotFound/.test(r.stderr)) return null;
  throw new Error(`could not read container app ${name} in ${rg}: ${r.stderr.trim()}`);
}

/** The value of a secret the app declares, or '' when it declares none. */
export function readSecret(az, rg, app, name) {
  if (!(app.properties?.configuration?.secrets ?? []).some((s) => s.name === name)) return '';
  const r = az(['containerapp', 'secret', 'show', '-g', rg, '-n', app.name, '--secret-name', name, '--query', 'value', '-o', 'tsv']);
  if (r.status !== 0) throw new Error(`could not read secret ${name} of ${app.name}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

function must(r, what) {
  if (r.status !== 0) throw new Error(`could not ${what}: ${r.stderr.trim()}`);
}

const TICKET = { secret: SECRET_NAME, env: SECRET_ENV, idEnv: KEY_ID_ENV };

/** Put `key` on one app. Returns whether it changed the app. */
export function ensureApp(az, rg, app, key, names = TICKET) {
  const env = app.properties?.template?.containers?.[0]?.env ?? [];
  const bound = env.some((e) => e.name === names.env && e.secretRef === names.secret);
  if (bound && readSecret(az, rg, app, names.secret) === key) return false;
  must(az(['containerapp', 'secret', 'set', '-g', rg, '-n', app.name, '--secrets', `${names.secret}=${key}`, '-o', 'none']),
    `write secret ${names.secret} on ${app.name}`);
  // Container Apps starts a revision for a changed variable, not for a changed secret.
  const keyId = createHash('sha256').update(key).digest('hex').slice(0, 13);
  must(az(['containerapp', 'update', '-g', rg, '-n', app.name, '--set-env-vars',
    `${names.env}=secretref:${names.secret}`, `${names.idEnv}=${keyId}`, '-o', 'none']), `set ${names.env} on ${app.name}`);
  return true;
}

function parse(argv) {
  const o = { rg: '', console: 'loom-console', engine: 'loom-duckdb', githubEnv: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--github-env') o.githubEnv = true;
    else if (['--rg', '--console', '--engine'].includes(argv[i]) && argv[i + 1]) { o[argv[i].slice(2)] = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument '${argv[i]}'`);
  }
  if (!o.rg) throw new Error('--rg <resource group> is required');
  return o;
}

export function main(argv, { az = runAz, env = process.env, print = (s) => process.stdout.write(s) } = {}) {
  const o = parse(argv);
  if (o.githubEnv && !env.GITHUB_ENV) throw new Error('--github-env needs $GITHUB_ENV, which exists only in a GitHub Actions step');
  const engine = o.githubEnv ? null : readApp(az, o.rg, o.engine);
  if (!o.githubEnv && !engine) {
    log(`${o.engine} is not in ${o.rg}, so there is nothing to share a key with.`);
    return;
  }
  const consoleApp = readApp(az, o.rg, o.console);
  if (!consoleApp) throw new Error(`${o.console} is not in ${o.rg}, so its internal token cannot be read`);
  const token = readSecret(az, o.rg, consoleApp, TOKEN_SECRET);
  if (!token) throw new Error(`${o.console} has no '${TOKEN_SECRET}' secret. Deploy admin-plane/main.bicep, which sets it`);
  const key = ticketSecret(token);
  if (env.GITHUB_ACTIONS) print(`::add-mask::${key}\n`);
  if (o.githubEnv) {
    appendFileSync(env.GITHUB_ENV, `${SECRET_ENV}=${key}\n`);
    log(`wrote ${SECRET_ENV} to the job environment.`);
    return;
  }
  // The Console first: the engine that runs now accepts a signed request too.
  for (const app of [consoleApp, engine]) {
    log(`${app.name}: ${ensureApp(az, o.rg, app, key) ? 'key written' : 'already has the key'}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    log(`ERROR: ${e.message}.`);
    process.exit(1);
  }
}
