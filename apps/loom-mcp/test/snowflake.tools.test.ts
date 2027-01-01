/**
 * M6 `loom-snowflake` tool tests.
 *
 * A REAL `LoomClient` wired to a fake console at the `fetch` seam, so each call
 * runs tool → guard → SDK transport → fake → core scrub → MCP result, and the
 * assertions read what was actually sent. Each test names the value that would
 * turn it red.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoomClient } from '@csa-loom/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildToolHandler } from '../src/core/tool.js';
import { snowflakeTools } from '../src/servers/loom-snowflake/tools.js';
import { createSnowflakeServer, SNOWFLAKE_AUTHZ } from '../src/servers/loom-snowflake/server.js';
import type { AuthContext, AuditEvent, TokenScope } from '../src/core/types.js';

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

interface Reply {
  status?: number;
  body: unknown;
}

type Route = (call: Call) => Reply;

const json = (body: unknown, status = 200): Reply => ({ status, body });

function fakeConsole(route: Route): { calls: Call[]; fetch: typeof fetch } {
  const calls: Call[] = [];
  const impl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    };
    calls.push(call);
    const { status = 200, body } = route(call);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, fetch: impl };
}

function auth(fetchImpl: typeof fetch, mode: 'cookie' | 'pat' = 'cookie', scope: TokenScope = 'read-write'): AuthContext {
  const credential = mode === 'pat' ? { token: 'loom_pat_TESTID_secret' } : { cookie: 'session-value' };
  return {
    mode,
    principal: mode === 'pat' ? 'pat_TESTID' : 'session',
    scope,
    apiUrl: 'https://loom.test',
    client: new LoomClient({ baseUrl: 'https://loom.test', fetch: fetchImpl, ...credential }),
  };
}

async function call(name: string, args: Record<string, unknown>, who: AuthContext) {
  const spec = snowflakeTools().find((s) => s.name === name);
  assert.ok(spec, `tool ${name} exists`);
  const events: AuditEvent[] = [];
  const res = await buildToolHandler(spec, {
    server: 'loom-snowflake',
    auth: who,
    authz: SNOWFLAKE_AUTHZ,
    audit: (e) => events.push(e),
  })(args);
  const sc = (res.structuredContent ?? {}) as { data?: any; error?: string; code?: string; hint?: string };
  return { isError: res.isError === true, data: sc.data, error: sc.error ?? '', code: sc.code, hint: sc.hint, events };
}

const table = (names: string[], rows: unknown[][], extra: Record<string, unknown> = {}) => ({
  columns: names.map((name) => ({ name, type: 'text' })),
  rows,
  ...extra,
});

const reader = (data: unknown, extra: Record<string, unknown> = {}) => json({ ok: true, data, truncated: false, ...extra });

const CONN = 'conn-1';

// ── the tool list ────────────────────────────────────────────────────────────

test('the tool list is exactly these twelve, with no credential tool', () => {
  const tools = snowflakeTools();
  // Red if a tool is added, dropped or renamed.
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'loom.snowflake.databases.list',
    'loom.snowflake.definition.get',
    'loom.snowflake.governance.get',
    'loom.snowflake.grants.list',
    'loom.snowflake.lineage.get',
    'loom.snowflake.mirror.apply',
    'loom.snowflake.mirror.plan',
    'loom.snowflake.query',
    'loom.snowflake.schemas.list',
    'loom.snowflake.table.describe',
    'loom.snowflake.tables.list',
    'loom.snowflake.warehouses.list',
  ]);
  assert.deepEqual(tools.filter((t) => /credential/i.test(t.name)), []);
  // Red if a second tool can write, or apply needs only read scope.
  assert.deepEqual(
    tools.filter((t) => !t.readOnly).map((t) => [t.name, t.minScope]),
    [['loom.snowflake.mirror.apply', 'read-write']],
  );
});

// ── query ────────────────────────────────────────────────────────────────────

test('SELECT returns the rows, through the console route, with the caller’s session', async () => {
  const seen: Array<string | undefined> = [];
  const fake = fakeConsole(() => reader(table(['ID', 'NAME'], [['1', 'Contoso']])));
  const spy: typeof fetch = (input, init) => {
    seen.push((init?.headers as Record<string, string>).Cookie);
    return fake.fetch(input, init);
  };
  const res = await call('loom.snowflake.query', { connectionId: CONN, sql: 'SELECT id, name FROM t' }, auth(spy));
  assert.equal(res.isError, false);
  // Red if rows are dropped or another route, op or credential is used.
  assert.deepEqual(res.data.rows, [['1', 'Contoso']]);
  assert.deepEqual(fake.calls, [
    {
      method: 'POST',
      path: '/api/migrate/snowflake',
      body: { connectionId: CONN, op: 'query', sql: 'SELECT id, name FROM t', maxRows: 500 },
    },
  ]);
  assert.deepEqual(seen, ['loom_session=session-value']);
  assert.equal(res.events[0]?.count, 1);
});

const REFUSED = [
  'CREATE TABLE t (id int)',
  'create or replace table t as select 1',
  '   ',
  'INSERT INTO t VALUES (1)',
  'SELECT 1; DROP TABLE t',
  'SELECT 1 ->> SELECT 2',
  'SELECT SYSTEM$CANCEL_ALL_QUERIES(1)',
  'SELECT "SYSTEM$WAIT"(5)',
  "SELECT IDENTIFIER('SYSTEM\\x24WAIT')(5)",
  "SELECT Identifier /* c */ ('f')(1)",
  'SELECT IDENTIFIER\r\n-- c\r\n($v)(1)',
  'SELECT IDENTIFIER\u0085($v)',
  'SELECT seq.NEXTVAL',
  'SELECT seq."NEXTVAL"',
  'WITH p AS PROCEDURE () RETURNS INT LANGUAGE SQL AS $$ BEGIN END $$ CALL p()',
  'WITH a AS (SELECT 1) DELETE FROM x',
  '-- SELECT\r\nDROP TABLE t',
  '-- x\rDROP TABLE t',
  'SELECT 1 -- x\r, 2',
  'SELECT 1 /* /* */ ; DROP TABLE t */',
  "SELECT 'a\\' ; DROP TABLE t",
  'SELECT a$$ ; DROP TABLE t $$',
  'SELECT * FROM @stage/a//b; DROP TABLE t',
  "SELECT 'unclosed",
  'SELECT 1 /* unclosed',
  '\ufeffSELECT 1',
  // Red if the guard goes back to JS's ASCII-only `\b` and case folding.
  'WITH İSELECT ',
  'SELECTıCREATE',
  'SELECT \u{1d400}$$x$$',
];

test('writes and disguised writes are refused, and NOTHING is sent', async () => {
  for (const sql of REFUSED) {
    const fake = fakeConsole(() => reader(table(['X'], [])));
    const res = await call('loom.snowflake.query', { connectionId: CONN, sql }, auth(fake.fetch));
    assert.equal(res.code, 'query_not_read_only', JSON.stringify(sql));
    // Red if the guard is bypassed or runs after dispatch.
    assert.equal(fake.calls.length, 0, JSON.stringify(sql));
  }
});

const ALLOWED = [
  'SELECT identifier FROM t',
  'SELECT t.identifier, (t.identifier) FROM t',
  'SELECT "identifier", my_identifier FROM t',
  "SELECT 'IDENTIFIER(x); DROP TABLE t'",
  'SELECT 1 -- IDENTIFIER(\'f\') ; DROP TABLE t',
  'SELECT 1 -- note\r\n, 2\r\n',
  "SELECT 'a\rb'",
  'SELECT $$ ; DROP TABLE t $$',
  'WITH a AS (SELECT 1) SELECT * FROM a;',
  'SHOW TABLES',
  'describe table t',
  '/* CREATE */ SELECT created_at, system_id FROM t',
];

test('the allowed neighbours of those refusals are sent', async () => {
  for (const sql of ALLOWED) {
    const fake = fakeConsole(() => reader(table(['X'], [['1']])));
    const res = await call('loom.snowflake.query', { connectionId: CONN, sql }, auth(fake.fetch));
    // Red if the guard refuses any of them (for example on the bare word `identifier`).
    assert.equal(res.isError, false, `${JSON.stringify(sql)}: ${res.error}`);
    assert.equal(fake.calls.length, 1, JSON.stringify(sql));
  }
});

test('a result the reader capped says truncated and cappedBy', async () => {
  const fake = fakeConsole(() => reader(table(['X'], [['1'], ['2']]), { truncated: true, cappedBy: 'maxPartitions' }));
  const res = await call('loom.snowflake.query', { connectionId: CONN, sql: 'SELECT x FROM t' }, auth(fake.fetch));
  // Red if the envelope's flags are dropped.
  assert.equal(res.data.truncated, true);
  assert.equal(res.data.cappedBy, 'maxPartitions');
});

test('a result over the byte cap is cut here and says so', async () => {
  const fake = fakeConsole(() => reader(table(['X'], Array.from({ length: 40 }, () => ['y'.repeat(32 * 1024)]))));
  const res = await call('loom.snowflake.query', { connectionId: CONN, sql: 'SELECT x FROM t' }, auth(fake.fetch));
  // 40 x 32 KiB is over 512 KiB: red if the local cap is removed.
  assert.ok(res.data.rows.length < 40);
  assert.equal(res.data.truncated, true);
  assert.equal(res.data.cappedBy, 'bytes');
});

// ── refusals are refusals, never empty results ───────────────────────────────

const REFUSALS: Array<{ what: string; reply: Reply; code: string; says: RegExp }> = [
  {
    what: 'foreign connection (404)',
    reply: json({ ok: false, error: 'Connection not found.', code: 'connection_not_found' }, 404),
    code: 'connection_not_found',
    says: /404.*Connection not found/,
  },
  {
    what: 'session without tid (403)',
    reply: json({ ok: false, error: 'This session carries no tenant id.', code: 'tenant_required' }, 403),
    code: 'tenant_required',
    says: /403.*no tenant id/,
  },
  {
    what: 'not a tenant admin (403)',
    reply: json({ ok: false, error: 'forbidden', code: 'admin_only', reason: 'restricted to tenant admins' }, 403),
    code: 'admin_only',
    says: /tenant admins/,
  },
  {
    what: 'unusable connection (200 gate)',
    reply: json({ ok: false, gated: true, gate: { remediation: 'Use the key pair sign-in.' } }),
    code: 'connection_gated',
    says: /key pair/,
  },
  {
    what: 'a 200 that is not the API (a sign-in page)',
    reply: { status: 200, body: '<html>Sign in</html>' },
    code: 'unexpected_response',
    says: /without a JSON object/,
  },
  {
    what: 'an ok reply with no rows',
    reply: json({ ok: true, data: {} }),
    code: 'unexpected_response',
    says: /no rows/,
  },
];

test('console refusals surface as errors on every kind of read', async () => {
  const reads: Array<[string, Record<string, unknown>]> = [
    ['loom.snowflake.databases.list', {}],
    ['loom.snowflake.tables.list', { database: 'D' }],
    ['loom.snowflake.query', { sql: 'SELECT 1' }],
    ['loom.snowflake.governance.get', {}],
  ];
  for (const { what, reply, code, says } of REFUSALS) {
    for (const [name, args] of reads) {
      // governance.get is sectioned: "no rows" is its "no sections".
      if (what === 'an ok reply with no rows' && name === 'loom.snowflake.governance.get') continue;
      const fake = fakeConsole(() => reply);
      const res = await call(name, { connectionId: CONN, ...args }, auth(fake.fetch));
      // Red if the reply is turned into a result, empty or not.
      assert.equal(res.isError, true, `${name}: ${what}`);
      assert.equal(res.data, undefined, `${name}: ${what}`);
      assert.equal(res.code, code, `${name}: ${what}`);
      assert.match(res.error, says, `${name}: ${what}`);
    }
  }
});

test('a 401 with an API token says the route reads the session cookie', async () => {
  const fake = fakeConsole(() => json({ ok: false, error: 'unauthenticated' }, 401));
  const pat = await call('loom.snowflake.databases.list', { connectionId: CONN }, auth(fake.fetch, 'pat'));
  assert.match(pat.hint ?? '', /loom_session cookie/);
  // Red if the hint is attached to a cookie session too, where it would be false.
  const cookie = await call('loom.snowflake.databases.list', { connectionId: CONN }, auth(fake.fetch));
  assert.equal(cookie.hint, undefined);
});

// ── discovery ────────────────────────────────────────────────────────────────

const LISTING = table(
  ['TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE', 'IS_ICEBERG', 'ROW_COUNT', 'BYTES'],
  [
    ['S', 'PLAIN', 'BASE TABLE', 'NO', '3', '100'],
    ['S', 'ICE', 'BASE TABLE', 'YES', '4', '200'],
    ['S', 'V', 'VIEW', 'NO', null, null],
  ],
  { icebergKnown: true },
);

test('tables.list filters by kind', async () => {
  const want = { iceberg: ['ICE'], table: ['PLAIN', 'ICE'], view: ['V'], all: ['PLAIN', 'ICE', 'V'] };
  for (const [kind, names] of Object.entries(want)) {
    const fake = fakeConsole(() => reader(LISTING));
    const res = await call('loom.snowflake.tables.list', { connectionId: CONN, database: 'D', kind }, auth(fake.fetch));
    assert.deepEqual(res.data.rows.map((r: string[]) => r[1]), names, kind);
  }
});

test('the iceberg filter is an error, not an empty list, when Iceberg is unknown', async () => {
  const fake = fakeConsole(() => reader({ ...LISTING, icebergKnown: false }));
  const res = await call(
    'loom.snowflake.tables.list',
    { connectionId: CONN, database: 'D', kind: 'iceberg' },
    auth(fake.fetch),
  );
  assert.equal(res.code, 'iceberg_unknown');
});

test('each read tool sends its op', async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['loom.snowflake.schemas.list', { database: 'D' }, 'schemas'],
    ['loom.snowflake.table.describe', { schema: 'S', table: 'T' }, 'describe'],
    ['loom.snowflake.definition.get', { objectType: 'VIEW', schema: 'S', name: 'V' }, 'definition'],
    ['loom.snowflake.warehouses.list', {}, 'warehouses'],
    ['loom.snowflake.grants.list', {}, 'roles'],
    ['loom.snowflake.grants.list', { role: 'ANALYST' }, 'grants'],
  ];
  for (const [name, args, op] of cases) {
    const fake = fakeConsole(() => reader(table(['A'], [['x']])));
    const res = await call(name, { connectionId: CONN, ...args }, auth(fake.fetch));
    assert.equal(res.isError, false, name);
    assert.deepEqual(fake.calls.map((c) => c.body), [{ connectionId: CONN, op, ...args }], name);
  }
});

test('governance and lineage keep a failed section as failed, beside the good ones', async () => {
  const good = { ok: true, ...table(['NAME'], [['p1']]), truncated: false };
  const bad = { ok: false, error: 'Unsupported feature' };
  const fake = fakeConsole((c) =>
    c.body?.op === 'policies'
      ? reader({ sections: { maskingPolicies: good, rowAccessPolicies: bad } })
      : json({ ok: false, error: 'Insufficient privileges', code: 'reader_error' }, 502),
  );
  const res = await call('loom.snowflake.governance.get', { connectionId: CONN }, auth(fake.fetch));
  assert.deepEqual(res.data.sections.maskingPolicies.rows, [['p1']]);
  // Red if a failed part is given empty rows or left out.
  assert.deepEqual(res.data.sections.rowAccessPolicies, bad);
  assert.equal(res.data.sections.tags.ok, false);
  assert.match(res.data.sections.tags.error, /Insufficient privileges/);

  const deps = {
    ok: true,
    ...table(['REFERENCED_OBJECT_NAME', 'REFERENCING_OBJECT_NAME'], [['ORDERS', 'V_ORDERS'], ['OTHER', 'X']]),
  };
  const lineage = fakeConsole(() => reader({ sections: { objectDependencies: deps } }));
  const out = await call('loom.snowflake.lineage.get', { connectionId: CONN, object: 'ORDERS' }, auth(lineage.fetch));
  assert.deepEqual(out.data.sections.objectDependencies.rows, [['ORDERS', 'V_ORDERS']]);
});

// ── mirroring ────────────────────────────────────────────────────────────────

const CONNECTIONS = json({
  ok: true,
  connections: [{ id: CONN, name: 'sf', type: 'snowflake', host: 'org-acct', database: 'SALES' }],
});

const TABLES = [{ schema: 'S', table: 'PLAIN' }];
const APPLY = { workspaceId: 'ws-1', connectionId: CONN, tables: TABLES };

/** A console whose lifecycle start answers `start`. */
function mirrorConsole(start: Reply) {
  return fakeConsole((c) => {
    if (c.path === '/api/connections') return CONNECTIONS;
    if (c.path.endsWith('/lifecycle')) return start;
    if (c.path === '/api/items/mirrored-database') return json({ ok: true, mirroredDatabase: { id: 'm-1' } });
    if (c.path === '/api/items/mirrored-database/m-1') {
      return json({ ok: true, source: { sourceType: 'Snowflake', connectionId: CONN, database: 'SALES', tables: TABLES } });
    }
    return reader(LISTING);
  });
}

const started = (ok: boolean, mirroringStatus: string, extra: Record<string, unknown>) =>
  json({ ok, action: 'start', after: { mirroringStatus }, ...extra });

const row = (status: string, extra: Record<string, unknown> = {}) => ({ schema: 'S', table: 'PLAIN', status, ...extra });

const SUCCEEDED = started(true, 'Running', { tables: [row('replicated', { rows: 3 })] });

test('apply omitted (or not exactly true) sends no write', async () => {
  for (const args of [APPLY, { ...APPLY, apply: false }, { workspaceId: 'ws-1', mirrorId: 'm-1' }]) {
    const fake = mirrorConsole(SUCCEEDED);
    const res = await call('loom.snowflake.mirror.apply', args, auth(fake.fetch));
    assert.equal(res.data.mode, 'dry-run');
    // Red if apply defaults to true: a POST would be recorded.
    assert.deepEqual(fake.calls.filter((c) => c.method !== 'GET'), []);
    assert.equal(res.events[0]?.mutation, 'planned');
  }
});

test('apply:true creates the mirror and starts it', async () => {
  const fake = mirrorConsole(SUCCEEDED);
  const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
  assert.equal(res.data.state, 'initial_load_succeeded');
  assert.equal(res.data.mirrorId, 'm-1');
  assert.deepEqual(
    fake.calls.filter((c) => c.method === 'POST').map((c) => [c.path, c.body]),
    [
      [
        '/api/items/mirrored-database',
        {
          displayName: 'SALES (Snowflake)',
          sourceType: 'Snowflake',
          connectionId: CONN,
          server: 'org-acct',
          database: 'SALES',
          tables: TABLES,
        },
      ],
      ['/api/items/mirrored-database/m-1/lifecycle', { action: 'start' }],
    ],
  );
  assert.equal(res.events[0]?.mutation, 'applied');
});

test('a read-only credential cannot apply', async () => {
  const fake = mirrorConsole(SUCCEEDED);
  const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch, 'pat', 'read-only'));
  assert.equal(res.code, 'insufficient_scope');
  assert.equal(fake.calls.length, 0);
});

test('a connection that is not the caller’s writes nothing', async () => {
  for (const name of ['loom.snowflake.mirror.apply', 'loom.snowflake.mirror.plan']) {
    const fake = mirrorConsole(SUCCEEDED);
    const res = await call(name, { ...APPLY, connectionId: 'someone-else', apply: true }, auth(fake.fetch));
    assert.equal(res.code, 'connection_not_found', name);
    assert.deepEqual(fake.calls.map((c) => c.method), ['GET'], name);
  }
});

test('a failed ADF run is reported as failed with its message', async () => {
  const message = 'ADF Copy failed: Insufficient privileges to operate on warehouse WH';
  const failures: Reply[] = [
    started(false, 'Error', { tables: [], error: message }),
    // ok:true overall, one table failed.
    started(true, 'Running', { tables: [row('error', { error: message })] }),
  ];
  for (const start of failures) {
    const fake = mirrorConsole(start);
    const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
    // Red if the console's `Running` or ok:true is passed through as success.
    assert.equal(res.isError, true);
    assert.equal(res.code, 'mirror_run_failed');
    assert.match(res.error, /m-1.*Insufficient privileges/);
    assert.doesNotMatch(res.error, /Running/);
  }
});

test('a run the console stopped waiting for is unknown, never Running', async () => {
  const note = 'The initial load (run r-1) was still InProgress and Loom stopped waiting.';
  const fake = mirrorConsole(started(true, 'Running', { tables: [row('pending')], note }));
  const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
  assert.equal(res.data.state, 'unknown');
  assert.equal(res.data.note, note);
  assert.doesNotMatch(JSON.stringify(res.data), /"Running"/);
});

test('a requested table the run did not report keeps the state unknown', async () => {
  const fake = mirrorConsole(SUCCEEDED);
  const res = await call(
    'loom.snowflake.mirror.apply',
    { ...APPLY, tables: [...TABLES, { schema: 'S', table: 'ICE' }], apply: true },
    auth(fake.fetch),
  );
  assert.equal(res.data.state, 'unknown');
  assert.deepEqual(res.data.notMirrored, [{ schema: 'S', table: 'ICE' }]);
});

test('gate, refusal and server error on start are told apart', async () => {
  const cases: Array<[Reply, string]> = [
    [started(false, 'NotStarted', { gate: { missing: 'LOOM_ADF_NAME', message: 'No factory.' } }), 'mirror_gated'],
    [json({ ok: false, error: 'mirrored database not found' }, 404), 'http_404'],
    [json({ ok: false, error: 'internal error', code: 'internal_error' }, 500), 'mirror_state_unknown'],
    [{ status: 504, body: 'gateway timeout' }, 'mirror_state_unknown'],
  ];
  for (const [start, code] of cases) {
    const fake = mirrorConsole(start);
    const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
    assert.equal(res.code, code, res.error);
  }
});

test('a start request that never answers leaves the state unknown', async () => {
  const fake = mirrorConsole(SUCCEEDED);
  const dropping: typeof fetch = async (input, init) => {
    if (String(input).includes('/lifecycle')) throw new TypeError('socket hang up');
    return fake.fetch(input, init);
  };
  const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(dropping));
  assert.equal(res.code, 'mirror_state_unknown');
  assert.match(res.error, /m-1/);
});

test('plan checks the tables and writes nothing', async () => {
  const fake = mirrorConsole(SUCCEEDED);
  const res = await call(
    'loom.snowflake.mirror.plan',
    { connectionId: CONN, tables: [...TABLES, { schema: 'S', table: 'NOPE' }] },
    auth(fake.fetch),
  );
  assert.deepEqual(res.data.tables.map((t: { found: boolean }) => t.found), [true, false]);
  assert.equal(res.data.estimatedBytes, null);
  assert.match(res.data.warnings.join(' '), /S\.NOPE is not in the table list/);
  // The only POST is the reader's read; no mirrored-database route is written.
  assert.deepEqual(fake.calls.filter((c) => c.method === 'POST').map((c) => c.path), ['/api/migrate/snowflake']);
});

test('plan says the tables were not checked when the reader cannot sign in, and surfaces other refusals', async () => {
  const gated = json({ ok: false, gated: true, gate: { remediation: 'Use the key pair sign-in.' } });
  const denied = json({ ok: false, error: 'forbidden', code: 'admin_only' }, 403);
  const run = (reply: Reply) => {
    const fake = fakeConsole((c) => (c.path === '/api/connections' ? CONNECTIONS : reply));
    return call('loom.snowflake.mirror.plan', { connectionId: CONN, tables: TABLES }, auth(fake.fetch));
  };
  const soft = await run(gated);
  assert.equal(soft.data.tables[0].found, null);
  assert.match(soft.data.warnings.join(' '), /NOT checked/);
  assert.equal((await run(denied)).code, 'admin_only');
});

// ── the database mirrored is the connection's ────────────────────────────────

/** A call through the MCP server, so the SDK's argument validation runs. */
async function viaMcp(name: string, args: Record<string, unknown>, who: AuthContext) {
  const server = await createSnowflakeServer({ auth: who, audit: () => {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const res = await client.callTool({ name, arguments: args });
    return { isError: res.isError === true, text: JSON.stringify(res.content) };
  } finally {
    await client.close();
  }
}

const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');

test('a database argument is refused by the server, and nothing is sent', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['loom.snowflake.mirror.apply', { ...APPLY, database: 'FINANCE', apply: true }, /Unknown argument: database/],
    ['loom.snowflake.mirror.plan', { connectionId: CONN, database: 'FINANCE', tables: TABLES }, /Unknown argument: database/],
    [
      'loom.snowflake.mirror.apply',
      { ...APPLY, tables: [{ database: 'FINANCE', schema: 'S', table: 'PLAIN' }], apply: true },
      /database/,
    ],
  ];
  for (const [name, args, says] of cases) {
    const fake = mirrorConsole(SUCCEEDED);
    const res = await viaMcp(name, args, auth(fake.fetch));
    // Red if the SDK strips the key (a raw shape, or z.object items): SALES is then copied.
    assert.equal(res.isError, true, name);
    assert.match(res.text, says, name);
    assert.equal(fake.calls.length, 0, name);
  }
});

test('without a database argument the server applies the connection’s database', async () => {
  const fake = mirrorConsole(SUCCEEDED);
  const res = await viaMcp('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
  // Red if the strict schema refuses a valid call, or another database is sent.
  assert.equal(res.isError, false, res.text);
  assert.equal(writes(fake.calls)[0]?.body?.database, 'SALES');
});

/** A console whose saved mirror has this source. */
function savedMirror(source: Record<string, unknown>) {
  const base = mirrorConsole(SUCCEEDED);
  const saved = { sourceType: 'Snowflake', connectionId: CONN, database: 'SALES', tables: TABLES, ...source };
  const routed: typeof fetch = async (input, init) =>
    !init?.body && new URL(String(input)).pathname === '/api/items/mirrored-database/m-1'
      ? new Response(JSON.stringify({ ok: true, source: saved }), { status: 200 })
      : base.fetch(input, init);
  return { calls: base.calls, fetch: routed };
}

test('an existing mirror that disagrees with its connection is refused before any write', async () => {
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
    [{ database: 'FINANCE' }, {}, 'mirror_database_mismatch'],
    // Case differs: a quoted "sales" is another database.
    [{ database: 'sales' }, {}, 'mirror_database_mismatch'],
    [{ database: '' }, {}, 'mirror_database_mismatch'],
    [{}, { connectionId: 'conn-2' }, 'mirror_connection_mismatch'],
    [{ connectionId: undefined }, {}, 'mirror_without_connection'],
    [{ connectionId: 'someone-else' }, {}, 'connection_not_found'],
    [{ tables: [{ schema: 'FINANCE.PUBLIC', table: 'T' }] }, {}, 'qualified_table_name'],
  ];
  for (const [source, args, code] of cases) {
    for (const apply of [true, false]) {
      const fake = savedMirror(source);
      const res = await call(
        'loom.snowflake.mirror.apply',
        { workspaceId: 'ws-1', mirrorId: 'm-1', apply, ...args },
        auth(fake.fetch),
      );
      // Red if that check is removed: apply then POSTs the start, dry-run returns a plan.
      assert.equal(res.code, code, `${JSON.stringify(source)} ${apply}: ${res.error}`);
      assert.deepEqual(writes(fake.calls), []);
    }
  }
});

test('an existing mirror that matches its connection is started', async () => {
  for (const args of [{}, { connectionId: CONN }]) {
    const fake = savedMirror({});
    const res = await call(
      'loom.snowflake.mirror.apply',
      { workspaceId: 'ws-1', mirrorId: 'm-1', apply: true, ...args },
      auth(fake.fetch),
    );
    // Red if a matching database or connection is refused, or a second mirror is created.
    assert.equal(res.isError, false, res.error);
    assert.deepEqual(writes(fake.calls).map((c) => c.path), ['/api/items/mirrored-database/m-1/lifecycle']);
  }
});

test('a table name with a database part is refused, and nothing is sent', async () => {
  for (const ref of [
    { schema: 'PUBLIC', table: 'FINANCE.PUBLIC.T' },
    { schema: 'FINANCE.PUBLIC', table: 'T' },
  ]) {
    for (const name of ['loom.snowflake.mirror.apply', 'loom.snowflake.mirror.plan']) {
      const fake = mirrorConsole(SUCCEEDED);
      const res = await call(name, { ...APPLY, tables: [ref], apply: true }, auth(fake.fetch));
      // Red if the dot check is removed: requests are sent.
      assert.equal(res.code, 'qualified_table_name', name);
      assert.equal(fake.calls.length, 0, name);
    }
  }
});

test('a connection without a database is refused', async () => {
  const fake = fakeConsole(() =>
    json({ ok: true, connections: [{ id: CONN, name: 'sf', type: 'snowflake', host: 'org-acct' }] }),
  );
  const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
  // Red if a database is made up or an empty one is sent.
  assert.equal(res.code, 'database_required');
  assert.deepEqual(writes(fake.calls), []);
});

// ── a retry must not make a second mirror ────────────────────────────────────

const ID = '3f2b8c1e-9a47-4d2e-b1c5-7e0a6d94f812';

test('every failure after the create returns the id and says to retry with mirrorId', async () => {
  const starts: Array<Reply | Error> = [
    started(false, 'Error', { tables: [], error: 'boom' }),
    started(false, 'NotStarted', { gate: { missing: 'LOOM_ADF_NAME', message: 'No factory.' } }),
    json({ ok: false, error: 'mirrored database not found' }, 404),
    { status: 504, body: 'gateway timeout' },
    new TypeError('socket hang up'),
  ];
  for (const start of starts) {
    const fake = fakeConsole((c) => {
      if (c.path === '/api/connections') return CONNECTIONS;
      if (c.path === '/api/items/mirrored-database') return json({ ok: true, mirroredDatabase: { id: ID } });
      if (start instanceof Error) throw start;
      return start;
    });
    const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
    // Red if the id is dropped (or scrubbed) from any of these errors.
    assert.equal(res.isError, true);
    assert.ok(res.error.includes(`WAS created, with mirrorId "${ID}"`), res.error);
  }
});

test('a failed start of an EXISTING mirror does not claim it was created', async () => {
  const fake = mirrorConsole(started(false, 'Error', { tables: [], error: 'boom' }));
  const res = await call(
    'loom.snowflake.mirror.apply',
    { workspaceId: 'ws-1', mirrorId: 'm-1', apply: true },
    auth(fake.fetch),
  );
  assert.equal(res.code, 'mirror_run_failed');
  // Red if the after-create text is added on the mirrorId path.
  assert.doesNotMatch(res.error, /WAS created/);
});

test('a create with no clear answer says the mirror may exist and how to check', async () => {
  const creates: Array<Reply | Error> = [
    new DOMException('This operation was aborted', 'AbortError'),
    { status: 504, body: 'gateway timeout' },
    json({ ok: false, error: 'internal error' }, 500),
    json({ ok: true }),
  ];
  for (const create of creates) {
    const fake = fakeConsole((c) => {
      if (c.path === '/api/connections') return CONNECTIONS;
      if (create instanceof Error) throw create;
      return create;
    });
    const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
    // Red if the transport or server error is passed on as a plain failure.
    assert.equal(res.code, 'mirror_create_unknown', res.error);
    assert.match(res.error, /may or may not have been created.*"SALES \(Snowflake\)".*workspaceId=ws-1/);
  }
});

test('a create the console refused is not reported as possibly created', async () => {
  const fake = fakeConsole((c) =>
    c.path === '/api/connections' ? CONNECTIONS : json({ ok: false, error: 'workspace not found' }, 404),
  );
  const res = await call('loom.snowflake.mirror.apply', { ...APPLY, apply: true }, auth(fake.fetch));
  // Red if every create failure is called unknown.
  assert.equal(res.code, 'http_404');
  assert.doesNotMatch(res.error, /may or may not/);
});

test('a device-code refusal says signing in that way again will not help', async () => {
  const fake = fakeConsole(() => json({ ok: false, error: 'forbidden', code: 'interactive_sign_in_required' }, 403));
  const res = await call('loom.snowflake.databases.list', { connectionId: CONN }, auth(fake.fetch));
  // Red if no hint is given, or it sends the caller back to `loom auth login`.
  assert.match(res.hint ?? '', /signing in that way again will not help/);
});
