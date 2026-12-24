#!/usr/bin/env node
/**
 * Stop before loom-duckdb is rolled when the running Console does not sign its
 * calls to it. The engine answers only signed calls
 * (`apps/loom-duckdb/app/tickets.py`), so the Console is rolled first.
 *
 *   node scripts/csa-loom/assert-console-signs-queries.mjs --rg <rg> [--console <app>]
 *
 * The image tag of the ready revision is the commit it was built from
 * (gov-console-roll.yml). The signing code is looked for in that commit, so the
 * checkout needs its history (`fetch-depth: 0`). When the commit cannot be found
 * the script says so, and exits 1 too.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SIGNING_FILE = 'apps/fiab-console/lib/azure/flight-sql-client.ts';
export const SIGNING_TEXT = "'x-loom-caller'";
const NEXT = 'Run gov-console-roll.yml, wait until its new revision is ready, then run this workflow again. Nothing was built or changed.';

function runCommand(command, args) {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
}

/** The image of the revision that serves requests. */
function liveImage(run, rg, app) {
  const az = (args, what) => {
    const r = run('az', args);
    if (r.status !== 0) throw new Error(`Could not read ${what}, so it is not known whether the Console signs its queries: ${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  const revision = az(['containerapp', 'show', '-g', rg, '-n', app, '--query', 'properties.latestReadyRevisionName', '-o', 'tsv'], `container app ${app} in ${rg}`);
  if (!revision) throw new Error(`${app} in ${rg} has no ready revision. ${NEXT}`);
  return az(['containerapp', 'revision', 'show', '-g', rg, '-n', app, '--revision', revision, '--query', 'properties.template.containers[0].image', '-o', 'tsv'], `revision ${revision} of ${app}`);
}

/** Returns the commit of the running Console, or throws the reason to stop. */
export function main(argv, { run = runCommand } = {}) {
  const value = (name) => { const i = argv.indexOf(name); return i < 0 ? '' : argv[i + 1] ?? ''; };
  const rg = value('--rg');
  const app = value('--console') || 'loom-console';
  if (!rg) throw new Error('--rg <resource group> is required.');
  const image = liveImage(run, rg, app);
  const tag = /:([0-9a-f]{7,40})$/.exec(image)?.[1];
  if (!tag) throw new Error(`The running ${app} uses image '${image}', whose tag is not a commit, so it is not known whether it signs its queries. ${NEXT}`);
  if (run('git', ['cat-file', '-e', `${tag}^{commit}`]).status !== 0) {
    throw new Error(`The running ${app} was built from commit ${tag}, which this checkout does not have, so it is not known whether it signs its queries. ${NEXT}`);
  }
  const file = run('git', ['show', `${tag}:${SIGNING_FILE}`]);
  if (file.status !== 0 || !file.stdout.includes(SIGNING_TEXT)) {
    throw new Error(`The running ${app} was built from commit ${tag}, which does not sign its calls to loom-duckdb, and the new engine refuses unsigned calls. ${NEXT}`);
  }
  return tag;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    console.log(`::notice::The running Console (commit ${main(process.argv.slice(2))}) signs its calls to loom-duckdb.`);
  } catch (e) {
    console.log(`::error::${e.message}`);
    process.exit(1);
  }
}
