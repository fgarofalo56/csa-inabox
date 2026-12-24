#!/usr/bin/env node
/**
 * orphan-classify.mjs -- READ-ONLY classifier for the Commercial orphan-cleanup
 * candidates (#5615, dry-run half). THERE IS NO DELETE, UPDATE, PUT OR PATCH
 * ANYWHERE IN THIS FILE: every az call is a `list` / `show`, and the only Cosmos
 * verb is a SQL SELECT. A later, separate change deletes an operator-approved
 * list; this one only produces the list and its evidence.
 *
 * CLASSES (never interchangeable)
 *   orphan   no live Loom item/workspace maps to the candidate; `evidence` names
 *            exactly what was looked up.
 *   live     a mapping exists.
 *   unknown  the lookup could not be completed for THIS candidate (e.g. an image
 *            reference that does not parse). Never treated as orphan.
 * A FAILED POPULATION QUERY is not a class at all: it aborts the run, because a
 * census that scores a failed query fabricates its headline.
 *
 * MAPPING RULES (all whole-string equality on parsed ids; no substring tests)
 *   asa-loom-*          orphan unless asaJobNameForItem(eventstream item id) or a
 *                       recorded state.asaJobName equals the job name.
 *   uat-logic-app-*     live only if the exact name (or the ARM id segment after
 *   uat storage          /workflows/ or /storageAccounts/, or the first host
 *                       label of a *.core.windows.net URL) is a string value in
 *                       some item's state. This is the only lookup available;
 *                       the evidence says so.
 *   app-* (loom-app-    the image repo `loom-app-<itemId>` is compared whole to
 *   runtime tag)        the repo derived from each loom-app-runtime item id.
 *   uat-/tut-/          orphan when older than MIN_AGE_DAYS, live when younger
 *   supercharge-        (an in-flight run), unknown when createdAt is unusable.
 *   workspaces
 *
 * Env: LOOM_SUBSCRIPTIONS (comma list, required), LOOM_COSMOS_ACCOUNT (optional
 *      override; blank = read from the loom-console Container App's env via ARM, #5629), LOOM_COSMOS_DATABASE (default loom),
 *      MIN_AGE_DAYS (default 7), OUT_DIR (default temp/orphan-classifier),
 *      GITHUB_STEP_SUMMARY (optional).
 * Exit: 0 classified; 1 abort (a query failed, an RBAC gap, or the invariant broke).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CLASSES = ['orphan', 'live', 'unknown'];
export const COSMOS_DATA_READER_ROLE_ID = '00000000-0000-0000-0000-000000000001';
export const SPARK_FIX_JOB = 'loom-synapse-spark-storage-fix';
export const WORKSPACE_PREFIXES = ['uat-', 'tut-', 'supercharge-'];
const STORAGE_UAT_RE = /^(?:sa|st[a-z]{0,4})uat[a-z0-9]*$/;

/** A population query failed, an RBAC gap, or the count invariant broke. */
export class Abort extends Error {}

// ---- pure helpers ---------------------------------------------------------

/** Same derivation as apps/fiab-console/lib/azure/asa-job-name.ts. */
export function asaJobNameForItem(id) {
  const slug = (id || '').slice(0, 8).toLowerCase().replace(/[^a-z0-9-]/g, '');
  return slug ? `asa-loom-${slug}` : 'asa-loom';
}

/** Same derivation as apps/fiab-console/lib/azure/loom-apps-client.ts (repo name for an item). */
export function appRepoForItem(itemId) {
  return `loom-app-${itemId}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 60);
}

/** `acr.azurecr.io/loom-app-<id>:tag` or `...@sha256:..` -> `loom-app-<id>`; null when it is not that shape. */
export function parseAppImageRepo(image) {
  if (typeof image !== 'string' || image === '') return null;
  const last = image.split('/').pop() ?? '';
  const repo = last.split('@')[0].split(':')[0].toLowerCase();
  return repo.startsWith('loom-app-') && repo.length > 'loom-app-'.length ? repo : null;
}

/** Every string leaf of a JSON value, plus the whole-segment pieces a resource id or URL yields. */
export function collectRefs(value, out = new Set()) {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v) {
      out.add(v);
      if (v.includes('/')) for (const seg of v.split('/')) if (seg) out.add(seg);
      if (v.startsWith('https://') || v.startsWith('http://')) {
        try {
          const host = new URL(v).hostname;
          const parts = host.split('.');
          if (parts.length >= 2) out.add(parts[0]);
        } catch { /* not a URL: the whole-string add above already covered it */ }
      }
    }
  } else if (Array.isArray(value)) {
    for (const x of value) collectRefs(x, out);
  } else if (value && typeof value === 'object') {
    for (const x of Object.values(value)) collectRefs(x, out);
  }
  return out;
}

const row = (population, name, cls, evidence, extra = {}) => ({ population, name, class: cls, evidence, ...extra });

/** items = [{id, workspaceId, itemType, asaJobName, state}] */
export function buildIndex(items, workspaces) {
  const asaNames = new Set();
  const appRepos = new Set();
  const stateRefs = new Set();
  const itemsPerWorkspace = new Map();
  for (const it of items) {
    if (it.itemType === 'eventstream') {
      asaNames.add(asaJobNameForItem(it.id));
      if (typeof it.asaJobName === 'string' && it.asaJobName) asaNames.add(it.asaJobName.toLowerCase());
    }
    if (it.itemType === 'loom-app-runtime') appRepos.add(appRepoForItem(it.id));
    collectRefs(it.state, stateRefs);
    itemsPerWorkspace.set(it.workspaceId, (itemsPerWorkspace.get(it.workspaceId) ?? 0) + 1);
  }
  return { asaNames, appRepos, stateRefs, itemsPerWorkspace, itemCount: items.length, workspaceCount: workspaces.length };
}

export function classifyAsa(job, idx) {
  const n = job.name.toLowerCase();
  const looked = `looked up job name "${job.name}" against ${idx.asaNames.size} names derived from eventstream item ids (asaJobNameForItem) and recorded state.asaJobName across ${idx.itemCount} items`;
  return idx.asaNames.has(n)
    ? row('asa-jobs', job.name, 'live', `a live eventstream item maps to this job; ${looked}`, meta(job))
    : row('asa-jobs', job.name, 'orphan', `no live eventstream item maps to this job; ${looked}`, meta(job));
}

export function classifyByStateRef(population, res, idx) {
  const n = res.name.toLowerCase();
  const looked = `looked up the exact name "${res.name}" among ${idx.stateRefs.size} string values / id segments in the state of ${idx.itemCount} live items (the only mapping Loom records for this type)`;
  return idx.stateRefs.has(n)
    ? row(population, res.name, 'live', `an item state references this name; ${looked}`, meta(res))
    : row(population, res.name, 'orphan', `no item state references this name; ${looked}`, meta(res));
}

export function classifyApp(app, idx) {
  const images = Array.isArray(app.images) ? app.images : [];
  const repos = images.map(parseAppImageRepo).filter((r) => r !== null);
  if (repos.length === 0) {
    return row('loom-app-containers', app.name, 'unknown',
      `no container image parses as loom-app-<itemId> (images: ${JSON.stringify(images)}), so the owning item cannot be determined`, meta(app));
  }
  const hit = repos.find((r) => idx.appRepos.has(r));
  return hit
    ? row('loom-app-containers', app.name, 'live', `image repo ${hit} equals the repo derived from a live loom-app-runtime item`, meta(app))
    : row('loom-app-containers', app.name, 'orphan',
      `image repo ${repos.join(',')} equals no repo derived from the ${idx.appRepos.size} live loom-app-runtime items`, meta(app));
}

export function classifySparkFixJob(job) {
  return row('one-off-jobs', job.name, 'unknown',
    'created by scripts/csa-loom/run-spark-storage-fix-invnet-job.sh; no Loom state maps to it. Removal depends on confirming the Spark storage fix, which this run cannot do', meta(job));
}

export function classifyWorkspace(ws, idx, now, minAgeDays) {
  const items = idx.itemsPerWorkspace.get(ws.id) ?? 0;
  const created = Date.parse(ws.createdAt ?? '');
  if (!Number.isFinite(created)) {
    return row('workspaces', ws.name, 'unknown', `createdAt ${JSON.stringify(ws.createdAt ?? null)} is not a parseable date, so age cannot be established`, { id: ws.id, items, itemsCount: items });
  }
  const ageDays = Math.floor((now - created) / 86_400_000);
  const base = { id: ws.id, items, itemsCount: items, ageDays, createdAt: ws.createdAt };
  return ageDays >= minAgeDays
    ? row('workspaces', ws.name, 'orphan', `test-prefixed workspace aged ${ageDays}d >= ${minAgeDays}d (a finished run, not an in-flight one); it holds ${items} items`, base)
    : row('workspaces', ws.name, 'live', `test-prefixed workspace aged ${ageDays}d < ${minAgeDays}d: may belong to a run in flight`, base);
}

function meta(r) {
  const o = {};
  if (r.id) o.resourceId = r.id;
  if (r.resourceGroup) o.resourceGroup = r.resourceGroup;
  if (r.subscription) o.subscription = r.subscription;
  if (r.created) o.created = r.created;
  return o;
}

/**
 * The count invariant. `rawTotal` is the size of the population AS LISTED, counted
 * before classification; `rows` is what the classifier produced. They must agree
 * and every row must carry one of the three classes.
 */
export function summarize(population, rawTotal, rows) {
  const counts = { orphan: 0, live: 0, unknown: 0 };
  for (const r of rows) {
    if (!CLASSES.includes(r.class)) throw new Abort(`${population}: row "${r.name}" has class ${JSON.stringify(r.class)}, which is not one of ${CLASSES.join('/')}`);
    counts[r.class] += 1;
  }
  const sum = counts.orphan + counts.live + counts.unknown;
  if (sum !== rawTotal || rows.length !== rawTotal) {
    throw new Abort(`${population}: orphan(${counts.orphan}) + live(${counts.live}) + unknown(${counts.unknown}) = ${sum}, rows = ${rows.length}, but the listed population is ${rawTotal}. Refusing to publish a census that does not add up.`);
  }
  return { population, total: rawTotal, ...counts };
}

// ---- collection (all reads; any failure aborts) --------------------------

export function realAz() {
  return (args) => {
    try {
      return execFileSync(process.env.AZ_BIN || 'az', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
    } catch (e) {
      const err = String(e.stderr || e.message || e).trim().split('\n').slice(-3).join(' | ');
      throw new Error(`az ${args.slice(0, 3).join(' ')} failed: ${err}`);
    }
  };
}

function azJson(az, what, args) {
  let out;
  try { out = az([...args, '-o', 'json']); } catch (e) { throw new Abort(`population query FAILED [${what}]: ${e.message}. The population is UNKNOWN, so nothing was classified.${rbacHint(e.message, what)}`); }
  try { return JSON.parse(out || '[]'); } catch { throw new Abort(`population query FAILED [${what}]: az returned non-JSON output, so the population is UNKNOWN.`); }
}

function rbacHint(msg, what) {
  return /AuthorizationFailed|403|does not have authorization/i.test(msg)
    ? ` Needs the run identity to hold Reader on the subscription being listed (${what}). This run grants nothing.`
    : '';
}

/** One population from every subscription; the raw total is the concatenated list length. */
function listAcross(az, subs, what, args, shape) {
  const all = [];
  for (const s of subs) {
    const rows = azJson(az, `${what} @ ${s}`, [...args, '--subscription', s]);
    if (!Array.isArray(rows)) throw new Abort(`population query FAILED [${what} @ ${s}]: expected a JSON array.`);
    for (const r of rows) all.push({ ...shape(r), subscription: s });
  }
  return all;
}

export async function collect({ az, cosmosQuery, subs, cosmosPick }) {
  const asaJobs = listAcross(az, subs, 'stream analytics jobs',
    ['resource', 'list', '--resource-type', 'Microsoft.StreamAnalytics/streamingjobs', '--query', '[].{name:name,id:id,resourceGroup:resourceGroup,created:createdTime}'], (r) => r)
    .filter((r) => r.name === 'asa-loom' || r.name.startsWith('asa-loom-'));
  const logicApps = listAcross(az, subs, 'logic apps',
    ['resource', 'list', '--resource-type', 'Microsoft.Logic/workflows', '--query', '[].{name:name,id:id,resourceGroup:resourceGroup,created:createdTime}'], (r) => r)
    .filter((r) => r.name.startsWith('uat-logic-app-'));
  const storage = listAcross(az, subs, 'storage accounts',
    ['storage', 'account', 'list', '--query', '[].{name:name,id:id,resourceGroup:resourceGroup,created:creationTime}'], (r) => r)
    .filter((r) => STORAGE_UAT_RE.test(r.name));
  const allApps = listAcross(az, subs, 'container apps',
    ['containerapp', 'list', '--query', '[].{name:name,id:id,resourceGroup:resourceGroup,tags:tags,images:properties.template.containers[].image,created:systemData.createdAt}'], (r) => r);
  const apps = allApps.filter((r) => r.name.startsWith('app-') && r.tags && r.tags['csa-loom'] === 'loom-app-runtime');
  const jobs = listAcross(az, subs, 'container app jobs',
    ['containerapp', 'job', 'list', '--query', '[].{name:name,id:id,resourceGroup:resourceGroup}'], (r) => r)
    .filter((r) => r.name === SPARK_FIX_JOB);

  const cosmos = await cosmosQuery(subs, cosmosPick);
  return { asaJobs, logicApps, storage, apps, jobs, ...cosmos };
}

export const CONSOLE_APP_NAME = 'loom-console';
export const COSMOS_ENV_VAR = 'LOOM_COSMOS_ACCOUNT';

/**
 * Resolve the live Cosmos account NAME from the deployed `loom-console` Container App's
 * LOOM_COSMOS_ACCOUNT env, read through ARM (#5629). An explicit pick wins and is returned
 * untouched. Otherwise every listed subscription is searched for the app BY NAME; never a
 * guess from a list of accounts. Any miss aborts naming exactly what was looked up.
 */
export function resolveCosmosPick(az, subs, explicit) {
  if (explicit) return explicit;
  const found = [];
  for (const s of subs) {
    const apps = azJson(az, `container app ${CONSOLE_APP_NAME} @ ${s}`, ['containerapp', 'list', '--subscription', s, '--query', `[?name=='${CONSOLE_APP_NAME}'].{id:id}`]);
    if (!Array.isArray(apps)) throw new Abort(`population query FAILED [container app ${CONSOLE_APP_NAME} @ ${s}]: expected a JSON array.`);
    for (const a of apps) found.push({ ...a, subscription: s });
  }
  const what = `the Container App "${CONSOLE_APP_NAME}" in ${subs.length} subscription(s) (env ${COSMOS_ENV_VAR})`;
  if (found.length === 0) throw new Abort(`cannot resolve the Loom Cosmos account: looked up ${what} and it was not found. Pass the cosmos_account input. The live item set is UNKNOWN, so nothing was classified.`);
  if (found.length > 1) throw new Abort(`cannot resolve the Loom Cosmos account: ${found.length} Container Apps named "${CONSOLE_APP_NAME}" were found across ${subs.length} subscription(s), so the right one is ambiguous. Pass the cosmos_account input. Nothing was classified.`);
  const envs = azJson(az, `container app ${CONSOLE_APP_NAME} env`, ['resource', 'show', '--ids', found[0].id, '--query', 'properties.template.containers[].env[]']);
  const matches = (Array.isArray(envs) ? envs : []).filter((e) => e && e.name === COSMOS_ENV_VAR);
  const values = [...new Set(matches.map((e) => (typeof e.value === 'string' ? e.value.trim() : '')).filter(Boolean))];
  if (values.length === 0) throw new Abort(`cannot resolve the Loom Cosmos account: the Container App "${CONSOLE_APP_NAME}" was found but its env has no literal ${COSMOS_ENV_VAR} value (${matches.length} entry/entries named so, none with a plain value). Pass the cosmos_account input. Nothing was classified.`);
  if (values.length > 1) throw new Abort(`cannot resolve the Loom Cosmos account: the Container App "${CONSOLE_APP_NAME}" carries ${values.length} different ${COSMOS_ENV_VAR} values across its containers. Pass the cosmos_account input. Nothing was classified.`);
  return values[0];
}

/** SELECT-only query function for one account: `acct` = {name, id, endpoint}. Follows continuation; any non-200 aborts. */
export function cosmosSelect(az, acct, db) {
  const host = new URL(acct.endpoint);
  const token = () => az(['account', 'get-access-token', '--resource', `${host.protocol}//${host.host}`, '--query', 'accessToken', '-o', 'tsv']).trim();
  return async (container, sql) => {
    const docs = [];
    let cont;
    do {
      const res = await fetch(`${host.protocol}//${host.host}/dbs/${encodeURIComponent(db)}/colls/${container}/docs`, {
        method: 'POST',
        headers: {
          authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${token()}`),
          'x-ms-date': new Date().toUTCString(),
          'x-ms-version': '2018-12-31',
          'content-type': 'application/query+json',
          'x-ms-documentdb-isquery': 'True',
          'x-ms-documentdb-query-enablecrosspartition': 'True',
          'x-ms-max-item-count': '1000',
          ...(cont ? { 'x-ms-continuation': cont } : {}),
        },
        body: JSON.stringify({ query: sql, parameters: [] }),
      });
      const text = await res.text();
      if (res.status === 401 || res.status === 403) {
        throw new Abort(`Cosmos query on ${acct.name}/${db}/${container} returned HTTP ${res.status}. The run identity lacks data-plane read. Needs role "Cosmos DB Built-in Data Reader" (role definition id ${COSMOS_DATA_READER_ROLE_ID}) at scope ${acct.id} (assigned with: az cosmosdb sql role assignment create --account-name ${acct.name} --resource-group <rg> --role-definition-id ${COSMOS_DATA_READER_ROLE_ID} --principal-id <run identity object id> --scope /). This run grants nothing. Detail: ${text.slice(0, 200)}`);
      }
      if (res.status !== 200) throw new Abort(`population query FAILED [cosmos ${container}]: HTTP ${res.status}: ${text.slice(0, 300)}. The population is UNKNOWN, so nothing was classified.`);
      let body;
      try { body = JSON.parse(text); } catch { throw new Abort(`population query FAILED [cosmos ${container}]: non-JSON body.`); }
      if (!Array.isArray(body.Documents)) throw new Abort(`population query FAILED [cosmos ${container}]: response has no Documents array.`);
      docs.push(...body.Documents);
      cont = res.headers.get('x-ms-continuation') || undefined;
    } while (cont);
    return docs;
  };
}

/** Cosmos AAD data-plane SELECTs (read-only), same transport as seed-automation-feature-grant.mjs. */
export function realCosmosQuery(az, db) {
  return async (subs, explicitPick) => {
    const pick = resolveCosmosPick(az, subs, explicitPick);
    const accounts = [];
    for (const s of subs) {
      for (const a of azJson(az, `cosmos accounts @ ${s}`, ['cosmosdb', 'list', '--subscription', s, '--query', "[?starts_with(name,'cosmos-loom')].{name:name,id:id,endpoint:documentEndpoint}"])) {
        if (!accounts.some((x) => x.id === a.id)) accounts.push(a);
      }
    }
    const chosen = pick ? accounts.filter((a) => a.name === pick) : accounts;
    if (chosen.length !== 1) {
      throw new Abort(`cannot resolve the Loom Cosmos account: found ${accounts.length} cosmos-loom* account(s) [${accounts.map((a) => a.name).join(', ')}]${pick ? ` and none is named "${pick}"` : ''}. Pass the cosmos_account input to choose one. The live item set is UNKNOWN, so nothing was classified.`);
    }
    const acct = chosen[0];
    const query = cosmosSelect(az, acct, db);
    const items = await query('items', 'SELECT c.id, c.workspaceId, c.itemType, c.state.asaJobName AS asaJobName, c.state FROM c');
    const workspaces = await query('workspaces', 'SELECT c.id, c.name, c.createdAt FROM c');
    return { items, workspaces, cosmosAccount: acct.name };
  };
}

/** An empty items/workspaces read means a wrong or empty database; classifying against it would call every candidate an orphan. */
export function assertLiveStateNonEmpty(pop, db) {
  const empty = [['items', pop.items], ['workspaces', pop.workspaces]].filter(([, v]) => v.length === 0).map(([k]) => k);
  if (empty.length) throw new Abort(`Cosmos account "${pop.cosmosAccount}" database "${db}" returned 0 ${empty.join(' and ')}. That is a wrong or empty database, not a clean estate; classifying against it would mark every candidate an orphan. Nothing was classified.`);
}

// ---- orchestration --------------------------------------------------------

export function classifyAll(pop, now, minAgeDays) {
  const idx = buildIndex(pop.items, pop.workspaces);
  const wsCandidates = pop.workspaces.filter((w) => typeof w.name === 'string' && WORKSPACE_PREFIXES.some((p) => w.name.toLowerCase().startsWith(p)));
  const sets = [
    ['asa-jobs', pop.asaJobs, (r) => classifyAsa(r, idx)],
    ['uat-logic-apps', pop.logicApps, (r) => classifyByStateRef('uat-logic-apps', r, idx)],
    ['uat-storage-accounts', pop.storage, (r) => classifyByStateRef('uat-storage-accounts', r, idx)],
    ['loom-app-containers', pop.apps, (r) => classifyApp(r, idx)],
    ['one-off-jobs', pop.jobs, (r) => classifySparkFixJob(r)],
    ['workspaces', wsCandidates, (r) => classifyWorkspace(r, idx, now, minAgeDays)],
  ];
  const rows = [];
  const summaries = [];
  for (const [name, listed, fn] of sets) {
    const classified = listed.map(fn);
    summaries.push(summarize(name, listed.length, classified));
    rows.push(...classified);
  }
  return { rows, summaries, liveItemCount: idx.itemCount, liveWorkspaceCount: idx.workspaceCount };
}

export function renderSummary({ summaries, rows, meta: m }) {
  const L = [];
  L.push('# Commercial orphan classifier (dry-run, read-only)', '');
  L.push('**This run deleted nothing and has no delete path.** Classes: `orphan` = nothing live maps to it; `live` = a mapping exists; `unknown` = lookup failed for that candidate (never treated as orphan).', '');
  L.push(`Live state read from Cosmos \`${m.cosmosAccount}\`: ${m.liveItemCount} items, ${m.liveWorkspaceCount} workspaces. Subscriptions: ${m.subs.length}. Workspace age threshold: ${m.minAgeDays}d.`, '');
  L.push('| Population | Total | orphan | live | unknown | orphan + live + unknown = total |', '|---|---:|---:|---:|---:|---|');
  for (const s of summaries) L.push(`| ${s.population} | ${s.total} | ${s.orphan} | ${s.live} | ${s.unknown} | ${s.orphan + s.live + s.unknown} = ${s.total} ${s.orphan + s.live + s.unknown === s.total ? 'OK' : 'BROKEN'} |`);
  L.push('');
  for (const cls of ['live', 'unknown']) {
    const rs = rows.filter((r) => r.class === cls);
    if (rs.length === 0) continue;
    L.push(`## ${cls} (${rs.length})`, '');
    for (const r of rs.slice(0, 100)) L.push(`- \`${r.population}\` ${r.name}: ${r.evidence}`);
    if (rs.length > 100) L.push(`- ... ${rs.length - 100} more in the JSON artifact`);
    L.push('');
  }
  L.push('## orphan (first 15 per population; the full list with evidence is in the JSON artifact)', '');
  for (const s of summaries) {
    const rs = rows.filter((r) => r.population === s.population && r.class === 'orphan');
    if (rs.length === 0) continue;
    L.push(`### ${s.population} (${rs.length})`, '');
    for (const r of rs.slice(0, 15)) L.push(`- ${r.name}${r.resourceGroup ? ` (${r.resourceGroup})` : ''}`);
    L.push('');
  }
  return L.join('\n');
}

export async function run({ env = process.env, az = realAz(), now = Date.now(), cosmosQuery } = {}) {
  const subs = [...new Set((env.LOOM_SUBSCRIPTIONS || '').split(',').map((s) => s.trim()).filter(Boolean))];
  if (subs.length === 0) throw new Abort('LOOM_SUBSCRIPTIONS is empty: no subscription to list, so nothing was classified.');
  const minAgeDays = Number(env.MIN_AGE_DAYS || 7);
  if (!Number.isFinite(minAgeDays) || minAgeDays < 0) throw new Abort(`MIN_AGE_DAYS=${JSON.stringify(env.MIN_AGE_DAYS)} is not a non-negative number.`);
  const pop = await collect({
    az, subs, cosmosPick: env.LOOM_COSMOS_ACCOUNT || '',
    cosmosQuery: cosmosQuery ?? realCosmosQuery(az, env.LOOM_COSMOS_DATABASE || 'loom'),
  });
  assertLiveStateNonEmpty(pop, env.LOOM_COSMOS_DATABASE || 'loom');
  const result = classifyAll(pop, now, minAgeDays);
  const metaInfo = { cosmosAccount: pop.cosmosAccount, subs, minAgeDays, liveItemCount: result.liveItemCount, liveWorkspaceCount: result.liveWorkspaceCount, generatedAt: new Date(now).toISOString() };
  return { ...result, meta: metaInfo };
}

export async function main(env = process.env, io = {}) {
  try {
    const result = await run({ env, ...io });
    const out = env.OUT_DIR || 'temp/orphan-classifier';
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/orphan-classification.json`, JSON.stringify({ meta: result.meta, summaries: result.summaries, rows: result.rows }, null, 2));
    const md = renderSummary(result);
    writeFileSync(`${out}/orphan-classification.md`, md);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`);
    console.log(md.split('\n').slice(0, 14).join('\n'));
    return 0;
  } catch (e) {
    if (e instanceof Abort) { console.error(`::error::orphan classifier ABORTED: ${e.message}`); return 1; }
    console.error(`::error::orphan classifier crashed: ${e && e.stack ? e.stack : e}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
