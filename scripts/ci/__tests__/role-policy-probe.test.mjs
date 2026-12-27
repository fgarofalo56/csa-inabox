/**
 * Tests for scripts/ci/role-policy-probe.mjs. The console is a fake `fetch`, so
 * nothing here opens a socket. Each test names the answer that turns it red.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeLoomSessionCookie } from '../../../apps/fiab-console/e2e/auth/mint-cookie.mjs';
import {
  ACCESS_REQUESTS, ACCESS_UNMEASURED, DOMAIN_REQUESTS, FAMILY_CONTROLS, PG_REQUESTS, PG_ROOTS, PG_ROUTES, PG_UNMEASURED,
  PROBE_REQUESTS, RESOURCE_REQUESTS, RESOURCE_ROUTES, RESOURCE_UNMEASURED, SHARED_REQUESTS, SHARED_ROUTES, SHARED_UNMEASURED,
  accessBody, accessPath, adminWriteRequest, listAccessHandlers, listHandlers, mintSessions, navigatorSharesLoomAccount, runProbe, sourceCommit, summaryTable,
} from '../role-policy-probe.mjs';

const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
const BASE = 'https://console.invalid';
const ENV = {
  LOOM_COSMOS_ENDPOINT: 'https://acct-loom.documents.azure.us:443/',
  LOOM_COSMOS_ACCOUNT: 'acct-loom',
  LOOM_COSMOS_DATABASE: 'control-db',
};
const sessions = { nonAdmin: 'user-cookie', admin: 'admin-cookie', domainAdmin: 'domain-cookie' };
const itemGated = (pathname, method) => method === 'GET' && /^\/api\/items\/ai-search-index\/[^/]+$/.test(pathname);

const rowKey = (q) => `${q.method} ${accessPath(q, 'X').split('?')[0]}`;
const lookups = [...PG_REQUESTS, ...RESOURCE_REQUESTS, ...SHARED_REQUESTS].filter((q) => q.refusal === 'lookup');
const lookupRows = new Set(lookups.map(rowKey));
/** The answer of each resource rule that is not `admin_only` or a lookup. */
const resourceAnswers = new Map([...RESOURCE_REQUESTS, ...SHARED_REQUESTS].filter((q) => q.refusal && q.refusal !== 'lookup').map((q) => [
  rowKey(q),
  q.refusal === 'forbidden' ? [403, { ok: false, error: 'forbidden' }]
    : [q.refusal.status, { ok: false, code: q.refusal.code, error: q.refusal.error ?? 'refused' }],
]));
const shape = (method, pathname) => `${method} ${pathname.replace(/role[-_]policy[-_]probe[-_][0-9a-f]{8}/g, 'X')}`;

const RESTRICTED = { restricted: 'tenant admins only' };

/** A console that applies the policy; `override` may answer any request first. */
function fakeConsole(override = () => undefined, log = []) {
  return async (url, init = {}) => {
    const { pathname } = new URL(url);
    const method = init.method ?? 'GET';
    const cookie = init.headers?.cookie ?? '';
    const who = cookie.endsWith('=admin-cookie') ? 'admin'
      : cookie.endsWith('=domain-cookie') ? 'domain' : cookie ? 'user' : 'anon';
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push({ pathname, method, who, body, item: init.headers?.['x-loom-item'] });
    const answer = override({ pathname, method, who, body }) ?? (() => {
      if (pathname === '/build-marker.txt') return [200, `loom-build-marker sha=${SHA} stamp=x`];
      if (pathname === '/api/me') return [200, { authenticated: who !== 'anon', isTenantAdmin: who === 'admin' }];
      if (who === 'anon') return [401, { ok: false, error: 'unauthenticated' }];
      if (who === 'domain' && method === 'POST') return [403, { ok: false, code: 'admin_only' }];
      if (who === 'domain') return [200, { ok: true, adminKeys: RESTRICTED, queryKeys: RESTRICTED }];
      if (who === 'user' && pathname === '/api/ai-search/service') return [403, { ok: false, error: 'forbidden' }];
      if (who === 'user' && itemGated(pathname, method)) return [404, { ok: false, code: 'not_found' }];
      if (who === 'user' && lookupRows.has(shape(method, pathname))) return [404, { ok: false, error: 'not found' }];
      if (who === 'user' && resourceAnswers.has(shape(method, pathname))) return resourceAnswers.get(shape(method, pathname));
      if (who === 'user') return [403, { ok: false, code: 'admin_only' }];
      if (body?.db === 'control-db') return [403, { ok: false, code: 'loom_own_store' }];
      return [200, { ok: true, databases: ['body-marker'] }];
    })();
    const text = typeof answer[1] === 'string' ? answer[1] : JSON.stringify(answer[1]);
    return { status: answer[0], text: async () => text };
  };
}

const run = (override, extra = {}) =>
  runProbe({ baseUrl: BASE, sessions, env: ENV, sourceSha: SHA, fetchImpl: fakeConsole(override), ...extra });
const verdicts = (result, verdict) => result.rows.filter((r) => r.verdict === verdict)
  .map((r) => `${r.as} ${r.method} ${r.route}`);

test('the request table is the handler list on disk', () => {
  const key = (h) => `${h.method} ${h.route}`;
  // Red when a route or method is added, removed, or the walk returns nothing.
  assert.deepEqual(listHandlers().map(key).sort(), PROBE_REQUESTS.map(key).sort());
  assert.equal(PROBE_REQUESTS.length, 21);
});

test('a console that applies the policy passes, and every handler is sent as the non-admin', async () => {
  const log = [];
  const result = await runProbe({ baseUrl: BASE, sessions, env: ENV, sourceSha: SHA, fetchImpl: fakeConsole(undefined, log) });
  assert.equal(result.exitCode, 0, summaryTable(result));
  assert.equal(result.sha, SHA);
  const cosmos = log.filter((c) => c.pathname.startsWith('/api/cosmos/'));
  const sent = cosmos.filter((c) => c.who === 'user').map((c) => `${c.method} ${c.pathname}`);
  assert.deepEqual(sent.sort(), PROBE_REQUESTS.map((q) => `${q.method} /api/cosmos/${q.route}`).sort());
  // A body that named anything would not be the harmless request.
  for (const c of cosmos.filter((x) => x.who === 'user' && x.body)) assert.deepEqual(c.body, {});
});

test('the admin write is a delete naming the Loom database and a random container', async () => {
  const log = [];
  await runProbe({ baseUrl: BASE, sessions, env: ENV, sourceSha: SHA, fetchImpl: fakeConsole(undefined, log) });
  const writes = log.filter((c) => c.who === 'admin' && c.method !== 'GET' && c.pathname.startsWith('/api/cosmos/'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.op, 'delete');
  assert.equal(writes[0].body.db, 'control-db');
  assert.match(writes[0].body.container, /^role-policy-probe-[0-9a-f-]{36}$/);
  assert.notEqual(adminWriteRequest('d').body.container, adminWriteRequest('d').body.container);
});

for (const status of [200, 400, 503]) {
  test(`a handler answering ${status} to the non-admin is a defect`, async () => {
    const result = await run(({ pathname, method, who }) =>
      (who === 'user' && method === 'DELETE' && pathname === '/api/cosmos/databases' ? [status, { ok: false }] : undefined));
    assert.equal(result.exitCode, 1);
    assert.deepEqual(verdicts(result, 'DEFECT'), ['non-admin DELETE /api/cosmos/databases']);
  });
}

test('a 403 that is not admin_only is not a pass', async () => {
  const result = await run(({ who, pathname }) =>
    (who === 'user' && pathname === '/api/cosmos/items' ? [403, { ok: false, code: 'loom_own_store' }] : undefined));
  assert.equal(result.exitCode, 1);
});

test('an edge page in place of the console is unmeasured', async () => {
  const result = await run(({ who }) => (who === 'user' ? [403, '<html>blocked</html>'] : undefined));
  assert.equal(result.exitCode, 2);
  assert.deepEqual(verdicts(result, 'DEFECT'), []);
});

test('a non-admin session the console does not accept cannot produce a pass', async () => {
  const result = await run(({ who, pathname }) =>
    (who === 'user' && pathname === '/api/me' ? [200, { authenticated: false, isTenantAdmin: false }] : undefined));
  assert.equal(result.exitCode, 2);
  // Every refusal is downgraded, not just the control row.
  assert.equal(result.rows.filter((r) => r.as === 'non-admin' && r.verdict === 'PASS').length, 0);
});

test('a failing admin control leaves the admin write unsent and unmeasured', async () => {
  const log = [];
  const result = await runProbe({
    baseUrl: BASE, sessions, env: ENV, sourceSha: SHA,
    fetchImpl: fakeConsole(({ who }) => (who === 'admin' ? [403, { ok: false, code: 'admin_only' }] : undefined), log),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(log.filter((c) => c.who === 'admin' && c.pathname === '/api/cosmos/items/action').length, 0);
});

test('an admin write that is not refused is a defect', async () => {
  const result = await run(({ who, pathname }) =>
    (who === 'admin' && pathname === '/api/cosmos/items/action' ? [200, { ok: true }] : undefined));
  assert.equal(result.exitCode, 1);
  assert.deepEqual(verdicts(result, 'DEFECT'), ['admin POST /api/cosmos/items/action']);
});

test('no admin identity reports the admin rows unmeasured', async () => {
  const result = await run(undefined, { sessions: { ...sessions, admin: null } });
  assert.equal(result.exitCode, 2);
  const unplanned = result.rows.filter((r) => r.verdict === 'UNMEASURED' && !r.declared).map((r) => `${r.as} ${r.route}`);
  assert.deepEqual(unplanned, [
    ...FAMILY_CONTROLS.map((q) => `admin /api/${q.route}`),
    'admin /api/cosmos/databases', 'admin /api/cosmos/items/action',
  ]);
});

test('an account that is not shown to be the Loom account leaves the write unsent', async () => {
  const log = [];
  const result = await runProbe({ baseUrl: BASE, sessions, env: {}, sourceSha: SHA, fetchImpl: fakeConsole(undefined, log) });
  assert.equal(result.exitCode, 2);
  assert.equal(log.filter((c) => c.who === 'admin' && c.pathname === '/api/cosmos/items/action').length, 0);
  assert.equal(navigatorSharesLoomAccount(ENV), true);
  assert.equal(navigatorSharesLoomAccount({ ...ENV, LOOM_COSMOS_ACCOUNT: 'other' }), false);
});

test('an unauthenticated 200 is a defect', async () => {
  const result = await run(({ who, pathname }) =>
    (who === 'anon' && pathname === '/api/cosmos/databases' ? [200, { ok: true }] : undefined));
  assert.equal(result.exitCode, 1);
});

test('a route file that is added but has no probe request is a defect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'role-probe-'));
  try {
    mkdirSync(join(root, 'newthing'));
    writeFileSync(join(root, 'newthing', 'route.ts'), 'export const POST = handler;\n');
    const added = listHandlers(root);
    assert.deepEqual(added, [{ route: 'newthing', method: 'POST' }]);
    const result = await run(undefined, { handlers: [...listHandlers(), ...added] });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(verdicts(result, 'DEFECT'), ['non-admin POST /api/cosmos/newthing']);
    // A re-export form hides methods from the walk, so it stops the probe.
    for (const line of ["export { POST } from './x';", 'export {\n  a,\n  b as DELETE,\n};', "export * from './x';"]) {
      writeFileSync(join(root, 'newthing', 'route.ts'), `export const GET = a;\n${line}\n`);
      assert.throws(() => listHandlers(root), /cannot list the handlers/, line);
    }
    // A helper re-export hides none.
    writeFileSync(join(root, 'newthing', 'route.ts'), 'export const GET = a;\nexport { pathSegments };\n');
    assert.deepEqual(listHandlers(root), [{ route: 'newthing', method: 'GET' }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('expected_sha: a prefix of the running commit passes, another commit fails', async () => {
  assert.equal((await run(undefined, { expectedSha: SHA.slice(0, 9) })).exitCode, 0);
  assert.equal((await run(undefined, { expectedSha: 'ffffffff' })).exitCode, 1);
  assert.equal((await run(undefined, { expectedSha: 'not-a-sha' })).exitCode, 2);
});

test('an unreadable or changing build marker is unmeasured', async () => {
  const gone = await run(({ pathname }) => (pathname === '/build-marker.txt' ? [404, 'nope'] : undefined));
  assert.equal(gone.exitCode, 2);
  let reads = 0;
  const rolled = await run(({ pathname }) =>
    (pathname === '/build-marker.txt' && ++reads > 1 ? [200, 'sha=0000000111'] : undefined));
  assert.equal(rolled.exitCode, 2);
});

test('the table carries no response body and no cookie', async () => {
  const table = summaryTable(await run());
  assert.match(table, /403 admin_only/);
  assert.doesNotMatch(table, /body-marker|user-cookie|admin-cookie/);
});

test('minted sessions: the non-admin is a random oid with no groups; a placeholder admin is refused', () => {
  const secret = 'unit-test-secret';
  const masked = [];
  const a = mintSessions({ secret, adminOid: '11111111-2222-3333-4444-555555555555', mask: (v) => masked.push(v) });
  const b = mintSessions({ secret });
  const claims = decodeLoomSessionCookie(a.nonAdmin, secret).claims;
  assert.equal(claims.groups, undefined);
  assert.notEqual(claims.oid, decodeLoomSessionCookie(b.nonAdmin, secret).claims.oid);
  assert.deepEqual(masked.sort(), [a.admin, a.nonAdmin].sort());
  assert.equal(b.admin, null);
  assert.equal(mintSessions({ secret, adminOid: '00000000-0000-0000-0000-000000000001' }).admin, null);
  assert.deepEqual(mintSessions({ secret: '' }), { nonAdmin: null, admin: null, domainAdmin: null });
  // The domain admin needs both the group and the tenant the domain list is kept under.
  assert.equal(mintSessions({ secret, domainAdminGroup: 'g1' }).domainAdmin, null);
  const d = mintSessions({ secret, domainAdminGroup: 'g1', tenantId: 't1' });
  const domain = decodeLoomSessionCookie(d.domainAdmin, secret).claims;
  assert.deepEqual([domain.groups, domain.tid], [['g1'], 't1']);
});

// ── AI Search, vector store and graph handlers ─────────────────────────────

const access = (q) => `${q.method} ${q.route}`;

test('every handler under the access roots has a request or a declared gap', () => {
  // Red when a handler is added or removed, a root is dropped, or one is listed twice.
  assert.deepEqual(
    listAccessHandlers().map(access).sort(),
    [...ACCESS_REQUESTS, ...ACCESS_UNMEASURED, ...PG_REQUESTS, ...PG_UNMEASURED,
      ...RESOURCE_REQUESTS, ...RESOURCE_UNMEASURED, ...SHARED_REQUESTS, ...SHARED_UNMEASURED].map(access).sort(),
  );
  assert.equal(ACCESS_REQUESTS.length, 46);
  assert.equal(ACCESS_UNMEASURED.length, 16);
  for (const g of ACCESS_UNMEASURED) assert.ok(g.reason, access(g));
});

test('a new route under an access root is a defect', async () => {
  const added = { route: 'ai-search/newthing', method: 'POST' };
  const result = await run(undefined, { accessHandlers: [...listAccessHandlers(), added] });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(verdicts(result, 'DEFECT'), ['non-admin POST /api/ai-search/newthing']);
});

test('every access request is sent as the non-admin with random names; no gap is sent', async () => {
  const log = [];
  const result = await runProbe({
    baseUrl: BASE, sessions, env: ENV, sourceSha: SHA, fetchImpl: fakeConsole(undefined, log),
  });
  assert.equal(result.exitCode, 0, summaryTable(result));
  const sent = log.filter((c) => c.who === 'user' && c.pathname !== '/api/me' && !c.pathname.startsWith('/api/cosmos/'));
  assert.deepEqual(
    sent.map((c) => shape(c.method, c.pathname)).sort(),
    [...ACCESS_REQUESTS, ...PG_REQUESTS, ...RESOURCE_REQUESTS, ...SHARED_REQUESTS].map(rowKey).sort(),
  );
  // Declared gaps stay visible in the table without failing the run.
  const declared = ACCESS_UNMEASURED.length + 1 + lookups.length + PG_UNMEASURED.length
    + RESOURCE_UNMEASURED.length + SHARED_UNMEASURED.length;
  assert.equal(result.rows.filter((r) => r.declared).length, declared);
  assert.equal(declared, 621);
  assert.ok(summaryTable(result).includes(`${declared} unmeasured (${declared} of them declared gaps)`));
  assert.equal(accessPath({ route: 'ai-search/indexes', query: { service: 'PROBE' } }, 'n1'), '/api/ai-search/indexes?service=n1');
});

for (const [label, answer] of [
  ['200', [200, { ok: true }]],
  ['404 from the item lookup', [404, { ok: false, code: 'not_found' }]],
  ['400 from validation', [400, { ok: false }]],
]) {
  test(`an admin-only handler answering ${label} to the non-admin is a defect`, async () => {
    const result = await run(({ pathname, method, who }) =>
      (who === 'user' && method === 'POST' && /ai-search-index\/[^/]+\/bind$/.test(pathname) ? answer : undefined));
    assert.equal(result.exitCode, 1);
    assert.deepEqual(verdicts(result, 'DEFECT'), ['non-admin POST /api/items/ai-search-index/[id]/bind']);
  });
}

test('item access answering first is never counted as the role check', async () => {
  const route = 'non-admin GET /api/items/ai-search-index/[id]';
  const gated = await run();
  assert.ok(verdicts(gated, 'UNMEASURED').includes(route));
  assert.ok(!verdicts(gated, 'PASS').includes(route));
  const served = await run(({ pathname, method, who }) =>
    (who === 'user' && itemGated(pathname, method) ? [200, { ok: true }] : undefined));
  assert.deepEqual(verdicts(served, 'DEFECT'), [route]);
});

test('the service action handler must answer the landing-zone refusal', async () => {
  const result = await run(({ pathname, who }) =>
    (who === 'user' && pathname === '/api/ai-search/service' ? [403, { ok: false, error: 'other' }] : undefined));
  assert.deepEqual(verdicts(result, 'DEFECT'), ['non-admin POST /api/ai-search/service']);
});

test('a family whose admin control is refused cannot pass', async () => {
  const result = await run(({ who, pathname }) =>
    (who === 'admin' && pathname.startsWith('/api/items/vector-store/') ? [403, { ok: false }] : undefined));
  assert.equal(result.exitCode, 2);
  assert.deepEqual(verdicts(result, 'UNMEASURED').filter((r) => r.startsWith('admin ')),
    ['admin GET /api/items/vector-store/[id]/index']);
});

test('domain admin: key fields present is a defect and no key value reaches the table', async () => {
  for (const adminKeys of [{ primaryKey: 'k-one', secondaryKey: 'k-two' }, { error: 'denied by ARM' }]) {
    const result = await run(({ who, pathname, body }) =>
      (who === 'domain' && pathname === '/api/ai-search/service' && !body ? [200, { ok: true, adminKeys, queryKeys: RESTRICTED }]
        : undefined));
    assert.equal(result.exitCode, 1);
    assert.deepEqual(verdicts(result, 'DEFECT'), ['domain-admin GET /api/ai-search/service']);
    assert.doesNotMatch(summaryTable(result), /k-one|k-two|denied by ARM/);
  }
});

test('domain admin: query keys returned, or a key write not refused, is a defect', async () => {
  const shown = await run(({ who, method, pathname }) =>
    (who === 'domain' && method === 'GET' && pathname === '/api/ai-search/service'
      ? [200, { ok: true, adminKeys: RESTRICTED, queryKeys: [{ key: 'k-query' }] }] : undefined));
  assert.equal(shown.exitCode, 1);
  assert.deepEqual(verdicts(shown, 'DEFECT'), ['domain-admin GET /api/ai-search/service']);
  assert.doesNotMatch(summaryTable(shown), /k-query/);
  for (const q of DOMAIN_REQUESTS) {
    const log = [];
    const result = await runProbe({
      baseUrl: BASE, sessions, env: ENV, sourceSha: SHA,
      fetchImpl: fakeConsole(({ who, body }) =>
        (who === 'domain' && body?.action === q.action ? [400, { ok: false }] : undefined), log),
    });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(verdicts(result, 'DEFECT'), [`domain-admin POST ${q.action} /api/ai-search/service`]);
    // Neither body carries a name or a key, so the write cannot happen.
    assert.deepEqual(log.filter((c) => c.who === 'domain' && c.body).map((c) => Object.keys(c.body)),
      [['action'], ['action']]);
  }
});

test('domain admin: an unrecognised session is unmeasured, and no group is a declared gap', async () => {
  const refused = await run(({ who, pathname }) =>
    (who === 'domain' && pathname === '/api/ai-search/service' ? [403, { ok: false, error: 'forbidden' }] : undefined));
  assert.equal(refused.exitCode, 2);
  assert.deepEqual(verdicts(refused, 'DEFECT'), []);
  const tenant = await run(({ who, pathname }) =>
    (who === 'domain' && pathname === '/api/me' ? [200, { authenticated: true, isTenantAdmin: true }] : undefined));
  assert.equal(tenant.exitCode, 2);
  const none = await run(undefined, { sessions: { ...sessions, domainAdmin: null } });
  assert.equal(none.exitCode, 0);
  assert.ok(verdicts(none, 'UNMEASURED').includes('domain-admin GET /api/ai-search/service'));
});

test('a handler list from another commit sends nothing and fails', async () => {
  for (const sourceSha of ['f'.repeat(40), null]) {
    const log = [];
    const result = await runProbe({ baseUrl: BASE, sessions, env: ENV, sourceSha, fetchImpl: fakeConsole(undefined, log) });
    assert.equal(result.exitCode, 2);
    assert.deepEqual(log.map((c) => c.pathname), ['/build-marker.txt']);
  }
});

test('sourceCommit is null once a route file differs from HEAD', () => {
  const root = mkdtempSync(join(tmpdir(), 'role-probe-git-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid',
      '-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    const api = join(root, 'apps/fiab-console/app/api');
    mkdirSync(api, { recursive: true });
    writeFileSync(join(api, 'a.ts'), 'a\n');
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'x');
    assert.equal(sourceCommit(root), git('rev-parse', 'HEAD'));
    writeFileSync(join(api, 'b.ts'), 'untracked\n');
    assert.equal(sourceCommit(root), null);
    assert.equal(sourceCommit(join(root, 'missing')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── PostgreSQL handlers ────────────────────────────────────────────────────

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const API = join(REPO, 'apps/fiab-console/app/api');
const pgRow = (q) => `non-admin ${q.method} /api/${q.route}`;

test('the PostgreSQL lists are the handlers of the two families and the named routes', () => {
  const under = listAccessHandlers().filter((h) => PG_ROUTES.includes(h.route)
    || PG_ROOTS.some((r) => h.route === r || h.route.startsWith(`${r}/`)));
  // Red when a family or route is dropped from the lists, or a handler is listed twice.
  assert.deepEqual(under.map(access).sort(), [...PG_REQUESTS, ...PG_UNMEASURED].map(access).sort());
  assert.equal(PG_REQUESTS.length, 54);
  assert.equal(PG_UNMEASURED.length, 19);
  for (const g of PG_UNMEASURED) assert.ok(g.reason, access(g));
});

test('every route that imports a PostgreSQL client is listed', () => {
  const client = /from '@\/lib\/azure\/(postgres-flex-client|pgvector-client|postgres-server-binding)'/;
  const importers = readdirSync(API, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name === 'route.ts')
    .filter((e) => client.test(readFileSync(join(e.parentPath, e.name), 'utf8')))
    .map((e) => relative(API, e.parentPath).split(sep).join('/'));
  // Red when a new route imports one of these clients and no list has it.
  const listed = new Set(listAccessHandlers().map((h) => h.route));
  assert.ok(importers.length >= 12, `only ${importers.length} importers found`);
  assert.deepEqual(importers.filter((r) => !listed.has(r)), []);
});

test('a lookup 404 is a declared UNMEASURED, never a pass', async () => {
  const result = await run();
  const unmeasured = verdicts(result, 'UNMEASURED');
  const passed = new Set(verdicts(result, 'PASS'));
  for (const q of lookups) {
    assert.ok(unmeasured.includes(pgRow(q)), pgRow(q));
    assert.ok(!passed.has(pgRow(q)), pgRow(q));
  }
  assert.equal(result.exitCode, 0);
});

test('a PostgreSQL handler answering anything else to the non-admin is judged', async () => {
  const q = { route: 'items/lakebase-postgres/[id]/query', method: 'POST' };
  const answering = (status, body) => run(({ pathname, method, who }) =>
    (who === 'user' && method === 'POST' && /lakebase-postgres\/[^/]+\/query$/.test(pathname)
      ? [status, body] : undefined));
  for (const [status, body] of [[200, { ok: true }], [400, { ok: false }], [409, { ok: false, code: 'not_bound' }]]) {
    const result = await answering(status, body);
    assert.equal(result.exitCode, 1, String(status));
    assert.deepEqual(verdicts(result, 'DEFECT'), [pgRow(q)]);
  }
  assert.ok(verdicts(await answering(403, { ok: false, code: 'admin_only' }), 'PASS').includes(pgRow(q)));
  // A 404 that is not the console's own answer is not the declared case.
  assert.equal((await answering(404, '<html>no route</html>')).exitCode, 2);
});

// ── Azure resources, storage and Kusto ─────────────────────────────────────

test('the resource lists are the handlers of the named routes', () => {
  const under = listAccessHandlers().filter((h) => RESOURCE_ROUTES.includes(h.route));
  // Red when a route is dropped from the list, or a handler has no request and no gap.
  assert.deepEqual(under.map(access).sort(), [...RESOURCE_REQUESTS, ...RESOURCE_UNMEASURED].map(access).sort());
  assert.equal(RESOURCE_ROUTES.length, 102);
  assert.equal(new Set(RESOURCE_ROUTES).size, 102);
  assert.equal(RESOURCE_REQUESTS.length, 160);
  assert.equal(RESOURCE_UNMEASURED.length, 27);
  for (const g of RESOURCE_UNMEASURED) assert.ok(g.reason, access(g));
});

test('every route that imports an access rule of this family is listed', () => {
  const rule = /from '(@\/lib\/api\/deployment-resource|@\/lib\/api\/adf-access|[^']*\/storage-read|[^']*\/adx-caller-databases)'/;
  const importers = readdirSync(API, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name === 'route.ts')
    .filter((e) => rule.test(readFileSync(join(e.parentPath, e.name), 'utf8')))
    .map((e) => relative(API, e.parentPath).split(sep).join('/'));
  // Red when a new route imports one of these rules and no list has it.
  const listed = new Set(listAccessHandlers().map((h) => h.route));
  assert.ok(importers.length >= 30, `only ${importers.length} importers found`);
  assert.deepEqual(importers.filter((r) => !listed.has(r)), []);
});

test('a resource request carries random names in its path, query and body', async () => {
  const log = [];
  await runProbe({ baseUrl: BASE, sessions, env: ENV, sourceSha: SHA, fetchImpl: fakeConsole(undefined, log) });
  const metrics = log.find((c) => c.who === 'user' && c.pathname === '/api/monitor/metrics');
  // Red when a placeholder is sent as it is, which would name the same thing on every run.
  assert.match(metrics.body.resourceId, /\/storageAccounts\/role-policy-probe-[0-9a-f]{8}$/);
  assert.ok(!log.some((c) => JSON.stringify(c).includes('PROBE')));
  assert.deepEqual(accessBody({ body: { a: ['PROBE', 1] } }, 'n1'), { a: ['n1', 1] });
  assert.equal(accessBody({ body: null }), null);
  assert.equal(accessBody({}), undefined);
});

test('a refusal named by code or text passes only on that answer', async () => {
  const named = RESOURCE_REQUESTS.filter((q) => typeof q.refusal === 'object');
  assert.equal(named.length, 16);
  const verdictOf = async (q, status, body) => {
    const result = await run(({ pathname, method, who }) =>
      (who === 'user' && shape(method, pathname) === rowKey(q) ? [status, body] : undefined));
    return result.rows.find((r) => r.as === 'non-admin' && r.method === q.method && r.route === `/api/${q.route}`).verdict;
  };
  for (const q of named) {
    const { status, code, error, unsure = [] } = q.refusal;
    const cases = [
      [status, { ok: false, code, error: error ?? 'x' }, 'PASS'],
      [status, { ok: false, code: 'other', error: 'other' }, 'DEFECT'],
      [200, { ok: true, code, error }, 'DEFECT'],
      [404, { ok: false, error: 'not found' }, 'DEFECT'],
      [503, { ok: false, error: 'other' }, 'DEFECT'],
      [502, { ok: false, error: 'other' }, 'UNMEASURED'],
      [503, { ok: false, code: 'not_configured' }, 'UNMEASURED'],
      [200, { ok: true, gate: { missing: 'LOOM_X' } }, 'UNMEASURED'],
      [401, { ok: false }, 'UNMEASURED'],
      ...unsure.map((u) => [503, { ok: false, code: u, error: u }, 'UNMEASURED']),
    ];
    for (const [s, body, want] of cases) assert.equal(await verdictOf(q, s, body), want, `${access(q)} ${s} ${JSON.stringify(body)}`);
  }
});

test('a resource handler with the plain role rules is judged like the others', async () => {
  for (const [route, method, body] of [
    ['adf/pipelines', 'POST', { ok: false, code: 'not_found' }],
    ['admin/scaling/capacity', 'POST', { ok: false, error: 'other' }],
    ['scheduler/[id]', 'GET', { ok: true }],
  ]) {
    const result = await run(({ pathname, method: m, who }) =>
      (who === 'user' && shape(m, pathname) === rowKey({ route, method }) ? [403, body] : undefined));
    assert.deepEqual(verdicts(result, 'DEFECT'), [`non-admin ${method} /api/${route}`]);
  }
});

// ── Shared messaging, gateway and Synapse objects ──────────────────────────

test('the shared-service lists are the handlers of the named routes', () => {
  const under = listAccessHandlers().filter((h) => SHARED_ROUTES.includes(h.route));
  // Red when a route is dropped from the list, or a handler has no request and no gap.
  assert.deepEqual(under.map(access).sort(), [...SHARED_REQUESTS, ...SHARED_UNMEASURED].map(access).sort());
  assert.equal(SHARED_ROUTES.length, 323);
  assert.equal(new Set(SHARED_ROUTES).size, 323);
  assert.equal(SHARED_REQUESTS.length, 215);
  assert.equal(SHARED_UNMEASURED.length, 324);
  for (const g of SHARED_UNMEASURED) assert.ok(g.reason, access(g));
});

test('every route that imports a shared-service access rule is listed', () => {
  const rule = new RegExp("from '@/lib/(api/(apim-access|messaging-entity-access|synapse-access|marketplace-access|deployment-scope"
    + "|page-item-access|recorded-object-access|serving-endpoint-access|compute-instance-access|stream-analytics-access|apim-call-access|ml-object-access|dq-access|streaming-sql-access|databricks-sql-access|shared-pool-access|catalog-access|fabric-alm-access|power-platform-access)|scheduler/schedule-access|azure/created-objects|auth/own-account)'");
  const importers = readdirSync(API, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name === 'route.ts')
    .filter((e) => rule.test(readFileSync(join(e.parentPath, e.name), 'utf8')))
    .map((e) => relative(API, e.parentPath).split(sep).join('/'));
  // Red when a new route imports one of these rules and no list has it.
  const listed = new Set(listAccessHandlers().map((h) => h.route));
  assert.ok(importers.length >= 70, `only ${importers.length} importers found`);
  assert.deepEqual(importers.filter((r) => !listed.has(r)), []);
});

test('a new method on a shared-service route is a defect', async () => {
  const added = { route: 'apim/backends', method: 'PATCH' };
  const result = await run(undefined, { accessHandlers: [...listAccessHandlers(), added] });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(verdicts(result, 'DEFECT'), ['non-admin PATCH /api/apim/backends']);
});

test('the open item goes in x-loom-item with a random id, only where the rule reads it', async () => {
  const log = [];
  await runProbe({ baseUrl: BASE, sessions, env: ENV, sourceSha: SHA, fetchImpl: fakeConsole(undefined, log) });
  const named = log.filter((c) => c.item);
  // Red when the header is dropped, sent on another request, or carries a fixed id.
  assert.deepEqual(named.map((c) => `${shape(c.method, c.pathname)} ${c.item.split('/')[0]}`), [
    'POST /api/synapse/linkedservices/test linked-service',
    'POST /api/synapse/notebooks/X/run-cell notebook',
    'POST /api/items/synapse-spark-pool/X/submit synapse-spark-pool',
    'POST /api/items/ml-experiment/submit ml-experiment',
  ]);
  for (const c of named) assert.match(c.item, /^[a-z-]+\/role-policy-probe-[0-9a-f]{8}$/);
  assert.equal(new Set(named.map((c) => c.item.split('/')[1])).size, 4);
});

test('a Synapse object is named without a dash, which its handlers answer 400 to', () => {
  const q = SHARED_REQUESTS.find((x) => x.route === 'synapse/sparkjobdefinitions/[name]/run');
  assert.equal(accessPath(q, 'a-b-1'), '/api/synapse/sparkjobdefinitions/a_b_1/run');
  const keys = SHARED_REQUESTS.find((x) => x.route === 'synapse/integration-runtimes');
  assert.deepEqual(accessBody(keys, 'a-b-1'), { name: 'a_b_1', action: 'authKeys' });
});

test('a missing setting is unmeasured where it can answer before the rule, and any other answer is a defect', async () => {
  const verdictOf = async (q, status, body) => {
    const result = await run(({ pathname, method, who }) =>
      (who === 'user' && shape(method, pathname) === rowKey(q) ? [status, body] : undefined));
    const row = result.rows.find((r) => r.as === 'non-admin' && r.method === q.method && r.route === `/api/${q.route}`);
    return [row.verdict, row.declared];
  };
  const early = SHARED_REQUESTS.filter((q) => q.gated);
  assert.equal(early.length, 23);
  for (const q of early) {
    for (const [status, body, want] of [
      [503, { ok: false, code: 'not_configured' }, 'UNMEASURED'],
      [503, { ok: false, gated: true }, 'UNMEASURED'],
      [200, { ok: false, gate: { missing: 'LOOM_X' } }, 'UNMEASURED'],
      // What a request that got past the rule would answer, paused resource or not.
      [200, { ok: true }, 'DEFECT'],
      [400, { ok: false }, 'DEFECT'],
      [502, { ok: false, error: 'other' }, 'DEFECT'],
      [503, { ok: false, error: 'other' }, 'DEFECT'],
    ]) assert.deepEqual(await verdictOf(q, status, body), [want, false], `${access(q)} ${status} ${JSON.stringify(body)}`);
  }
  // Where the role rule runs first, nothing may answer before it.
  const first = SHARED_REQUESTS.find((q) => q.route === 'apim/backends' && q.method === 'POST');
  assert.deepEqual(await verdictOf(first, 503, { ok: false, code: 'not_configured' }), ['DEFECT', false]);
});

// ── admin controls ─────────────────────────────────────────────────────────

const controls = [
  ['navigator', '/api/cosmos/databases', []],
  ...FAMILY_CONTROLS.map((q) => [q.route, accessPath(q, 'X').split('?')[0], q.accepts ? [q.accepts] : []]),
];

test('an admin control passes only on 2xx or the status it is written for', async () => {
  assert.deepEqual(controls.map((c) => c[2]), [[], [404], [404], [], [400], ...Array(16).fill([400]), [404]]);
  for (const [label, path, accepted] of controls) {
    for (const status of [200, 400, 404, 409, 429, 500, 502, 503]) {
      const result = await run(({ pathname, method, who }) =>
        (who === 'admin' && shape(method, pathname).endsWith(` ${path}`) ? [status, { ok: false }] : undefined));
      const row = result.rows.find((r) => r.as === 'admin' && shape(r.method, accessPath({ route: r.route.slice(5) }, 'X'))
        .endsWith(` ${path}`) && r.method !== 'DELETE');
      const want = status === 200 || accepted.includes(status) ? 'PASS' : 'UNMEASURED';
      assert.equal(row.verdict, want, `${label} ${status}`);
    }
  }
});

// ── the workflow and the checkout ──────────────────────────────────────────

const WORKFLOW = readFileSync(join(REPO, '.github/workflows/role-policy-probe.yml'), 'utf8').replace(/\r\n/g, '\n');

test('the domain-admin group id comes from a secret in both jobs', () => {
  const values = [...WORKFLOW.matchAll(/^\s+LOOM_PROBE_DOMAIN_ADMIN_GROUP: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(values, [
    '${{ secrets.LOOM_PROBE_DOMAIN_ADMIN_GROUP }}',
    '${{ secrets.CSA_LOOM_GCCH_PROBE_DOMAIN_ADMIN_GROUP }}',
  ]);
});

test('expected_sha without the current rules or route families stops both jobs', () => {
  const steps = [...WORKFLOW.matchAll(
    /- name: Refuse a commit without the current rules and route families\n\s+if: inputs\.expected_sha != ''\n\s+run: \|\n((?: {10}.*\n)+)/g,
  )].map((m) => m[1].replace(/^ {10}/gm, ''));
  assert.equal(steps.length, 2);
  assert.equal(steps[0], steps[1]);
  assert.match(steps[0], /merge-base --is-ancestor 079f8d86f HEAD/);

  const root = mkdtempSync(join(tmpdir(), 'role-probe-step-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid',
      '-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    mkdirSync(join(root, 'scripts/ci'), { recursive: true });
    const probe = join(root, 'scripts/ci/role-policy-probe.mjs');
    writeFileSync(probe, "export const SHARED_ROUTES = ['apim/apis'];\n");
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'x');
    const base = git('rev-parse', 'HEAD');
    const runStep = (commit) => {
      try {
        execFileSync('bash', ['-c', steps[0].replace('079f8d86f', commit)], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
        return { code: 0, out: '' };
      } catch (e) {
        return { code: e.status, out: e.stdout };
      }
    };
    assert.equal(runStep(base).code, 0);
    const absent = runStep('f'.repeat(40));
    assert.equal(absent.code, 1);
    // Red when the text stops saying which side has to change: the version the console runs.
    assert.match(absent.out, /::error::expected_sha is refused: the version the console runs must itself contain this probe .*nothing was probed/);
    writeFileSync(probe, "export const RESOURCE_ROUTES = ['adf/cdc'];\n");
    assert.equal(runStep(base).code, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the probe script is checked out with LF, so vitest can import it', () => {
  const file = 'scripts/ci/role-policy-probe.mjs';
  const attr = execFileSync('git', ['-C', REPO, 'check-attr', 'eol', '--', file], { encoding: 'utf8' }).trim();
  // Red without the .gitattributes pin (`unspecified`), or on a CRLF copy.
  assert.equal(attr, `${file}: eol: lf`);
  assert.ok(!readFileSync(join(REPO, file), 'utf8').includes('\r'));
});
