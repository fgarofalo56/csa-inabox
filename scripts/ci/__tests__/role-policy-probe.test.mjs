/**
 * Tests for scripts/ci/role-policy-probe.mjs. The console is a fake `fetch`, so
 * nothing here opens a socket. Each test names the answer that turns it red.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeLoomSessionCookie } from '../../../apps/fiab-console/e2e/auth/mint-cookie.mjs';
import {
  PROBE_REQUESTS, adminWriteRequest, listHandlers, mintSessions, navigatorSharesLoomAccount, runProbe, summaryTable,
} from '../role-policy-probe.mjs';

const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
const BASE = 'https://console.invalid';
const ENV = {
  LOOM_COSMOS_ENDPOINT: 'https://acct-loom.documents.azure.us:443/',
  LOOM_COSMOS_ACCOUNT: 'acct-loom',
  LOOM_COSMOS_DATABASE: 'control-db',
};
const sessions = { nonAdmin: 'user-cookie', admin: 'admin-cookie' };

/** A console that applies the policy; `override` may answer any request first. */
function fakeConsole(override = () => undefined, log = []) {
  return async (url, init = {}) => {
    const { pathname } = new URL(url);
    const method = init.method ?? 'GET';
    const cookie = init.headers?.cookie ?? '';
    const who = cookie.endsWith('=admin-cookie') ? 'admin' : cookie ? 'user' : 'anon';
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push({ pathname, method, who, body });
    const answer = override({ pathname, method, who, body }) ?? (() => {
      if (pathname === '/build-marker.txt') return [200, `loom-build-marker sha=${SHA} stamp=x`];
      if (pathname === '/api/me') return [200, { authenticated: who !== 'anon', isTenantAdmin: who === 'admin' }];
      if (who === 'anon') return [401, { ok: false, error: 'unauthenticated' }];
      if (who === 'user') return [403, { ok: false, code: 'admin_only' }];
      if (body?.db === 'control-db') return [403, { ok: false, code: 'loom_own_store' }];
      return [200, { ok: true, databases: ['body-marker'] }];
    })();
    const text = typeof answer[1] === 'string' ? answer[1] : JSON.stringify(answer[1]);
    return { status: answer[0], text: async () => text };
  };
}

const run = (override, extra = {}) =>
  runProbe({ baseUrl: BASE, sessions, env: ENV, fetchImpl: fakeConsole(override), ...extra });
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
  const result = await runProbe({ baseUrl: BASE, sessions, env: ENV, fetchImpl: fakeConsole(undefined, log) });
  assert.equal(result.exitCode, 0, summaryTable(result));
  assert.equal(result.sha, SHA);
  const sent = log.filter((c) => c.who === 'user' && c.pathname !== '/api/me').map((c) => `${c.method} ${c.pathname}`);
  assert.deepEqual(sent.sort(), PROBE_REQUESTS.map((q) => `${q.method} /api/cosmos/${q.route}`).sort());
  // A body that named anything would not be the harmless request.
  for (const c of log.filter((x) => x.who === 'user' && x.body)) assert.deepEqual(c.body, {});
});

test('the admin write is a delete naming the Loom database and a random container', async () => {
  const log = [];
  await runProbe({ baseUrl: BASE, sessions, env: ENV, fetchImpl: fakeConsole(undefined, log) });
  const writes = log.filter((c) => c.who === 'admin' && c.method !== 'GET');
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
    baseUrl: BASE, sessions, env: ENV,
    fetchImpl: fakeConsole(({ who }) => (who === 'admin' ? [403, { ok: false, code: 'admin_only' }] : undefined), log),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(log.filter((c) => c.who === 'admin' && c.method === 'POST').length, 0);
});

test('an admin write that is not refused is a defect', async () => {
  const result = await run(({ who, method }) => (who === 'admin' && method === 'POST' ? [200, { ok: true }] : undefined));
  assert.equal(result.exitCode, 1);
  assert.deepEqual(verdicts(result, 'DEFECT'), ['admin POST /api/cosmos/items/action']);
});

test('no admin identity reports the admin rows unmeasured', async () => {
  const result = await run(undefined, { sessions: { nonAdmin: 'user-cookie', admin: null } });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(verdicts(result, 'UNMEASURED'), [
    'admin GET /api/cosmos/databases', 'admin POST /api/cosmos/items/action',
  ]);
});

test('an account that is not shown to be the Loom account leaves the write unsent', async () => {
  const log = [];
  const result = await runProbe({ baseUrl: BASE, sessions, env: {}, fetchImpl: fakeConsole(undefined, log) });
  assert.equal(result.exitCode, 2);
  assert.equal(log.filter((c) => c.who === 'admin' && c.method === 'POST').length, 0);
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
    writeFileSync(join(root, 'newthing', 'route.ts'), "export const GET = a;\nexport { POST } from './x';\n");
    assert.throws(() => listHandlers(root), /cannot list the handlers/);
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
  assert.deepEqual(mintSessions({ secret: '' }), { nonAdmin: null, admin: null });
});
