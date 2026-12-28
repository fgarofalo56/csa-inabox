#!/usr/bin/env node
/**
 * Point the Console at loom-risingwave by app name, outside a bicep deploy.
 *
 * Container Apps documents `<app name>:<exposed port>` as the address of an
 * internal TCP app from the same environment
 * (learn.microsoft.com/azure/container-apps/ingress-overview#tcp). bicep sets that
 * value, but an image roll applies no template, so a Console that still holds the
 * FQDN form keeps it. This rewrites ONLY that form:
 *   - unset or empty stays as it is (the tier is opted out, or not wired);
 *   - an address that is not this app's FQDN stays as it is (someone's own).
 *
 *   node scripts/csa-loom/ensure-risingwave-address.mjs --rg <rg> [--console <app>] [--engine <app>]
 *
 * Running it again changes nothing. An estate without the engine is left alone;
 * any failure to read or write is an error, and exits 1.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const URL_ENV = 'LOOM_RISINGWAVE_URL';

/** The new value, or null when the current one must be left alone. */
export function replacement(current, engine) {
  const ingress = engine?.properties?.configuration?.ingress ?? {};
  const port = ingress.exposedPort || ingress.targetPort;
  if (!port) throw new Error(`${engine?.name}: no ingress port, so its address is unknown`);
  const host = String(current ?? '').trim().replace(/:\d+$/, '').toLowerCase();
  const isFqdnForm = host === String(ingress.fqdn ?? '').toLowerCase() || host.startsWith(`${engine.name}.internal.`);
  return host && isFqdnForm ? `${engine.name}:${port}` : null;
}

function runAz(args) {
  const r = spawnSync('az', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
}

/** The app from ARM, or null when ARM says that it is not there. */
function readApp(az, rg, name) {
  const r = az(['containerapp', 'show', '-g', rg, '-n', name, '-o', 'json']);
  if (r.status === 0) return JSON.parse(r.stdout);
  if (/ResourceNotFound/.test(r.stderr)) return null;
  throw new Error(`could not read container app ${name} in ${rg}: ${r.stderr.trim().slice(0, 300)}`);
}

export function ensureAddress(az, rg, consoleName, engineName) {
  const engine = readApp(az, rg, engineName);
  if (!engine) return `${engineName} is not on this estate; nothing to do`;
  const app = readApp(az, rg, consoleName);
  if (!app) throw new Error(`${consoleName} is not in ${rg}`);
  const current = (app.properties?.template?.containers?.[0]?.env ?? []).find((e) => e.name === URL_ENV)?.value;
  const next = replacement(current, engine);
  if (!next) return `${URL_ENV} on ${consoleName} is left as it is`;
  const r = az(['containerapp', 'update', '-g', rg, '-n', consoleName, '--set-env-vars', `${URL_ENV}=${next}`, '-o', 'none']);
  if (r.status !== 0) throw new Error(`could not set ${URL_ENV} on ${consoleName}: ${r.stderr.trim().slice(0, 300)}`);
  return `${URL_ENV} on ${consoleName} now uses the app name`;
}

function main(argv) {
  const opts = { '--console': 'loom-console', '--engine': 'loom-risingwave', '--rg': '' };
  for (let i = 0; i < argv.length; i += 2) {
    if (!(argv[i] in opts) || !argv[i + 1]) throw new Error(`bad argument ${argv[i]}`);
    opts[argv[i]] = argv[i + 1];
  }
  if (!opts['--rg']) throw new Error('--rg is required');
  console.log(`[risingwave-address] ${ensureAddress(runAz, opts['--rg'], opts['--console'], opts['--engine'])}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exitCode = 1;
  }
}
