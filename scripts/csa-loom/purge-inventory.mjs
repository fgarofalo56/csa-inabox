#!/usr/bin/env node
/**
 * purge-inventory.mjs -- the READS behind the UAT workspace purge (#5611, #5615).
 * READ-ONLY: every az call is a list/show and the only Cosmos verb is SELECT.
 *
 *   snapshot  write id/tenantId/name/createdAt of every workspace to --out (the
 *             input of purge_select.py, which alone decides what is selected)
 *   preview   for the ids in --ids-file, print one line per workspace: name, age,
 *             and the event hubs / Stream Analytics jobs a cascade delete would
 *             remove, plus the logic apps it would leave behind
 *   orphans   report backends whose workspace or item no longer exists. It is a
 *             report only: nothing reads its output to delete anything
 *
 * No Python or npm package is needed: Cosmos is read over REST with a token from
 * the az login, the pattern orphan-classify.mjs already runs on the loom-aca
 * runner (whose python3 has no pip).
 *
 * A failed read is never an empty result: a failed Cosmos read aborts, and a
 * failed ARM listing makes that one kind UNKNOWN and the exit code non-zero.
 * The log is public: names of Azure resources and test workspaces, ids and
 * counts only.
 *
 * Args: --cosmos-endpoint <url>, or --account <name> --resource-group <rg>.
 * Env: LOOM_COSMOS_DATABASE (default loom), LOOM_AUTOMATION_OID (optional,
 * preview), GITHUB_STEP_SUMMARY (optional, orphans).
 * Exit: 0 complete; 1 something could not be read.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { Abort, asaJobNameForItem, assertLiveStateNonEmpty, collectRefs, cosmosSelect, realAz } from './orphan-classify.mjs';
import { redact } from '../ci/_azure-redact.mjs';
import { HUB_PREFIX, isWorkspaceHub, sharedHubBase } from './shared-hub-name.mjs';

export { HUB_PREFIX, isWorkspaceHub, sharedHubBase };

const FABRIC_BACKENDS = ['fabric', 'powerbi', 'powerbi-push'];

// ---- receipts -------------------------------------------------------------

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const receipt = (it) => it.state?.provisioning ?? {};
const sid = (it, k) => str(receipt(it).secondaryIds?.[k]);
const leaf = (v) => (v ? v.split('/').pop().trim() : v);

const isFabricBacked = (it) =>
  FABRIC_BACKENDS.includes(sid(it, 'backend') ?? str(it.state?.backend))
  || Boolean(sid(it, 'fabricWorkspaceId') || sid(it, 'powerbiWorkspaceId'));

/** Every backing name an item's server-owned receipt records, lower-cased. */
function recordedNames(it) {
  return [leaf(sid(it, 'eventHub')), leaf(str(receipt(it).resourceId)), sid(it, 'asaJobName')]
    .filter(Boolean).map((s) => s.toLowerCase());
}

// ---- preview --------------------------------------------------------------

/**
 * What `?cascade=true` would do for one workspace's event hubs, ASA jobs and
 * logic apps, following lib/azure/resource-teardown.ts. `arm.hubs` / `arm.asa`
 * are {ok, rows}; a kind that could not be listed is reported UNKNOWN, never none.
 */
export function workspaceBackends(workspaceId, items, arm) {
  const mine = items.filter((i) => i.workspaceId === workspaceId);
  const elsewhere = new Set(items.filter((i) => i.workspaceId !== workspaceId).flatMap(recordedNames));
  const shared = (n) => elsewhere.has(n.toLowerCase());
  const eventHubs = [];
  const asaJobs = [];
  const logicAppsRetained = [];
  for (const it of mine) {
    if (isFabricBacked(it)) continue;
    if (it.itemType === 'eventstream') {
      const hub = leaf(sid(it, 'eventHub') ?? str(receipt(it).resourceId));
      const marked = [true, 'true'].includes(receipt(it).secondaryIds?.shared);
      if (hub && !marked && !hub.toLowerCase().startsWith(HUB_PREFIX) && !shared(hub)) eventHubs.push(hub);
      const recorded = sid(it, 'asaJobName');
      if (recorded) {
        if (!shared(recorded)) asaJobs.push(recorded);
      } else if (!arm.asa.ok) {
        asaJobs.push(`UNKNOWN(${str(it.state?.asaJobName) ?? asaJobNameForItem(it.id)})`);
      } else {
        // A derived name is deleted only when the job's loomItemId tag is this item.
        const name = (str(it.state?.asaJobName) ?? asaJobNameForItem(it.id)).toLowerCase();
        for (const j of arm.asa.rows) if (j.name.toLowerCase() === name && j.tags?.loomItemId === it.id) asaJobs.push(j.name);
      }
    }
    if (it.itemType === 'logic-app') {
      const name = sid(it, 'workflowName') ?? leaf(str(receipt(it).resourceId)) ?? str(it.state?.logicAppName);
      if (name) logicAppsRetained.push(name);
    }
  }
  if (!arm.hubs.ok) eventHubs.push('UNKNOWN(shared hubs not listed)');
  else for (const h of arm.hubs.rows) if (isWorkspaceHub(h.name, workspaceId)) eventHubs.push(`${h.namespace}/${h.name}`);
  return { eventHubs, asaJobs, logicAppsRetained };
}

export function ageText(createdAt, now) {
  const hours = Math.floor((now - Date.parse(createdAt ?? '')) / 3_600_000);
  if (!Number.isFinite(hours)) return 'unknown';
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function previewLines({ ids, workspaces, items, arm, automationOid, now }) {
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const list = (a) => (a.length ? a.join(',') : 'none');
  return ids.map((id) => {
    const w = byId.get(id);
    if (!w) return `  (not in this read)  id=${id}`;
    const b = workspaceBackends(id, items, arm);
    const owned = !str(automationOid) || !str(w.tenantId) ? 'unknown'
      : w.tenantId.toLowerCase() === automationOid.trim().toLowerCase() ? 'yes' : 'no';
    const name = String(w.name ?? '').replace(/[\r\n]+/g, ' ');
    return `  ${name}  id=${id}  age=${ageText(w.createdAt, now)}  owned-by-purge-identity=${owned}`
      + `  event-hubs=${list(b.eventHubs)}  asa-jobs=${list(b.asaJobs)}  logic-apps-retained=${list(b.logicAppsRetained)}`;
  });
}

// ---- backends without a live item -----------------------------------------

/**
 * Compare listed backends with Cosmos. A backend is reported only when neither
 * its tag nor its name maps to anything live. A kind that was not listed comes
 * back as {ok:false}, with no rows.
 */
export function backendsWithoutLiveItem({ items, workspaces, arm }) {
  const itemIds = new Set(items.map((i) => i.id));
  const workspaceIds = new Set(workspaces.map((w) => w.id));
  const asaNames = new Set();
  const refs = new Set();
  for (const it of items) {
    if (it.itemType === 'eventstream') asaNames.add(asaJobNameForItem(it.id).toLowerCase());
    if (str(it.state?.asaJobName)) asaNames.add(it.state.asaJobName.trim().toLowerCase());
    collectRefs(it.state, refs);
  }
  const tagged = (r) => (r.tags?.loomItemId && itemIds.has(r.tags.loomItemId))
    || (r.tags?.loomWorkspaceId && workspaceIds.has(r.tags.loomWorkspaceId));
  const why = (r) => (r.tags?.loomItemId ? `tag loomItemId=${r.tags.loomItemId} matches no item` : 'no loomItemId tag, and no item records this name');
  const run = (kind, listing, wanted, live, describe) => {
    if (!listing.ok) return { kind, ok: false, error: listing.error };
    const population = listing.rows.filter(wanted);
    return { kind, ok: true, total: population.length, gone: population.filter((r) => !live(r)).map(describe) };
  };
  return [
    run('stream-analytics-jobs', arm.asa,
      (r) => r.name === 'asa-loom' || r.name.startsWith('asa-loom-'),
      (r) => tagged(r) || asaNames.has(r.name.toLowerCase()) || refs.has(r.name.toLowerCase()),
      (r) => `${r.resourceGroup}/${r.name}: ${why(r)}`),
    run('uat-logic-apps', arm.logic,
      (r) => r.name.startsWith('uat-logic-app-'),
      (r) => tagged(r) || refs.has(r.name.toLowerCase()),
      (r) => `${r.resourceGroup}/${r.name}: ${why(r)}`),
    run('workspace-event-hubs', arm.hubs,
      (r) => r.name.startsWith(HUB_PREFIX),
      (r) => refs.has(r.name.toLowerCase()) || workspaces.some((w) => isWorkspaceHub(r.name, w.id)),
      (r) => `${r.namespace}/${r.name}: no workspace derives this hub name, and no item records it`),
  ];
}

export function renderOrphans(results, counts) {
  const L = ['### Backends without a live item (report only; nothing reads this to delete)', '',
    `Compared with ${counts.items} items and ${counts.workspaces} workspaces from this estate's Cosmos, across ${counts.subscriptions} subscription(s). A resource belonging to another Loom estate in those subscriptions would also appear here.`, ''];
  for (const r of results) {
    if (!r.ok) {
      L.push(`#### ${r.kind}: UNKNOWN, not evaluated`, '', r.error, '');
      continue;
    }
    L.push(`#### ${r.kind}: ${r.gone.length} of ${r.total} listed`, '');
    for (const g of r.gone) L.push(`- ${g}`);
    L.push('');
  }
  return L.join('\n');
}

// ---- reads ----------------------------------------------------------------

function azRows(az, what, args) {
  let out;
  try { out = az([...args, '-o', 'json']); } catch (e) { throw new Abort(`${what} FAILED: ${redact(e.message)}`); }
  let rows;
  try { rows = JSON.parse(out); } catch { throw new Abort(`${what} returned non-JSON output, so the answer is UNKNOWN.`); }
  if (!Array.isArray(rows)) throw new Abort(`${what} did not return a JSON array, so the answer is UNKNOWN.`);
  return rows;
}

/** ARM listings over every enabled subscription the login sees. One failure makes that KIND unknown. */
export function listArm(az) {
  const subs = azRows(az, 'az account list', ['account', 'list', '--query', "[?state=='Enabled'].id"]);
  if (subs.length === 0) throw new Abort('az account list returned no enabled subscription, so nothing could be listed.');
  const kind = (fn) => {
    try { return { ok: true, rows: subs.flatMap(fn) }; } catch (e) {
      if (!(e instanceof Abort)) throw e;
      return { ok: false, rows: [], error: e.message };
    }
  };
  const byType = (type) => (sub) => azRows(az, `listing ${type}`,
    ['resource', 'list', '--subscription', sub, '--resource-type', type, '--query', '[].{name:name,resourceGroup:resourceGroup,tags:tags}']);
  return {
    subscriptions: subs.length,
    asa: kind(byType('Microsoft.StreamAnalytics/streamingjobs')),
    logic: kind(byType('Microsoft.Logic/workflows')),
    hubs: kind((sub) => azRows(az, 'listing Event Hubs namespaces',
      ['eventhubs', 'namespace', 'list', '--subscription', sub, '--query', '[].{name:name,resourceGroup:resourceGroup}'])
      .flatMap((ns) => azRows(az, `listing the hubs of namespace ${ns.name}`,
        ['eventhubs', 'eventhub', 'list', '--subscription', sub, '-g', ns.resourceGroup, '--namespace-name', ns.name, '--query', '[].name'])
        .map((name) => ({ name, namespace: ns.name })))),
  };
}

function options(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) o[argv[i].replace(/^--/, '')] = argv[i + 1];
  return o;
}

function cosmosFor(az, o, env) {
  let endpoint = o['cosmos-endpoint'];
  if (!endpoint) {
    if (!o.account || !o['resource-group']) throw new Abort('pass --cosmos-endpoint, or --account and --resource-group.');
    try {
      endpoint = az(['cosmosdb', 'show', '-n', o.account, '-g', o['resource-group'], '--query', 'documentEndpoint', '-o', 'tsv']).trim();
    } catch (e) { throw new Abort(`az cosmosdb show FAILED: ${redact(e.message)}`); }
  }
  const name = new URL(endpoint).hostname.split('.')[0];
  return cosmosSelect(az, { name, id: `the ${name} account`, endpoint }, env.LOOM_COSMOS_DATABASE || 'loom');
}

/** Every document must carry an id: a shape that does not is not the population. */
async function readAll(query, container, sql) {
  const docs = await query(container, sql);
  if (docs.some((d) => !d || typeof d.id !== 'string' || !d.id)) throw new Abort(`Cosmos ${container} returned a document without an id, so the read is UNKNOWN.`);
  return docs;
}

export async function main(argv = process.argv.slice(2), { env = process.env, az = realAz(), query, log = console.log, now = Date.now() } = {}) {
  const [command, ...rest] = argv;
  try {
    const o = options(rest);
    const q = query ?? cosmosFor(az, o, env);
    const workspaces = await readAll(q, 'workspaces', 'SELECT c.id, c.tenantId, c.name, c.createdAt FROM c');
    if (command === 'snapshot') {
      writeFileSync(o.out, JSON.stringify(workspaces));
      return 0;
    }
    const items = await readAll(q, 'items', 'SELECT c.id, c.workspaceId, c.itemType, c.state FROM c');
    assertLiveStateNonEmpty({ items, workspaces, cosmosAccount: o.account ?? '(endpoint)' }, env.LOOM_COSMOS_DATABASE || 'loom');
    const arm = listArm(az);
    if (command === 'preview') {
      const ids = readFileSync(o['ids-file'], 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const line of previewLines({ ids, workspaces, items, arm, automationOid: env.LOOM_AUTOMATION_OID, now })) log(line);
      const failed = [arm.hubs, arm.asa].filter((k) => !k.ok);
      for (const k of failed) log(`::error::Backend preview is incomplete: ${k.error}`);
      return failed.length ? 1 : 0;
    }
    if (command === 'orphans') {
      const results = backendsWithoutLiveItem({ items, workspaces, arm });
      const md = renderOrphans(results, { items: items.length, workspaces: workspaces.length, subscriptions: arm.subscriptions });
      log(md);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`);
      const failed = results.filter((r) => !r.ok);
      for (const r of failed) log(`::error::${r.kind} is UNKNOWN: ${r.error}`);
      return failed.length ? 1 : 0;
    }
    throw new Abort(`unknown command ${JSON.stringify(command)}; use snapshot, preview or orphans.`);
  } catch (e) {
    log(`::error::purge inventory (${command}) ABORTED: ${redact(e instanceof Abort ? e.message : String(e?.stack ?? e))}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
