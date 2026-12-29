#!/usr/bin/env node
/**
 * Give each internal service the key that proves the Console is calling it.
 *
 * Bicep sets the key (`callerKey` in admin-plane/main.bicep), but an image roll applies no
 * template, and a service without a key refuses every call. This script works out the same
 * values from the internal token the running Console holds and writes the missing ones.
 * Running it again changes nothing. It never prints a key.
 *
 *   node scripts/csa-loom/ensure-caller-keys.mjs --rg <rg> [--console <app>] [--only <app>]
 */
import { fileURLToPath } from 'node:url';
import { armGuid, ensureApp, readApp, readSecret, runAz, TOKEN_SECRET } from './ensure-flight-ticket-secret.mjs';

/** The Container Apps that check their caller. `InternalService` in service-caller.ts lists the same. */
export const SERVICES = ['loom-dbt-runner', 'loom-transform-runner', 'loom-wrangler-host', 'loom-migrate', 'loom-prpt-renderer', 'loom-directlake', 'loom-onelake'];
const NAMES = { secret: 'caller-key', env: 'LOOM_CALLER_KEY', idEnv: 'LOOM_CALLER_KEY_ID' };

export const callerKey = (internalToken, service) => armGuid(internalToken, `loom-caller-${service}-v1`);

const log = (line) => process.stderr.write(`[caller-keys] ${line}\n`);

export function main(argv, { az = runAz, env = process.env, print = (s) => process.stdout.write(s) } = {}) {
  const o = { rg: '', console: 'loom-console', only: '' };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].slice(2);
    if (!argv[i].startsWith('--') || !(name in o) || !argv[i + 1]) throw new Error(`unknown argument '${argv[i]}'`);
    o[name] = argv[i + 1];
  }
  if (!o.rg) throw new Error('--rg <resource group> is required');
  if (o.only && !SERVICES.includes(o.only)) throw new Error(`--only must be one of ${SERVICES.join(', ')}`);
  const consoleApp = readApp(az, o.rg, o.console);
  if (!consoleApp) throw new Error(`${o.console} is not in ${o.rg}, so its internal token cannot be read`);
  const token = readSecret(az, o.rg, consoleApp, TOKEN_SECRET);
  if (!token) throw new Error(`${o.console} has no '${TOKEN_SECRET}' secret. Deploy admin-plane/main.bicep, which sets it`);
  for (const name of o.only ? [o.only] : SERVICES) {
    const app = readApp(az, o.rg, name);
    if (!app) { log(`${name}: not in ${o.rg}`); continue; }
    const key = callerKey(token, name);
    if (env.GITHUB_ACTIONS) print(`::add-mask::${key}\n`);
    log(`${name}: ${ensureApp(az, o.rg, app, key, NAMES) ? 'key written' : 'already has the key'}`);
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
