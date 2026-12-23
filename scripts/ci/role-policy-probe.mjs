#!/usr/bin/env node
/**
 * Role-policy probe: ask a RUNNING console whether every Cosmos navigator
 * handler applies the tenant-admin role policy.
 *
 * What it checks
 *   - no session            -> one navigator GET answers 401
 *   - signed in, non-admin  -> every handler under app/api/cosmos answers
 *                              403 `admin_only` (handler list read from disk)
 *   - controls              -> the non-admin session is accepted by /api/me and
 *                              the admin session gets past one navigator GET, so
 *                              a broken session cannot pass as a refusal
 *   - admin                 -> a write naming the Loom database answers 403
 *                              `loom_own_store`
 *
 * Every request is chosen so it changes nothing even if the check it probes
 * were absent; `PROBE_REQUESTS[].why` says why, and
 * app/api/cosmos/__tests__/role-policy-probe-requests.test.ts runs each one
 * past the role check and records which client functions it reaches.
 *
 * Exit: 0 pass, 1 defect, 2 unmeasured. Cookies and response bodies are never
 * printed; the table carries the status and the error code only.
 *
 * Env: LOOM_URL, SESSION_SECRET, LOOM_AUTOMATION_OID (admin; optional),
 *      EXPECTED_SHA (optional), LOOM_COSMOS_DATABASE, LOOM_COSMOS_ENDPOINT,
 *      LOOM_COSMOS_ACCOUNT, LOOM_COSMOS_ACCOUNT_ENDPOINT (the console's own).
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COOKIE_NAME, mintLoomSessionCookie } from '../../apps/fiab-console/e2e/auth/mint-cookie.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const COSMOS_API_ROOT = join(REPO_ROOT, 'apps/fiab-console/app/api/cosmos');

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
 * @param {{nonAdmin: string|null, admin: string|null}} a.sessions cookie values
 * @returns {Promise<{rows: object[], sha: string|null, exitCode: 0|1|2}>}
 */
export async function runProbe({ baseUrl, sessions, env = {}, expectedSha = '', handlers = listHandlers(), fetchImpl = fetch }) {
  const rows = [];
  const add = (route, method, as, expected, got, verdict) => rows.push({ route, method, as, expected, got, verdict });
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

  const exitCode = rows.some((r) => r.verdict === 'DEFECT') ? 1 : rows.some((r) => r.verdict !== 'PASS') ? 2 : 0;
  return { rows, sha, exitCode };
}

export function summaryTable({ rows, sha, exitCode }) {
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  return [
    `## Role-policy probe: ${['PASS', 'DEFECT', 'UNMEASURED'][exitCode]}`,
    '',
    `Running commit: ${sha ?? 'unreadable'}. ${count('PASS')} pass, ${count('DEFECT')} defect, ${count('UNMEASURED')} unmeasured.`,
    '',
    '| route | method | session | expected | got | result |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.route} | ${r.method} | ${r.as} | ${r.expected} | ${r.got} | ${r.verdict} |`),
    '',
  ].join('\n');
}

/** Short-lived cookies: a random non-admin with no groups, and the automation admin. */
export function mintSessions({ secret, adminOid, mask = () => {} }) {
  const mint = (oid, name) => {
    const cookie = mintLoomSessionCookie(
      { oid, name, upn: `${name}@automation.invalid`, email: `${name}@automation.invalid` },
      900,
      secret,
    );
    mask(cookie);
    return cookie;
  };
  if (!secret) return { nonAdmin: null, admin: null };
  let admin = null;
  if (adminOid?.trim()) {
    try {
      admin = mint(adminOid, 'role-policy-probe-admin');
    } catch {
      console.log('::warning::the admin object id was refused by the session minter; admin rows are unmeasured.');
    }
  }
  return { nonAdmin: mint(randomUUID(), 'role-policy-probe-user'), admin };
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
    mask: env.GITHUB_ACTIONS ? (v) => console.log(`::add-mask::${v}`) : undefined,
  });
  const result = await runProbe({ baseUrl: base.origin, sessions, env, expectedSha: env.EXPECTED_SHA ?? '' });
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
