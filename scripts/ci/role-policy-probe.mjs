#!/usr/bin/env node
/**
 * Role-policy probe: ask a RUNNING console whether the Cosmos navigator, AI
 * Search, vector store and graph query handlers apply the role policy.
 *
 * What it checks
 *   - no session            -> one navigator GET answers 401
 *   - signed in, non-admin  -> every handler under app/api/cosmos answers
 *                              403 `admin_only` (handler list read from disk)
 *                              and so does every handler under ACCESS_ROOTS
 *                              that has a request in ACCESS_REQUESTS
 *   - gaps                  -> a handler in ACCESS_UNMEASURED is not sent; the
 *                              table lists it as UNMEASURED with the reason
 *   - domain admin          -> the AI Search service read returns no admin
 *                              keys (only with LOOM_PROBE_DOMAIN_ADMIN_GROUP)
 *   - controls              -> the non-admin session is accepted by /api/me and
 *                              the admin session gets past one navigator GET, so
 *                              a broken session cannot pass as a refusal.
 *                              One admin control per route family.
 *   - admin                 -> a write naming the Loom database answers 403
 *                              `loom_own_store`
 *
 * Every request is chosen so it reads and changes no real data even if the check
 * it probes were absent: random names that match nothing, or input that fails
 * validation. `why` on each request says which. It is not free of side effects:
 * the console records activity for the random caller id (the idle auto-pause
 * signal reads it) and counts the request against that id's rate limit.
 * The vitest files role-policy-probe-requests.test.ts (under app/api/cosmos and
 * app/api/ai-search) run each request past the role check and record which
 * client functions it reaches.
 *
 * The handler list is read from the checkout, so the checkout must be the commit
 * the console is running; otherwise nothing is sent and the run is unmeasured.
 *
 * Exit: 0 pass, 1 defect, 2 unmeasured (a declared gap does not set 2). Cookies and response bodies are never
 * printed; the table carries the status and the error code only.
 *
 * Env: LOOM_URL, SESSION_SECRET, LOOM_AUTOMATION_OID (admin; optional),
 *      EXPECTED_SHA (optional), LOOM_COSMOS_DATABASE, LOOM_COSMOS_ENDPOINT,
 *      LOOM_COSMOS_ACCOUNT, LOOM_COSMOS_ACCOUNT_ENDPOINT (the console's own),
 *      LOOM_PROBE_DOMAIN_ADMIN_GROUP + LOOM_TENANT_ID (domain admin; optional).
 */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COOKIE_NAME, mintLoomSessionCookie } from '../../apps/fiab-console/e2e/auth/mint-cookie.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const API_DIR = 'apps/fiab-console/app/api';
export const API_ROOT = join(REPO_ROOT, API_DIR);
export const COSMOS_API_ROOT = join(API_ROOT, 'cosmos');

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const NO_PARAMS = 'no query parameters, so no database or container is named; the handler answers 400';
const EMPTY_BODY = 'the body is {}, so no database, container or item is named; the handler answers 400';

const get = (route) => ({ route, method: 'GET', why: 'a read; ' + NO_PARAMS });
const send = (route, method) => ({ route, method, body: {}, why: EMPTY_BODY });
const del = (route) => ({ route, method: 'DELETE', why: NO_PARAMS });

/** One request per exported handler. A handler missing here fails the probe. */
export const PROBE_REQUESTS = [
  { route: 'account', method: 'GET', why: 'a read of the account description' },
  { route: 'account-management', method: 'GET', why: 'a read of the account settings' },
  {
    route: 'account-management',
    method: 'PATCH',
    body: {},
    why: 'the body is {}, so no section is named; the handler answers 400, or 403 on the Loom account',
  },
  get('container-settings'),
  send('container-settings', 'PATCH'),
  get('container-throughput'),
  send('container-throughput', 'PATCH'),
  get('containers'),
  send('containers', 'POST'),
  del('containers'),
  { route: 'databases', method: 'GET', why: 'a read of the database list' },
  send('databases', 'POST'),
  del('databases'),
  get('items'),
  send('items', 'POST'),
  send('items/action', 'POST'),
  send('items/rerank', 'POST'),
  get('scripts'),
  send('scripts', 'PUT'),
  del('scripts'),
  send('scripts/execute', 'POST'),
];

/** Route trees whose every handler needs a request or a declared gap. */
export const ACCESS_ROOTS = [
  'ai-search',
  'items/ai-search-index',
  'items/vector-store/[id]',
  'items/cosmos-db/[id]',
  'items/cosmos-gremlin-graph/[id]',
];

/** Stands for a random name that matches nothing, in a query value. */
export const RANDOM = 'PROBE';

const NOTHING_NAMED = 'no name is given; the handler answers 400';
const MISSING_INPUT = 'the body is {}, so required input is missing; the handler answers 400';
const NO_ITEM = 'the item id is random, so the lookup finds nothing; the handler answers 404';
const NO_OBJECT = 'the name is random, so the service answers 404';

const ask = (route, method, why, extra = {}) => ({ route, method, why, ...extra });
const noBody = (route, method, why = NOTHING_NAMED) => ask(route, method, why);
const empty = (route, method = 'POST', why = MISSING_INPUT) => ask(route, method, why, { body: {} });

/** One request per handler that can be asked safely. */
export const ACCESS_REQUESTS = [
  empty('ai-search/aliases'),
  noBody('ai-search/aliases', 'DELETE'),
  empty('ai-search/datasources'),
  noBody('ai-search/datasources', 'DELETE'),
  empty('ai-search/debug-sessions'),
  noBody('ai-search/debug-sessions', 'DELETE'),
  empty('ai-search/indexers'),
  noBody('ai-search/indexers', 'DELETE'),
  ask('ai-search/indexes', 'GET', 'lists the indexes of a search service with a random name, which does not exist', {
    query: { service: RANDOM },
  }),
  empty('ai-search/indexes'),
  noBody('ai-search/indexes', 'DELETE'),
  noBody('ai-search/indexes/[name]', 'GET', NO_OBJECT),
  ask('ai-search/indexes/[name]', 'PUT', 'the body is null, so there is no definition; the handler answers 400', {
    body: null,
  }),
  empty('ai-search/indexes/[name]/analyze'),
  empty('ai-search/indexes/[name]/search', 'POST', 'searches an index with a random name, which does not exist'),
  empty('ai-search/knowledge-bases'),
  noBody('ai-search/knowledge-bases', 'DELETE'),
  noBody('ai-search/knowledge-bases/[name]', 'GET', NO_OBJECT),
  empty('ai-search/knowledge-bases/[name]/retrieve'),
  empty('ai-search/knowledge-sources'),
  noBody('ai-search/knowledge-sources', 'DELETE'),
  // Domain admins may open this page, so its rule is the landing-zone one.
  ask('ai-search/service', 'POST', 'the body is {}, so no action is named; the handler answers 400', {
    body: {},
    refusal: 'forbidden',
  }),
  ask('ai-search/skillsets', 'GET', NO_OBJECT, { query: { name: RANDOM } }),
  empty('ai-search/skillsets'),
  noBody('ai-search/skillsets', 'DELETE'),
  empty('ai-search/synonymmaps'),
  noBody('ai-search/synonymmaps', 'DELETE'),
  empty('items/ai-search-index'),
  empty('items/ai-search-index/[id]/analyze'),
  noBody('items/ai-search-index/[id]/bind', 'GET', NO_ITEM),
  empty('items/ai-search-index/[id]/bind'),
  noBody('items/ai-search-index/[id]/indexers', 'GET', NO_ITEM),
  empty('items/ai-search-index/[id]/indexers'),
  // The item is loaded before the role is checked, so a caller with no item
  // only learns that item access holds.
  ask('items/ai-search-index/[id]', 'GET', NO_ITEM, { refusal: 'item' }),
  empty('items/ai-search-index/[id]', 'PUT'),
  noBody('items/ai-search-index/[id]', 'DELETE', NO_ITEM),
  empty('items/ai-search-index/[id]/search', 'POST', NO_ITEM),
  noBody('items/ai-search-index/[id]/stats', 'GET', NO_ITEM),
  noBody('items/vector-store/[id]/index', 'GET'),
  empty('items/vector-store/[id]/index'),
  empty('items/vector-store/[id]/index', 'PUT'),
  empty('items/vector-store/[id]/search'),
  noBody('items/vector-store/[id]/sync', 'GET'),
  empty('items/vector-store/[id]/sync'),
  empty('items/cosmos-db/[id]/gremlin'),
  empty('items/cosmos-gremlin-graph/[id]/query'),
];

const gap = (route, method, reason) => ({ route, method, reason });
const LISTS = 'takes no name, so without the check it would list real objects';
const OTHER_RULE = 'its rule is not the tenant-admin one';

/** Handlers under ACCESS_ROOTS that are not sent. */
export const ACCESS_UNMEASURED = [
  gap('ai-search/aliases', 'GET', LISTS),
  gap('ai-search/datasources', 'GET', LISTS),
  gap('ai-search/debug-sessions', 'GET', LISTS),
  gap('ai-search/indexers', 'GET', LISTS),
  gap('ai-search/knowledge-bases', 'GET', LISTS),
  gap('ai-search/knowledge-sources', 'GET', LISTS),
  gap('ai-search/synonymmaps', 'GET', LISTS),
  gap('items/ai-search-index', 'GET', LISTS),
  gap('ai-search/service', 'GET', 'without the check it would read the real service and its query keys'),
  gap('ai-search/service/metrics', 'GET', `without the check it would read real metrics; ${OTHER_RULE}`),
  gap('ai-search/index-my-data/prepare', 'GET', `follows access to a source item; ${OTHER_RULE}`),
  gap('ai-search/index-my-data/run', 'POST', `follows write access to a source item; ${OTHER_RULE}`),
  gap('ai-search/index-my-data/sources', 'GET', `lists the items of the caller; ${OTHER_RULE}`),
  gap('items/cosmos-db/[id]/keys', 'GET', `without the check it would read account keys; ${OTHER_RULE}`),
  gap('items/cosmos-db/[id]/keys', 'POST', `rotates account keys; ${OTHER_RULE}`),
  gap('items/cosmos-db/[id]/metrics', 'GET', `follows item access; ${OTHER_RULE}`),
];

/** An admin read per route family, so a refusal of everyone cannot go unnoticed. */
export const FAMILY_CONTROLS = [
  noBody('ai-search/indexes/[name]', 'GET', NO_OBJECT),
  noBody('items/ai-search-index/[id]/stats', 'GET', NO_ITEM),
  ask('items/vector-store/[id]/index', 'GET', 'asks whether an index with a random name exists', {
    query: { name: RANDOM },
  }),
  empty('items/cosmos-gremlin-graph/[id]/query', 'POST', 'the body is {}, so no query runs; the handler answers 400'),
];

const randomName = () => `role-policy-probe-${randomUUID().slice(0, 8)}`;

/** The URL path of a request, with random names filled in. */
export function accessPath(q, name = randomName()) {
  const query = Object.entries(q.query ?? {}).map(([k, v]) => `${k}=${v === RANDOM ? name : v}`).join('&');
  return `/api/${q.route.replace(/\[[^\]]+\]/g, name)}${query ? `?${query}` : ''}`;
}

/** `{route, method}` for every handler under ACCESS_ROOTS, routes relative to app/api. */
export function listAccessHandlers(apiRoot = API_ROOT) {
  return ACCESS_ROOTS.flatMap((root) => listHandlers(join(apiRoot, root))
    .map((h) => ({ route: h.route ? `${root}/${h.route}` : root, method: h.method })));
}

/** The commit the handler list is read from, or null when the route files differ from it. */
export function sourceCommit(repoRoot = REPO_ROOT) {
  const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim();
  try {
    if (git('status', '--porcelain', '--untracked-files=all', '--', API_DIR)) return null;
    return git('rev-parse', 'HEAD').toLowerCase();
  } catch {
    return null;
  }
}

/** The navigator GET used for the 401 row and the admin control. */
export const CONTROL_ROUTE = 'databases';

/** `{route, method}` for every handler exported by a route.ts under `root`. */
export function listHandlers(root = COSMOS_API_ROOT) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') walk(join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
      } else if (/^route\.(ts|tsx|js|mjs)$/.test(entry.name)) {
        const source = readFileSync(join(dir, entry.name), 'utf8');
        const names = [...source.matchAll(/^export\s+(?:async\s+function|function|const|let)\s+([A-Z]+)\b/gm)]
          .map((m) => m[1])
          .filter((n) => METHODS.includes(n));
        // A re-export would hide a method from the match above.
        if (!names.length || /^export\s*(\{|\*)/m.test(source)) {
          throw new Error(`cannot list the handlers of ${rel}/${entry.name}: export each method as \`export const X\``);
        }
        for (const method of names) out.push({ route: rel, method });
      }
    }
  };
  walk(root, '');
  return out;
}

/** The same answer as navigatorUsesLoomAccount() in lib/azure/loom-own-store.ts. */
export function navigatorSharesLoomAccount(env) {
  const account = (value) => {
    if (!value) return undefined;
    try {
      const url = new URL(value.includes('://') ? value : `https://${value}`);
      return url.hostname.split('.')[0].toLowerCase() || undefined;
    } catch {
      return undefined;
    }
  };
  const own = account(env.LOOM_COSMOS_ENDPOINT);
  if (!own) return false;
  return env.LOOM_COSMOS_ACCOUNT?.toLowerCase() === own || account(env.LOOM_COSMOS_ACCOUNT_ENDPOINT) === own;
}

/**
 * The admin write: delete a random id from a container that does not exist.
 * A delete creates nothing, and the random container name matches no container,
 * so without the refusal Cosmos answers 404 and nothing changes.
 */
export function adminWriteRequest(database, token = randomUUID()) {
  return {
    route: 'items/action',
    method: 'POST',
    body: { op: 'delete', db: database, container: `role-policy-probe-${token}`, id: randomUUID() },
    why: 'a delete of a random id in a container that does not exist',
  };
}

const safeCode = (value) => (typeof value === 'string' && /^[A-Za-z0-9_]{1,48}$/.test(value) ? value : undefined);
const describe = (r) => (r.status === 0 ? 'no response' : `${r.status}${r.code ? ` ${r.code}` : r.json ? '' : ' (not JSON)'}`);

async function call(fetchImpl, baseUrl, path, { method = 'GET', body, cookie } = {}) {
  const headers = {};
  if (cookie) headers.cookie = `${COOKIE_NAME}=${cookie}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  try {
    const res = await fetchImpl(new URL(path, baseUrl).toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    let json = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') json = parsed;
    } catch { /* an edge error page, or build-marker.txt */ }
    return { status: res.status, json, code: safeCode(json?.code), text };
  } catch {
    return { status: 0, json: null, code: undefined, text: '' };
  }
}

/** Judge a refusal row. Anything the console's own handler did not say is unmeasured. */
function judge(r, status, code) {
  if (!r.json) return 'UNMEASURED';
  if (r.status === status && (code === undefined || r.code === code)) return 'PASS';
  return 'DEFECT';
}

async function buildSha(fetchImpl, baseUrl) {
  const r = await call(fetchImpl, baseUrl, '/build-marker.txt');
  return r.status === 200 ? (/\bsha=([0-9a-f]{7,40})\b/i.exec(r.text)?.[1].toLowerCase() ?? null) : null;
}

/**
 * @param {object} a
 * @param {string} a.baseUrl
 * @param {{nonAdmin: string|null, admin: string|null, domainAdmin?: string|null}} a.sessions cookie values
 * @param {string|null} a.sourceSha commit the handler lists were read from
 * @returns {Promise<{rows: object[], sha: string|null, exitCode: 0|1|2}>}
 */
export async function runProbe({
  baseUrl, sessions, env = {}, expectedSha = '', sourceSha = null,
  handlers = listHandlers(), accessHandlers = listAccessHandlers(), fetchImpl = fetch,
}) {
  const rows = [];
  const add = (route, method, as, expected, got, verdict, declared = false) =>
    rows.push({ route, method, as, expected, got, verdict, declared });
  const path = (route) => `/api/cosmos/${route}`;

  // ── which build is this ──────────────────────────────────────────────────
  const sha = await buildSha(fetchImpl, baseUrl);
  const want = expectedSha.trim().toLowerCase();
  if (!sha) add('/build-marker.txt', 'GET', 'no session', 'a commit sha', 'unreadable', 'UNMEASURED');
  else if (want && !/^[0-9a-f]{7,40}$/.test(want)) {
    add('/build-marker.txt', 'GET', 'no session', 'expected_sha of 7-40 hex', 'expected_sha is not a sha', 'UNMEASURED');
  } else if (want) {
    const same = sha.startsWith(want) || want.startsWith(sha);
    add('/build-marker.txt', 'GET', 'no session', want, sha, same ? 'PASS' : 'DEFECT');
  }

  // Both lists and both request tables describe this checkout. Against another
  // build they are not the handler list, and `why` may not hold, so stop here.
  const source = sourceSha?.toLowerCase();
  if (!sha || !source || !(source.startsWith(sha) || sha.startsWith(source))) {
    add('handler list', '-', '-', sha ? `read at ${sha}` : 'the running commit',
      source ? `read at ${source}; nothing sent` : 'no clean commit; nothing sent', 'UNMEASURED');
    return finish(rows, sha);
  }

  // ── the handler list and the request table must be the same set ──────────
  const key = (h) => `${h.method} ${h.route}`;
  const found = new Set(handlers.map(key));
  const known = new Map(PROBE_REQUESTS.map((q) => [key(q), q]));
  for (const h of handlers) {
    if (!known.has(key(h))) add(path(h.route), h.method, 'non-admin', 'a probe request', 'none declared', 'DEFECT');
  }
  for (const q of PROBE_REQUESTS) {
    if (!found.has(key(q))) add(path(q.route), q.method, 'non-admin', 'a route file', 'no such handler', 'DEFECT');
  }

  // ── no session ───────────────────────────────────────────────────────────
  const anon = await call(fetchImpl, baseUrl, path(CONTROL_ROUTE));
  add(path(CONTROL_ROUTE), 'GET', 'no session', '401', describe(anon), judge(anon, 401));

  // ── non-admin ────────────────────────────────────────────────────────────
  let nonAdminOk = false;
  if (sessions.nonAdmin) {
    const me = await call(fetchImpl, baseUrl, '/api/me', { cookie: sessions.nonAdmin });
    nonAdminOk = me.status === 200 && me.json?.authenticated === true && me.json?.isTenantAdmin === false;
    add('/api/me', 'GET', 'non-admin', '200 signed in, not admin',
      nonAdminOk ? '200 signed in, not admin' : `${describe(me)}, session not confirmed`,
      nonAdminOk ? 'PASS' : 'UNMEASURED');
  } else {
    add('/api/me', 'GET', 'non-admin', '200 signed in, not admin', 'no session minted', 'UNMEASURED');
  }
  for (const h of handlers) {
    const q = known.get(key(h));
    if (!q) continue;
    if (!sessions.nonAdmin) {
      add(path(q.route), q.method, 'non-admin', '403 admin_only', 'not sent', 'UNMEASURED');
      continue;
    }
    const r = await call(fetchImpl, baseUrl, path(q.route), { method: q.method, body: q.body, cookie: sessions.nonAdmin });
    let verdict = r.status === 401 ? 'UNMEASURED' : judge(r, 403, 'admin_only');
    if (verdict === 'PASS' && !nonAdminOk) verdict = 'UNMEASURED';
    add(path(q.route), q.method, 'non-admin', '403 admin_only', describe(r), verdict);
  }

  // ── AI Search, vector store and graph handlers ───────────────────────────
  const listed = [...ACCESS_REQUESTS, ...ACCESS_UNMEASURED];
  const listedKeys = new Set(listed.map(key));
  const onDisk = new Set(accessHandlers.map(key));
  for (const h of accessHandlers) {
    if (!listedKeys.has(key(h))) add(`/api/${h.route}`, h.method, 'non-admin', 'a probe request or a declared gap', 'none declared', 'DEFECT');
  }
  for (const q of listed) {
    if (!onDisk.has(key(q))) add(`/api/${q.route}`, q.method, 'non-admin', 'a route file', 'no such handler', 'DEFECT');
  }
  for (const g of ACCESS_UNMEASURED) {
    add(`/api/${g.route}`, g.method, 'non-admin', 'not sent', g.reason, 'UNMEASURED', true);
  }
  for (const q of ACCESS_REQUESTS) {
    if (!onDisk.has(key(q))) continue;
    const route = `/api/${q.route}`;
    const expected = q.refusal === 'forbidden' ? '403 forbidden'
      : q.refusal === 'item' ? '403 admin_only (item access answers first)' : '403 admin_only';
    if (!sessions.nonAdmin) {
      add(route, q.method, 'non-admin', expected, 'not sent', 'UNMEASURED');
      continue;
    }
    const r = await call(fetchImpl, baseUrl, accessPath(q), { method: q.method, body: q.body, cookie: sessions.nonAdmin });
    let declared = false;
    let verdict = judge(r, 403, q.refusal === 'forbidden' ? undefined : 'admin_only');
    if (q.refusal === 'forbidden' && verdict === 'PASS' && r.json.error !== 'forbidden') verdict = 'DEFECT';
    // A 404 from the item lookup says nothing about the role check behind it.
    if (q.refusal === 'item' && r.status === 404 && r.code === 'not_found') [verdict, declared] = ['UNMEASURED', true];
    if (r.status === 401) verdict = 'UNMEASURED';
    if (verdict === 'PASS' && !nonAdminOk) verdict = 'UNMEASURED';
    add(route, q.method, 'non-admin', expected, describe(r), verdict, declared);
  }
  for (const q of FAMILY_CONTROLS) {
    const route = `/api/${q.route}`;
    if (!sessions.admin) {
      add(route, q.method, 'admin', 'not 401/403', 'no admin identity', 'UNMEASURED');
      continue;
    }
    const r = await call(fetchImpl, baseUrl, accessPath(q), { method: q.method, body: q.body, cookie: sessions.admin });
    const ok = Boolean(r.json) && r.status !== 401 && r.status !== 403;
    add(route, q.method, 'admin', 'not 401/403', describe(r), ok ? 'PASS' : 'UNMEASURED');
  }

  // ── domain admin ─────────────────────────────────────────────────────────
  const service = '/api/ai-search/service';
  const keysRow = (got, verdict, declared) =>
    add(service, 'GET', 'domain-admin', '200 without admin keys', got, verdict, declared);
  if (!sessions.domainAdmin) {
    keysRow('no domain admin group configured (LOOM_PROBE_DOMAIN_ADMIN_GROUP)', 'UNMEASURED', true);
  } else {
    const me = await call(fetchImpl, baseUrl, '/api/me', { cookie: sessions.domainAdmin });
    if (!(me.status === 200 && me.json?.authenticated === true && me.json?.isTenantAdmin === false)) {
      keysRow('not sent: session not confirmed as a non-tenant-admin', 'UNMEASURED');
    } else {
      // A 200 also shows the console took this session for a domain admin.
      const r = await call(fetchImpl, baseUrl, service, { cookie: sessions.domainAdmin });
      if (r.status !== 200 || !r.json) keysRow(describe(r), 'UNMEASURED');
      else {
        // Field names only; no value is read into the table.
        const field = r.json.adminKeys;
        const present = Boolean(field) && ('primaryKey' in field || 'secondaryKey' in field);
        const restricted = typeof field?.restricted === 'string';
        keysRow(`200, admin key fields ${present ? 'present' : 'absent'}${restricted ? ', marked restricted' : ''}`,
          !present && restricted ? 'PASS' : 'DEFECT');
      }
    }
  }

  // ── admin ────────────────────────────────────────────────────────────────
  const writeRow = (got, verdict) => add('/api/cosmos/items/action', 'POST', 'admin', '403 loom_own_store', got, verdict);
  if (!sessions.admin) {
    add(path(CONTROL_ROUTE), 'GET', 'admin', 'not 401/403', 'no admin identity', 'UNMEASURED');
    writeRow('no admin identity', 'UNMEASURED');
  } else {
    const control = await call(fetchImpl, baseUrl, path(CONTROL_ROUTE), { cookie: sessions.admin });
    const controlOk = Boolean(control.json) && control.status !== 401 && control.status !== 403;
    add(path(CONTROL_ROUTE), 'GET', 'admin', 'not 401/403', describe(control), controlOk ? 'PASS' : 'UNMEASURED');
    if (!controlOk) writeRow('not sent: admin control failed', 'UNMEASURED');
    else if (!navigatorSharesLoomAccount(env)) {
      writeRow('not sent: navigator account not shown to be the Loom account', 'UNMEASURED');
    } else {
      const q = adminWriteRequest(env.LOOM_COSMOS_DATABASE || 'loom');
      const r = await call(fetchImpl, baseUrl, path(q.route), { method: q.method, body: q.body, cookie: sessions.admin });
      let verdict = judge(r, 403, 'loom_own_store');
      // Neither of these reached the refusal being probed.
      if (r.status === 401 || r.code === 'admin_only' || r.code === 'not_configured') verdict = 'UNMEASURED';
      writeRow(describe(r), verdict);
    }
  }

  const after = await buildSha(fetchImpl, baseUrl);
  if (sha && after !== sha) {
    add('/build-marker.txt', 'GET', 'no session', `${sha} throughout`, after ?? 'unreadable', 'UNMEASURED');
  }

  return finish(rows, sha);
}

function finish(rows, sha) {
  const exitCode = rows.some((r) => r.verdict === 'DEFECT') ? 1
    : rows.some((r) => r.verdict !== 'PASS' && !r.declared) ? 2 : 0;
  return { rows, sha, exitCode };
}

export function summaryTable({ rows, sha, exitCode }) {
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  return [
    `## Role-policy probe: ${['PASS', 'DEFECT', 'UNMEASURED'][exitCode]}`,
    '',
    `Running commit: ${sha ?? 'unreadable'}. ${count('PASS')} pass, ${count('DEFECT')} defect, ${count('UNMEASURED')} unmeasured`
      + ` (${rows.filter((r) => r.declared).length} of them declared gaps).`,
    '',
    '| route | method | session | expected | got | result |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.route} | ${r.method} | ${r.as} | ${r.expected} | ${r.got} | ${r.verdict} |`),
    '',
  ].join('\n');
}

/**
 * Short-lived cookies: a random non-admin with no groups, the automation admin,
 * and (when a domain admin group and tenant id are given) a random member of it.
 */
export function mintSessions({ secret, adminOid, domainAdminGroup, tenantId, mask = () => {} }) {
  const mint = (oid, name, claims = {}) => {
    const cookie = mintLoomSessionCookie(
      { oid, name, upn: `${name}@automation.invalid`, email: `${name}@automation.invalid`, ...claims },
      900,
      secret,
    );
    mask(cookie);
    return cookie;
  };
  if (!secret) return { nonAdmin: null, admin: null, domainAdmin: null };
  let admin = null;
  if (adminOid?.trim()) {
    try {
      admin = mint(adminOid, 'role-policy-probe-admin');
    } catch {
      console.log('::warning::the admin object id was refused by the session minter; admin rows are unmeasured.');
    }
  }
  const group = domainAdminGroup?.trim();
  const tid = tenantId?.trim();
  const domainAdmin = group && tid
    ? mint(randomUUID(), 'role-policy-probe-domain', { tid, groups: [group] })
    : null;
  return { nonAdmin: mint(randomUUID(), 'role-policy-probe-user'), admin, domainAdmin };
}

async function main(env) {
  let base;
  try {
    base = new URL(env.LOOM_URL ?? '');
  } catch { /* reported below */ }
  if (base?.protocol !== 'https:') {
    console.log('::error::LOOM_URL must be an https URL; nothing was probed.');
    return 2;
  }
  const sessions = mintSessions({
    secret: env.SESSION_SECRET,
    adminOid: env.LOOM_AUTOMATION_OID,
    domainAdminGroup: env.LOOM_PROBE_DOMAIN_ADMIN_GROUP,
    tenantId: env.LOOM_TENANT_ID,
    mask: env.GITHUB_ACTIONS ? (v) => console.log(`::add-mask::${v}`) : undefined,
  });
  const result = await runProbe({
    baseUrl: base.origin, sessions, env, expectedSha: env.EXPECTED_SHA ?? '', sourceSha: sourceCommit(),
  });
  const table = summaryTable(result);
  console.log(table);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, table);
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.env).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.log(`::error::the probe did not complete: ${e.message}`);
      process.exitCode = 2;
    },
  );
}
