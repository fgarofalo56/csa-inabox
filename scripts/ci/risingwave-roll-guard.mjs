#!/usr/bin/env node
/**
 * risingwave-roll-guard — may a new loom-risingwave revision be created?
 *
 * WHY. RisingWave keeps view, source and sink DEFINITIONS in its meta store.
 * apps/loom-risingwave/scripts/entrypoint.sh always puts that in a SQLite file
 * under the store directory (LOOM_RW_STORE_DIRECTORY, default /root/.risingwave).
 * RW_STATE_STORE moves only the streaming state, not the definitions. So unless
 * the store directory sits on a persistent volume, any new revision starts an
 * empty engine and every saved object is gone.
 *
 * The answer is read from the LIVE app, never from bicep:
 *   roll   durable, or the app does not exist, or the loss was accepted
 *   hold   the app exists and is not durable
 *   (exit 1) the app could not be read. Unknown is never "safe to roll", and the
 *   accept flag does not cover it.
 *
 * A persistent volume is necessary, not sufficient: Container Apps starts the new
 * replica before stopping the old one, so a design that adds the volume also has
 * to keep two engines from writing one store.
 *
 * Usage:
 *   node risingwave-roll-guard.mjs --rg <rg> [--app loom-risingwave]
 *        [--accept-view-loss true]      prints `roll` or `hold`
 *   node risingwave-roll-guard.mjs --rg <rg> --verify
 *        waits until the latest revision is the ready one, else exit 1
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { classify } from './deploy-classify.mjs';

export const DEFAULT_APP = 'loom-risingwave';
export const DEFAULT_STORE_DIR = '/root/.risingwave';
const PERSISTENT_VOLUMES = new Set(['azurefile', 'nfsazurefile']);

const trimSlash = (p) => String(p).replace(/(?<=.)\/+$/, '');
const under = (path, mount) => {
  const p = trimSlash(path);
  const m = trimSlash(mount);
  return m !== '' && (p === m || p.startsWith(`${m}/`));
};

/**
 * Does the live app keep BOTH the meta store and the state store outside its replica?
 * @param {object} app `az containerapp show -o json`
 * @returns {{durable: boolean, reason: string}}
 */
export function judgeDurability(app) {
  const template = app?.properties?.template;
  const container = template?.containers?.[0];
  if (!container) throw new Error('the app JSON has no container, so its storage cannot be read');
  const env = Object.fromEntries((container.env ?? []).map((e) => [e.name, e.value ?? '']));
  const persistent = new Set(
    (template.volumes ?? [])
      .filter((v) => PERSISTENT_VOLUMES.has(String(v.storageType).toLowerCase()))
      .map((v) => v.name),
  );
  const mounts = (container.volumeMounts ?? [])
    .filter((m) => persistent.has(m.volumeName))
    .map((m) => m.mountPath);
  const onVolume = (path) => mounts.some((m) => under(path, m));

  const storeDir = env.LOOM_RW_STORE_DIRECTORY || DEFAULT_STORE_DIR;
  if (!onVolume(storeDir)) {
    return {
      durable: false,
      reason: `the meta store (view, source and sink definitions) is under ${storeDir}, which is not on a persistent volume`,
    };
  }
  const state = env.RW_STATE_STORE ?? '';
  if (/^(hummock\+)?memory/i.test(state)) {
    return { durable: false, reason: 'RW_STATE_STORE is an in-memory store' };
  }
  const local = /^(?:hummock\+)?fs:\/\/(.*)$/i.exec(state);
  if (local && !onVolume(local[1])) {
    return { durable: false, reason: 'RW_STATE_STORE is a local path that is not on a persistent volume' };
  }
  return { durable: true, reason: 'the meta store and the state store are both outside the replica' };
}

/** `az containerapp show`, with absence told apart from an unreadable answer. */
export function readApp(rg, app, run = defaultRun) {
  const r = run(['containerapp', 'show', '-g', rg, '-n', app, '-o', 'json']);
  if (r.status !== 0) {
    // The same test the roll loop uses for absence, so the two cannot disagree.
    if (classify(r.stderr || '').signalId === 'config.resource-not-found') return { present: false };
    throw new Error(`could not read ${app} in ${rg} (az exit ${r.status}): ${String(r.stderr || '').slice(0, 300).trim()}`);
  }
  return { present: true, app: JSON.parse(r.stdout) };
}

/** @returns {{decision: 'roll'|'hold', reason: string}} */
export function decide(read, acceptViewLoss) {
  if (!read.present) return { decision: 'roll', reason: 'the app does not exist, so there is nothing to lose' };
  const { durable, reason } = judgeDurability(read.app);
  if (durable) return { decision: 'roll', reason };
  if (acceptViewLoss) {
    return { decision: 'roll', reason: `LOSS ACCEPTED: ${reason}. Every saved view, source, sink and table will be deleted` };
  }
  return { decision: 'hold', reason };
}

/** Wait for the newest revision to be the ready one. */
export async function verifyRoll(rg, app, { run = defaultRun, sleep, attempts = 60, intervalMs = 15_000 } = {}) {
  const wait = sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  let seen = 'nothing was read';
  for (let i = 0; i < attempts; i++) {
    try {
      const read = readApp(rg, app, run);
      const p = read.app?.properties ?? {};
      if (p.latestRevisionName && p.latestRevisionName === p.latestReadyRevisionName) {
        return { ready: true, detail: p.latestRevisionName };
      }
      seen = `latest=${p.latestRevisionName ?? '?'} ready=${p.latestReadyRevisionName ?? '?'}`;
    } catch (e) {
      seen = e.message;
    }
    if (i + 1 < attempts) await wait(intervalMs);
  }
  return { ready: false, detail: seen };
}

function defaultRun(args) {
  return spawnSync('az', args, { encoding: 'utf8', timeout: 120_000, shell: process.platform === 'win32' });
}

function parseArgs(argv) {
  const out = { app: DEFAULT_APP, accept: false, verify: false, rg: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rg') out.rg = argv[++i] ?? '';
    else if (argv[i] === '--app') out.app = argv[++i] ?? '';
    else if (argv[i] === '--accept-view-loss') out.accept = argv[++i] === 'true';
    else if (argv[i] === '--verify') out.verify = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!out.rg || !out.app) throw new Error('--rg is required');
  return out;
}

async function main(argv) {
  const a = parseArgs(argv);
  if (a.verify) {
    const v = await verifyRoll(a.rg, a.app);
    if (!v.ready) {
      console.error(`::error::${a.app}: the new revision did not become ready (${v.detail}).`);
      return 1;
    }
    console.error(`${a.app}: revision ${v.detail} is ready.`);
    return 0;
  }
  const d = decide(readApp(a.rg, a.app), a.accept);
  if (d.decision === 'hold') {
    console.error(
      `::warning::${a.app} was NOT updated: ${d.reason}. A new revision would delete every saved view, source, sink and table. ` +
        'List them first with the risingwave-object-list workflow. To update anyway, dispatch with accept_risingwave_view_loss=true.',
    );
  } else {
    console.error(`${d.reason.startsWith('LOSS ACCEPTED') ? '::warning::' : ''}${a.app}: ${d.reason}.`);
  }
  console.log(d.decision);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(`::error::${e.message}. Nothing is known about its storage, so it must not be updated.`);
      process.exitCode = 1;
    },
  );
}
