/**
 * shared-by-default-legacy-kql.mjs -- READ-ONLY count of the legacy KQL items the
 * #5614 shared-workspace-database change leaves behind (PRP shared-by-default,
 * item 8 step 1). It COUNTS; it does not adopt, migrate or repair anything. The
 * only Cosmos verb is a SQL SELECT and the only az verbs are list/show-style reads.
 *
 * CLASSES (a kql-database / eventhouse item is in exactly one)
 *   shared     server-owned receipt carries shared:'true' (or names its own
 *              workspace database).
 *   dedicated  a server-owned record names an own (non-loomws_) database: the
 *              receipt, or state.adxCreatedDatabases.
 *   legacy-L1  NO usable receipt, and user-writable state.kqlDatabase /
 *              state.database names a non-loomws_ database that no server-owned
 *              record names. Auto-bind ignores that value and re-points the item
 *              at its workspace database (the old database is left untouched).
 *   legacy-route NO usable receipt and a declared key (kqlDatabase / database /
 *              databaseName) names a database the server does not record. The ITEM
 *              ROUTES refuse it (HTTP 409, declaredUnentitledDatabase).
 *   legacy-L2  none of the above, but state.databases (strings or {name}) names a
 *              database that is not entitled; the item routes no longer admit it
 *              (declaredDatabases / scopeAdxDatabase).
 *   unbound    none of the above: nothing in state names an own database.
 *
 * FLAGS are independent of the primary class and computed on EVERY item, under any
 * receipt: l1 (auto-bind drops kqlDatabase/database), l2 (unentitled
 * state.databases entries), route, repoint (a receipt exists but state.kqlDatabase
 * names another database). Recycled items are counted apart, not classified.
 * Output carries counts, ids and an unsalted 12-hex sha256 prefix per database (guessable names are recoverable): NO database
 * name and NO subscription id (public repository).
 *
 * The classifier MIRRORS apps/fiab-console/lib/azure/{kql-workspace-db,
 * auto-bind-providers}.ts. It is not trusted to: the vitest
 * lib/azure/__tests__/legacy-kql-classify-parity-5614.test.ts runs shared
 * fixtures through both and fails when they disagree.
 *
 * A read failure of any kind (auth, 401/403, network, a page that fails, an empty
 * database) ABORTS non-zero with the cause; a count is never printed from a
 * partial read.
 *
 * Env: LOOM_SUBSCRIPTIONS (comma list, required), LOOM_COSMOS_ACCOUNT (optional;
 *      blank = read from the loom-console Container App via ARM),
 *      LOOM_COSMOS_DATABASE (default loom), OUT_DIR (default
 *      temp/shared-by-default-legacy-kql), GITHUB_STEP_SUMMARY (optional).
 * Exit: 0 counted; 1 abort.
 */
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// No shebang and no import of orphan-classify.mjs on purpose: the vitest parity test
// imports this file, and vite-node cannot load a module that starts with `#!`.
// Run it as `node scripts/csa-loom/shared-by-default-legacy-kql.mjs`.
const COSMOS_DATA_READER_ROLE_ID = '00000000-0000-0000-0000-000000000001';
const CONSOLE_APP_NAME = 'loom-console';
const COSMOS_ENV_VAR = 'LOOM_COSMOS_ACCOUNT';

/** A read failed or the evidence is not trustworthy: nothing is counted. */
export class Abort extends Error {}

function realAz() {
  return (args) => {
    try {
      return execFileSync(process.env.AZ_BIN || 'az', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
    } catch (e) {
      const err = String(e.stderr || e.message || e).trim().split('\n').slice(-3).join(' | ');
      throw new Error(`az ${args.slice(0, 3).join(' ')} failed: ${err}`);
    }
  };
}

/**
 * The live Cosmos account NAME: the explicit pick, else LOOM_COSMOS_ACCOUNT from the
 * deployed `loom-console` Container App's env read through ARM (same rule as
 * orphan-classify.mjs resolveCosmosPick). Any miss aborts naming what was looked up.
 */
function resolveCosmosPick(az, subs, explicit) {
  if (explicit) return explicit;
  const found = [];
  for (const s of subs) {
    const apps = azJson(az, `container app ${CONSOLE_APP_NAME} @ ${s}`, ['containerapp', 'list', '--subscription', s, '--query', `[?name=='${CONSOLE_APP_NAME}'].{id:id}`]);
    if (!Array.isArray(apps)) throw new Abort(`read FAILED [container app ${CONSOLE_APP_NAME} @ ${s}]: expected a JSON array.`);
    for (const a of apps) found.push(a);
  }
  const what = `the Container App "${CONSOLE_APP_NAME}" in ${subs.length} subscription(s) (env ${COSMOS_ENV_VAR})`;
  if (found.length === 0) throw new Abort(`cannot resolve the Loom Cosmos account: looked up ${what} and it was not found. Pass the cosmos_account input. Nothing was counted.`);
  if (found.length > 1) throw new Abort(`cannot resolve the Loom Cosmos account: ${found.length} Container Apps named "${CONSOLE_APP_NAME}" found, so the right one is ambiguous. Pass the cosmos_account input. Nothing was counted.`);
  const envs = azJson(az, `container app ${CONSOLE_APP_NAME} env`, ['resource', 'show', '--ids', found[0].id, '--query', 'properties.template.containers[].env[]']);
  const values = [...new Set((Array.isArray(envs) ? envs : []).filter((e) => e && e.name === COSMOS_ENV_VAR).map((e) => (typeof e.value === 'string' ? e.value.trim() : '')).filter(Boolean))];
  if (values.length !== 1) throw new Abort(`cannot resolve the Loom Cosmos account: the Container App "${CONSOLE_APP_NAME}" has ${values.length} distinct literal ${COSMOS_ENV_VAR} value(s), expected exactly 1. Pass the cosmos_account input. Nothing was counted.`);
  return values[0];
}
export const KQL_ITEM_TYPES = ['kql-database', 'eventhouse'];
export const CLASSES = ['shared', 'dedicated', 'legacy-L1', 'legacy-L2', 'legacy-route', 'unbound'];
export const WORKSPACE_DB_PREFIX = 'loomws_';
const PLATFORM_DATABASES = ['loomdb_workspace_monitor', 'loomdb_default', 'loomdb-default'];

// ---- pure mirrors of the TS ------------------------------------------------

/** Mirror of shortNameHash (backing-name.ts): fnv1a, 8 hex. */
export function shortNameHash(s) {
  let h = 0x811c9dc5;
  const text = String(s ?? '');
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Mirror of workspaceDatabaseName (kql-workspace-db.ts); throws on an empty id. */
export function workspaceDatabaseName(workspaceId) {
  const raw = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!raw) throw new Error('empty workspace id');
  const candidate = `${WORKSPACE_DB_PREFIX}${raw}`;
  let name = candidate.replaceAll(/[^A-Za-z0-9_]/g, '_');
  if (name.length > 50) name = name.slice(0, 50);
  if (name.length === 0) name = 'loomdb';
  const hyphenOnly = candidate.replaceAll(/-/g, '_');
  if (name === hyphenOnly && candidate.length <= 50) return name;
  const suffix = `_${shortNameHash(raw)}`;
  return `${name.slice(0, 50 - suffix.length)}${suffix}`;
}

export function isWorkspaceDatabaseName(name) {
  return typeof name === 'string' && name.trim().toLowerCase().startsWith(WORKSPACE_DB_PREFIX);
}

export function isForeignWorkspaceDatabase(name, workspaceId) {
  if (!isWorkspaceDatabaseName(name)) return false;
  const ws = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!ws) return true;
  try { return String(name).trim() !== workspaceDatabaseName(ws); } catch { return true; }
}

export function isPlatformDatabase(name, env = process.env) {
  if (typeof name !== 'string' || !name.trim()) return false;
  const n = name.trim().toLowerCase();
  if (PLATFORM_DATABASES.includes(n)) return true;
  const envDefault = String(env.LOOM_KUSTO_DEFAULT_DB || '').trim().toLowerCase();
  return !!envDefault && n === envDefault;
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Mirror of kqlReceiptDatabase: the database the server-owned receipt names, or null. */
export function receiptDatabase(state, workspaceId, env = process.env) {
  const prov = state?.provisioning;
  if (!prov || (prov.status !== 'created' && prov.status !== 'exists')) return null;
  for (const v of [prov.secondaryIds?.database, prov.resourceId]) {
    const n = str(v);
    if (n && !isForeignWorkspaceDatabase(n, workspaceId) && !isPlatformDatabase(n, env)) return n;
  }
  return null;
}

/**
 * Mirror of kqlOwnedDatabases (auto-bind-providers.ts): receipt database,
 * state.adxCreatedDatabases, and the workspace database. Names are trimmed.
 */
export function ownedDatabases(item, env = process.env) {
  const owned = new Set();
  const r = receiptDatabase(item.state, item.workspaceId, env);
  if (r) owned.add(r);
  const created = item.state?.adxCreatedDatabases;
  if (Array.isArray(created)) for (const d of created) if (typeof d === 'string' && d.trim()) owned.add(d.trim());
  if (item.workspaceId) { try { owned.add(workspaceDatabaseName(item.workspaceId)); } catch { /* undecidable */ } }
  return owned;
}

/**
 * Mirror of `namesOf` (adx-item-scope.ts): a list whose entries are strings OR
 * `{name}` objects, trimmed, empties dropped.
 */
export function namesOf(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) out.push(entry.trim());
    else if (entry && typeof entry === 'object') {
      const v = entry.name;
      if (typeof v === 'string' && v.trim()) out.push(v.trim());
    }
  }
  return out;
}

/** Mirror of `ownName` (adx-item-scope.ts): a trimmed name that is neither another workspace's database nor a platform one. */
function ownName(v, workspaceId, env) {
  const n = str(v);
  return n && !isForeignWorkspaceDatabase(n, workspaceId) && !isPlatformDatabase(n, env) ? n : null;
}

/** Mirror of `entitledDeclared`: the databases the SERVER records for the item (workspace db, receipt db, namesOf(adxCreatedDatabases)). */
export function entitledDatabases(item, env = process.env) {
  const out = new Set();
  if (item.workspaceId) { try { out.add(workspaceDatabaseName(item.workspaceId)); } catch { /* undecidable */ } }
  const r = receiptDatabase(item.state, item.workspaceId, env);
  if (r) out.add(r);
  for (const n of namesOf(item.state?.adxCreatedDatabases)) out.add(n);
  return out;
}

/** Every database name an item's state mentions, under any key and either entry shape (the claimed-elsewhere index). */
export function mentionedDatabases(item, env = process.env) {
  const out = new Set();
  const s = item.state || {};
  const r = receiptDatabase(s, item.workspaceId, env);
  if (r) out.add(r);
  for (const v of [s.provisioning?.secondaryIds?.database, s.provisioning?.resourceId, s.kqlDatabase, s.database, s.databaseName]) { const n = str(v); if (n) out.add(n); }
  for (const n of namesOf(s.adxCreatedDatabases)) out.add(n);
  for (const n of namesOf(s.databases)) out.add(n);
  return out;
}

/** Names the user-writable keys carry that auto-bind DROPS (kqlServerState) and that are not loomws_*. */
export function droppedNonWorkspace(item, keys, env = process.env) {
  const owned = ownedDatabases(item, env);
  const names = [];
  for (const k of keys) {
    const v = item.state?.[k];
    if (typeof v !== 'string') continue;
    const n = v.trim();
    if (n && !owned.has(n) && !isWorkspaceDatabaseName(n) && !names.includes(n)) names.push(n);
  }
  return names;
}

/**
 * L2 names, computed on EVERY item whatever its receipt: entries of state.databases
 * (string or {name}) that the post-#5730 item routes no longer admit, i.e. not in
 * `declaredDatabases` (adx-item-scope.ts: entitled only). Own-workspace and
 * platform databases are excluded; another workspace's is refused elsewhere.
 */
export function l2Names(item, env = process.env) {
  const entitled = entitledDatabases(item, env);
  const out = [];
  for (const n of namesOf(item.state?.databases)) {
    if (!entitled.has(n) && !isWorkspaceDatabaseName(n) && !isPlatformDatabase(n, env) && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Item-route names: with NO usable receipt, the declared keys the item routes now
 * refuse (HTTP 409, `declaredUnentitledDatabase`). Mirror, but ALL matches, not
 * the first.
 */
export function routeNames(item, env = process.env) {
  if (receiptDatabase(item.state, item.workspaceId, env)) return [];
  const entitled = entitledDatabases(item, env);
  const out = [];
  for (const k of ['kqlDatabase', 'database', 'databaseName']) {
    const n = ownName(item.state?.[k], item.workspaceId, env);
    if (n && !entitled.has(n) && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Re-point names: the item HAS a receipt, but state.kqlDatabase names a different
 * non-loomws_ database the server does not own. Pre-#5730 the binder honoured
 * kqlDatabase; post-#5730 it binds the receipt's database.
 */
export function repointNames(item, env = process.env) {
  if (!receiptDatabase(item.state, item.workspaceId, env)) return [];
  // existingBinding used `kqlDatabase || database`: only the first non-empty of the two was ever bound.
  const key = ['kqlDatabase', 'database'].find((k) => str(item.state?.[k])) ?? 'kqlDatabase';
  return droppedNonWorkspace(item, [key], env);
}

/**
 * Classify ONE item (pure). `class` is the PRIMARY class; the four flag lists
 * (l1, l2, route, repoint) are independent and computed on every item, so a
 * receipt-bearing eventhouse with extra databases in state.databases still reports them.
 */
export function classifyItem(item, env = process.env) {
  const sids = item.state?.provisioning?.secondaryIds;
  const receiptDb = receiptDatabase(item.state, item.workspaceId, env);
  const l1 = receiptDb ? [] : droppedNonWorkspace(item, ['kqlDatabase', 'database'], env);
  const l2 = l2Names(item, env);
  const route = routeNames(item, env);
  const repoint = repointNames(item, env);
  const flags = { l1, l2, route, repoint };
  if (receiptDb) {
    return { class: sids?.shared === 'true' || isWorkspaceDatabaseName(receiptDb) ? 'shared' : 'dedicated', flags };
  }
  if (l1.length) return { class: 'legacy-L1', flags };
  if (route.length) return { class: 'legacy-route', flags };
  if (l2.length) return { class: 'legacy-L2', flags };
  const own = namesOf(item.state?.adxCreatedDatabases).filter((d) => !isWorkspaceDatabaseName(d));
  return { class: own.length ? 'dedicated' : 'unbound', flags };
}

/** Salt-free sha256 prefix (12 hex): lets rows be correlated without publishing a database name. */
export function nameHash(name) {
  return createHash('sha256').update(String(name)).digest('hex').slice(0, 12);
}

/** True when the item is in the recycle bin (`state._recycled` defined and not null; NOT_RECYCLED in item-crud.ts). */
export function isRecycled(item) {
  const v = item.state?._recycled;
  return v !== undefined && v !== null;
}

/** items = [{id, workspaceId, itemType, state}] -> { rows, counts, flagCounts, recycled, total, itemsRead }. */
export function classifyAll(items, env = process.env) {
  const claims = new Map(); // lowercased db name -> Set of item ids (recycled items still claim: a restore revives them)
  const dashboardsPerWorkspace = new Map();
  for (const it of items) {
    for (const n of mentionedDatabases(it, env)) {
      const k = n.toLowerCase();
      if (!claims.has(k)) claims.set(k, new Set());
      claims.get(k).add(it.id);
    }
    if (it.itemType === 'kql-dashboard' && !isRecycled(it)) dashboardsPerWorkspace.set(it.workspaceId, (dashboardsPerWorkspace.get(it.workspaceId) ?? 0) + 1);
  }
  const kqlAll = items.filter((i) => KQL_ITEM_TYPES.includes(i.itemType));
  const kql = kqlAll.filter((i) => !isRecycled(i));
  const recycled = kqlAll.length - kql.length;
  const counts = Object.fromEntries(CLASSES.map((c) => [c, 0]));
  const flagCounts = { l1: 0, l2: 0, route: 0, repoint: 0 };
  const rows = [];
  for (const it of kql) {
    const c = classifyItem(it, env);
    if (!CLASSES.includes(c.class)) throw new Abort(`item ${it.id}: class ${JSON.stringify(c.class)} is not one of ${CLASSES.join('/')}`);
    counts[c.class] += 1;
    const kindsByName = new Map();
    for (const [kind, names] of Object.entries(c.flags)) {
      if (names.length) flagCounts[kind] += 1;
      for (const n of names) kindsByName.set(n, [...(kindsByName.get(n) ?? []), kind]);
    }
    if (kindsByName.size === 0) continue;
    rows.push({
      itemId: it.id, workspaceId: it.workspaceId, itemType: it.itemType, class: c.class,
      sameWorkspaceDashboards: dashboardsPerWorkspace.get(it.workspaceId) ?? 0,
      databases: [...kindsByName].map(([name, kinds]) => ({
        name, kinds,
        claimedElsewhere: [...(claims.get(name.toLowerCase()) ?? [])].filter((id) => id !== it.id).sort(),
      })),
    });
  }
  const sum = CLASSES.reduce((a, c) => a + counts[c], 0);
  if (sum !== kql.length) {
    throw new Abort(`counts sum to ${sum} but ${kql.length} non-recycled KQL items were read. Refusing to publish a census that does not add up.`);
  }
  return { rows, counts, flagCounts, recycled, total: kql.length, itemsRead: items.length };
}

/**
 * The publishable form of the rows: NO database name (salt-free sha256 prefix
 * instead) and only a COUNT of the other items that claim it. Item and workspace ids are kept.
 */
export function publicRows(rows) {
  return rows.map((r) => ({
    itemId: r.itemId, workspaceId: r.workspaceId, itemType: r.itemType, class: r.class,
    sameWorkspaceDashboards: r.sameWorkspaceDashboards,
    databases: r.databases.map((d) => ({ hash: nameHash(d.name), kinds: d.kinds, claimedElsewhereCount: d.claimedElsewhere.length })),
  }));
}

/** A Cosmos error body for an error message: account name and every GUID redacted FIRST, then capped at 200 chars. */
export function safeBody(text, accountName) {
  let t = redactGuids(text);
  if (accountName) t = t.split(accountName).join('<account>');
  return t.slice(0, 200);
}

/** Redact every GUID (subscription, tenant, resource ids) from an error text. */
export function redactGuids(text) {
  return String(text).replaceAll(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g, '<guid>');
}

// ---- collection (reads only; any failure aborts) ---------------------------

const ITEMS_SQL = 'SELECT c.id, c.workspaceId, c.itemType, c.state.provisioning AS provisioning, c.state.kqlDatabase AS kqlDatabase, c.state.database AS database, c.state.databaseName AS databaseName, c.state._recycled AS recycled, c.state.databases AS databases, c.state.adxCreatedDatabases AS adxCreatedDatabases FROM c';

/** The projected row back into the `state` shape the classifier reads. */
export function toItem(d) {
  const state = {};
  for (const k of ['provisioning', 'kqlDatabase', 'database', 'databaseName', 'databases', 'adxCreatedDatabases']) if (d[k] !== undefined && d[k] !== null) state[k] = d[k];
  if (d.recycled !== undefined && d.recycled !== null) state._recycled = d.recycled;
  return { id: d.id, workspaceId: d.workspaceId, itemType: d.itemType, state };
}

function azJson(az, what, args) {
  let out;
  try { out = az([...args, '-o', 'json']); } catch (e) { throw new Abort(`read FAILED [${what}]: ${e.message}. Nothing was counted.`); }
  try { return JSON.parse(out || '[]'); } catch { throw new Abort(`read FAILED [${what}]: az returned non-JSON output. Nothing was counted.`); }
}

export async function readItems({ az, subs, pick, db, fetchImpl = fetch }) {
  const cosmosPick = resolveCosmosPick(az, subs, pick);
  const accounts = [];
  for (const s of subs) {
    const list = azJson(az, `cosmos accounts @ ${s}`, ['cosmosdb', 'list', '--subscription', s, '--query', "[?starts_with(name,'cosmos-loom')].{name:name,id:id,endpoint:documentEndpoint}"]);
    for (const a of list) if (!accounts.some((x) => x.id === a.id)) accounts.push(a);
  }
  const chosen = accounts.filter((a) => a.name === cosmosPick);
  if (chosen.length !== 1) throw new Abort(`cannot resolve the Loom Cosmos account "${cosmosPick}": ${accounts.length} cosmos-loom* account(s) listed [${accounts.map((a) => a.name).join(', ')}]. Nothing was counted.`);
  const acct = chosen[0];
  const host = new URL(acct.endpoint);
  const token = () => az(['account', 'get-access-token', '--resource', `${host.protocol}//${host.host}`, '--query', 'accessToken', '-o', 'tsv']).trim();
  const docs = [];
  let cont;
  let pages = 0;
  do {
    const res = await fetchImpl(`${host.protocol}//${host.host}/dbs/${encodeURIComponent(db)}/colls/items/docs`, {
      method: 'POST', // Cosmos SQL queries are POSTed; this is a SELECT (isquery header below).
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
      body: JSON.stringify({ query: ITEMS_SQL, parameters: [] }),
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new Abort(`Cosmos read of the resolved account/${db}/items returned HTTP ${res.status} on page ${pages + 1}. The run identity lacks data-plane read: needs "Cosmos DB Built-in Data Reader" (role definition ${COSMOS_DATA_READER_ROLE_ID}) on the resolved Cosmos account. Nothing was counted. Detail: ${safeBody(text, acct.name)}`);
    }
    if (res.status !== 200) throw new Abort(`Cosmos read FAILED on page ${pages + 1}: HTTP ${res.status}: ${safeBody(text, acct.name)}. Nothing was counted.`);
    let body;
    try { body = JSON.parse(text); } catch { throw new Abort(`Cosmos read FAILED on page ${pages + 1}: non-JSON body. Nothing was counted.`); }
    if (!Array.isArray(body.Documents)) throw new Abort(`Cosmos read FAILED on page ${pages + 1}: no Documents array. Nothing was counted.`);
    docs.push(...body.Documents);
    pages += 1;
    cont = res.headers.get('x-ms-continuation') || undefined;
  } while (cont);
  if (docs.length === 0) throw new Abort(`The resolved Cosmos account database "${db}" returned 0 items: a wrong or empty database, not a clean estate. Nothing was counted.`);
  return { items: docs.map(toItem), cosmosAccount: acct.name, pages };
}

const KIND_LABEL = { l1: 'L1', l2: 'L2', route: 'route', repoint: 're-point' };

/**
 * The report. It carries NO database name and NO subscription id: step summaries
 * and artifacts of a public repository are readable by any signed-in GitHub user.
 */
export function renderSummary({ counts, flagCounts, recycled, rows, total, itemsRead, meta }) {
  const L = ['# Legacy KQL items before the shared-database deploy (read-only count)', ''];
  L.push('**This run wrote nothing.** Adoption of the legacy classes is NOT decided; this is the count that informs that decision.', '');
  L.push(`Read ${itemsRead} items (${meta.pages} page(s)); ${total + recycled} are kql-database / eventhouse, of which ${recycled} are in the recycle bin and are not classified. Classified: ${total}.`, '');
  L.push('| primary class | items |', '|---|---:|');
  for (const c of CLASSES) L.push(`| ${c} | ${counts[c]} |`);
  L.push(`| **total** | ${total} |`, '');
  L.push('Flags are independent of the primary class (an item can carry several, under any receipt):', '', '| flag | items |', '|---|---:|');
  for (const [k, label] of Object.entries(KIND_LABEL)) L.push(`| ${label} | ${flagCounts[k]} |`);
  L.push('', `## Rows with at least one flag (${rows.length})`, '', 'Database names are shown as a 12-hex sha256 prefix; the in-VNet adoption step resolves them.', '');
  L.push('| item | workspace | type | class | database (hash) | flags | claimed by N other items | kql-dashboards in workspace |', '|---|---|---|---|---|---|---:|---:|');
  for (const r of publicRows(rows)) {
    for (const d of r.databases) L.push(`| ${r.itemId} | ${r.workspaceId} | ${r.itemType} | ${r.class} | ${d.hash} | ${d.kinds.map((k) => KIND_LABEL[k]).join('+')} | ${d.claimedElsewhereCount} | ${r.sameWorkspaceDashboards} |`);
  }
  return L.join('\n');
}

export async function run({ env = process.env, az = realAz(), readImpl = readItems } = {}) {
  const subs = [...new Set((env.LOOM_SUBSCRIPTIONS || '').split(',').map((s) => s.trim()).filter(Boolean))];
  if (subs.length === 0) throw new Abort('LOOM_SUBSCRIPTIONS is empty: nothing to read, so nothing was counted.');
  const read = await readImpl({ az, subs, pick: env.LOOM_COSMOS_ACCOUNT || '', db: env.LOOM_COSMOS_DATABASE || 'loom' });
  const result = classifyAll(read.items, env);
  // meta carries no subscription id and no account name: it is published.
  return { ...result, meta: { pages: read.pages } };
}

export async function main(env = process.env, io = {}) {
  try {
    const result = await run({ env, ...io });
    const out = env.OUT_DIR || 'temp/shared-by-default-legacy-kql';
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/legacy-kql.json`, JSON.stringify({ meta: result.meta, counts: result.counts, flagCounts: result.flagCounts, recycled: result.recycled, rows: publicRows(result.rows) }, null, 2));
    const md = renderSummary(result);
    writeFileSync(`${out}/legacy-kql.md`, md);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`);
    console.log(md);
    return 0;
  } catch (e) {
    // Every GUID (subscription, tenant, resource ids) is redacted from the error text: logs of a public repo are public.
    if (e instanceof Abort) { console.error(`::error::legacy KQL count ABORTED: ${redactGuids(e.message)}`); return 1; }
    console.error(`::error::legacy KQL count crashed: ${redactGuids(e && e.stack ? e.stack : e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
