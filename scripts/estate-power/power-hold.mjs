#!/usr/bin/env node
/**
 * power-hold.mjs - set or clear a bounded POWER HOLD (#5691) so the estate pause and
 * the idle auto-pause leave a resource up: tag `loom-power-hold=<ISO-8601 UTC expiry>`,
 * capped at 12 h from now. Used by the LHDS lanes that run while the admin plane is
 * PAUSED, and by an operator for a manual work session (SQL pool, stamp AKS, airflow).
 *
 *   node scripts/estate-power/power-hold.mjs set   (--resource-id <id> | --stamp-rg <rg>) --minutes <n> [--ensure-running] [--missing-ok]
 *   node scripts/estate-power/power-hold.mjs clear (--resource-id <id> | --stamp-rg <rg>) [--missing-ok]
 *
 * --stamp-rg resolves every stamp AKS (lhds-stamp tag) in that rg-csa-loom-health-* group.
 * --ensure-running starts a Stopped AKS and waits for Running (bounded).
 * --missing-ok: zero clusters in --stamp-rg is a notice (a greenfield deploy), not a failure.
 * Uses the logged-in az session (Commercial or Gov cloud, whichever is active).
 * Exit: 0 established (read back), 1 not established, 2 usage.
 *
 * PUBLICATION-SINKS: 2
 */
import { pathToFileURL } from 'node:url';
import { clearHold, resolveHoldTargets, setHold } from './hourly-compute.mjs';
import { sanitizeLine } from './token.mjs';

export function parseHoldArgs(argv) {
  const o = { cmd: argv[0], resourceId: null, stampRg: null, minutes: null, ensureRunning: false, missingOk: false };
  if (o.cmd !== 'set' && o.cmd !== 'clear') throw new Error('first argument must be set or clear');
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => { i += 1; if (i >= argv.length) throw new Error(`${a} needs a value`); return argv[i]; };
    if (a === '--resource-id') o.resourceId = val();
    else if (a === '--stamp-rg') o.stampRg = val();
    else if (a === '--minutes') o.minutes = Number(val());
    else if (a === '--ensure-running') o.ensureRunning = true;
    else if (a === '--missing-ok') o.missingOk = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.resourceId === !o.stampRg) throw new Error('exactly one of --resource-id or --stamp-rg is required');
  if (o.cmd === 'set' && !(Number.isFinite(o.minutes) && o.minutes > 0)) throw new Error('set needs --minutes <positive number>');
  return o;
}

export async function main(argv, deps = {}) {
  const out = deps.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = deps.err ?? ((s) => process.stderr.write(`${s}\n`));
  let o;
  try { o = parseHoldArgs(argv); } catch (e) { err(`ERROR: ${e.message}`); return 2; }
  const t = await resolveHoldTargets(o, deps);
  if (!t.ok) { err(`ERROR: ${sanitizeLine(t.message)}. Nothing was changed.`); return 1; }
  if (t.ids.length === 0) {
    if (o.missingOk) { out(`no stamp AKS in ${o.stampRg} (Resource Graph read); nothing to ${o.cmd}.`); return 0; }
    err(`ERROR: no stamp AKS (lhds-stamp tag) found in ${o.stampRg}; nothing to ${o.cmd}. Pass --missing-ok where a greenfield stamp is expected.`);
    return 1;
  }
  let ok = true;
  for (const id of t.ids) {
    const r = o.cmd === 'set' ? await setHold({ id, minutes: o.minutes, ensureRunning: o.ensureRunning }, deps) : await clearHold({ id }, deps);
    for (const l of r.lines) (l.startsWith('ERROR') ? err : out)(l.startsWith('::warning::') ? `::warning::${sanitizeLine(l.slice(11))}` : sanitizeLine(l));
    ok = ok && r.ok;
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
