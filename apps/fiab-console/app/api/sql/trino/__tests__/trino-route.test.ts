/**
 * N7e — BFF contract tests for the Federated SQL (Trino) execution edge.
 *
 *   1. AUTH — an anonymous caller 401s before anything else.
 *   2. HONEST GATE — with LOOM_TRINO_URL unset the route returns the 503 gate
 *      envelope (gated:true, gate.id=svc-loom-trino) so the surface renders the
 *      Fix-it. The engine is default-ON, so this is the opted-out / image-missing
 *      state, not the normal one; SQL Lab still works on DuckDB.
 *   3. REAL federated query — when wired, the client REST protocol runs and the
 *      response names the trino engine; the execution is audited.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

let sessionValue: any = {
  claims: { oid: 'oid-1', upn: 'analyst@contoso.com', tid: 'tid-1' },
  exp: Date.now() / 1000 + 3600,
};
vi.mock('@/lib/auth/session', () => ({ getSession: () => sessionValue }));

const auditRows: any[] = [];
vi.mock('@/lib/azure/cosmos-client', () => ({
  auditLogContainer: async () => ({
    items: { create: async (doc: any) => { auditRows.push(doc); return { resource: doc }; } },
  }),
}));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: () => {} }));
vi.mock('@/lib/azure/arm-credential', () => ({ uamiArmCredential: () => ({ getToken: async () => null }) }));
const runs: any[] = [];
vi.mock('@/lib/finops/query-run', () => ({ recordQueryRun: async (r: any) => { runs.push(r); } }));

const upstream: Array<{ url: string; init: any }> = [];
let respond: (url: string) => Response = () => new Response('{}', { status: 200 });
vi.mock('@/lib/azure/fetch-with-timeout', () => ({
  fetchWithTimeout: async (url: string, init: any) => { upstream.push({ url, init }); return respond(url); },
}));

const BASE = 'https://loom-trino.internal.example.net';

function req(url: string, init: RequestInit = {}) {
  const u = new URL(url);
  return {
    url,
    method: (init.method || 'GET') as string,
    nextUrl: u,
    headers: new Headers(init.headers || {}),
    json: async () => (init.body ? JSON.parse(String(init.body)) : {}),
  } as any;
}

beforeEach(() => {
  upstream.length = 0;
  auditRows.length = 0;
  sessionValue = { claims: { oid: 'oid-1', upn: 'analyst@contoso.com', tid: 'tid-1' }, exp: Date.now() / 1000 + 3600 };
  delete process.env.LOOM_TRINO_URL;
  delete process.env.LOOM_TRINO_CATALOG_POLICY;
  process.env.LOOM_TENANT_ADMIN_OID = 'someone-else';
  respond = () => new Response('{}', { status: 200 });
});

afterEach(() => {
  delete process.env.LOOM_TENANT_ADMIN_OID;
  delete process.env.LOOM_TRINO_URL;
  delete process.env.LOOM_TRINO_CATALOG_POLICY;
  vi.resetModules();
});

describe('POST /api/sql/trino — auth', () => {
  it('401s an anonymous caller, even with the cluster configured', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    sessionValue = null;
    const { POST } = await import('../route');
    const res = await POST(req('https://loom.test/api/sql/trino', {
      method: 'POST', body: JSON.stringify({ sql: 'SELECT 1' }),
    }), {} as any);
    expect(res.status).toBe(401);
    expect(upstream).toHaveLength(0);
    expect(auditRows).toHaveLength(0);
  });
});

describe('POST /api/sql/trino — honest gate (LOOM_TRINO_URL unset)', () => {
  it('returns the honest 503 gate envelope with a Fix-it when LOOM_TRINO_URL is unset', async () => {
    const { POST } = await import('../route');
    const res = await POST(req('https://loom.test/api/sql/trino', {
      method: 'POST', body: JSON.stringify({ sql: 'SELECT 1' }),
    }), {} as any);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.gated).toBe(true);
    expect(body.gate.id).toBe('svc-loom-trino');
    expect(body.gate.fixItHref).toContain('/admin/gates');
    // No upstream hop; no fabricated result.
    expect(upstream).toHaveLength(0);
  });
});

describe('POST /api/sql/trino — configured cluster, as a tenant admin', () => {
  beforeEach(() => { process.env.LOOM_TENANT_ADMIN_OID = 'oid-1'; });
  it('runs the federated statement and reports the trino engine, audited', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    // #2678 — an external federation catalog is deny-by-default; grant `postgres`
    // to signed-in callers so the cross-source join is authorized.
    process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ postgres: 'signed-in' });
    respond = (url: string) => {
      if (url.endsWith('/v1/statement')) {
        return new Response(JSON.stringify({
          columns: [{ name: 'order_id', type: 'bigint' }, { name: 'name', type: 'varchar' }],
          data: [[1, 'ada']],
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const { POST } = await import('../route');
    const res = await POST(req('https://loom.test/api/sql/trino', {
      method: 'POST',
      body: JSON.stringify({
        sql: 'SELECT o.order_id, c.name FROM iceberg.gold.orders o JOIN postgres.public.customers c ON o.customer_id = c.id',
        itemId: 'lab-1',
      }),
    }), {} as any);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.engine).toBe('trino');
    expect(body.rowCount).toBe(1);
    expect(upstream[0].url).toBe(`${BASE}/v1/statement`);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({ action: 'trino.sql.query', engine: 'trino', outcome: 'success', itemId: 'lab-1' });
  });

  it('assembles a structured cross-source join server-side (quoting-safe) and audits it', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ postgres: 'signed-in' });
    respond = () => new Response(JSON.stringify({ columns: [{ name: 'n', type: 'bigint' }], data: [[1]] }), { status: 200 });

    const { POST } = await import('../route');
    await POST(req('https://loom.test/api/sql/trino', {
      method: 'POST',
      body: JSON.stringify({
        join: {
          left: { catalog: 'iceberg', schema: 'gold', table: 'orders' },
          right: { catalog: 'postgres', schema: 'public', table: 'customers' },
          on: [['customer_id', 'id']],
          limit: 50,
        },
        itemId: 'lab-2',
      }),
    }), {} as any);

    // The statement forwarded to the coordinator is the well-formed, ANSI-quoted join.
    expect(String(upstream[0].init.body)).toBe(
      'SELECT * FROM "iceberg"."gold"."orders" AS l '
      + 'JOIN "postgres"."public"."customers" AS r ON l."customer_id" = r."id" LIMIT 50',
    );
  });

  it('relays a coordinator error verbatim (user SQL, not internals) and audits the failure', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    respond = () => new Response(JSON.stringify({
      error: { message: 'line 1:8: Column x cannot be resolved', errorName: 'COLUMN_NOT_FOUND' },
    }), { status: 200 });

    const { POST } = await import('../route');
    const res = await POST(req('https://loom.test/api/sql/trino', {
      method: 'POST', body: JSON.stringify({ sql: 'SELECT x FROM iceberg.gold.orders' }),
    }), {} as any);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('cannot be resolved');
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].outcome).toBe('failure');
  });
});

describe('POST /api/sql/trino — catalog authorization (#2678, deny-by-default)', () => {
  it('REFUSES a query against a catalog the caller is not granted — 403, no coordinator hop, audited', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    // `hr` is wired but restricted to a group the analyst is NOT in.
    process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ hr: { groups: ['grp-hr'] } });
    // The analyst session carries no matching group (claims.groups absent).
    const { POST } = await import('../route');
    const res = await POST(req('https://loom.test/api/sql/trino', {
      method: 'POST', body: JSON.stringify({ table: { catalog: 'hr', schema: 'public', table: 'salaries' } }),
    }), {} as any);

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('catalog_forbidden');
    expect(body.catalog).toBe('hr');
    // Deny-by-default proof: NOTHING was sent to the coordinator.
    expect(upstream).toHaveLength(0);
    // The denied access is a security event — one audited failure row.
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].outcome).toBe('failure');
    expect(auditRows[0].summary).toContain('FAILED');
  });

  const call = async (body: unknown) => {
    const { POST } = await import('../route');
    return POST(req('https://loom.test/api/sql/trino', { method: 'POST', body: JSON.stringify(body) }), {} as any);
  };
  const ONE = { catalog: 'sales', schema: 'public', table: 'leads' };
  const ROWS = () => new Response(JSON.stringify({ columns: [{ name: 'n', type: 'bigint' }], data: [[1]] }), { status: 200 });

  // Breaks if the admin check is dropped, or reads `sql` only when no table comes with it.
  it('runs no free SQL for a caller who is not a tenant admin, granted or not', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ sales: 'signed-in' });
    for (const body of [{ sql: 'SELECT * FROM sales.public.leads' }, { sql: 'SELECT 1', table: ONE }]) {
      const res = await call(body);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('free_sql_admin_only');
    }
    expect(upstream).toHaveLength(0);
  });

  it('reads a picked table of a granted catalog, and joins two', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ sales: 'signed-in' });
    respond = ROWS;
    expect((await call({ table: { ...ONE, limit: 5 }, catalog: 'hr', schema: 'x' })).status).toBe(200);
    expect(String(upstream[0].init.body)).toBe('SELECT * FROM "sales"."public"."leads" LIMIT 5');
    expect(Object.values(upstream[0].init.headers)).not.toContain('hr');
    expect((await call({ join: { left: ONE, right: { ...ONE, table: 'x' }, on: [['id', 'id']] } })).status).toBe(200);
    expect(String(upstream[1].init.body)).toContain('JOIN "sales"."public"."x" AS r');
    expect(auditRows.map((r) => r.outcome)).toEqual(['success', 'success']);
  });

  // Breaks if a built-in catalog is open to everyone, if the policy can open one, or if only one side of a join is checked.
  it('reads no built-in catalog, whatever the policy says', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ sales: 'signed-in', iceberg: 'signed-in', system: 'signed-in' });
    respond = ROWS;
    const lake = { catalog: 'Iceberg', schema: 'gold', table: 'orders' };
    for (const body of [
      { table: lake }, { table: { catalog: 'system', schema: 'metadata', table: 'catalogs' } }, { table: { ...ONE, catalog: 'jmx' } },
      { join: { left: lake, right: ONE, on: [['id', 'id']] } }, { join: { left: ONE, right: lake, on: [['id', 'id']] } },
      { join: { left: { schema: 'gold', table: 'orders' }, right: ONE, on: [['id', 'id']] } },
    ]) {
      const res = await call(body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'catalog_forbidden', error: expect.stringContaining('DuckDB engine') });
    }
    expect(upstream).toHaveLength(0);
  });

  it.each([
    [{ table: { ...ONE, table: 'a" UNION SELECT 1 --' } }], [{ table: { ...ONE, catalog: 'sales.x' } }], [{ table: {} }],
    [{ join: { left: ONE, right: ONE, on: [['id', 'id']], columns: ['(SELECT max(x) FROM hr.public.s)'] } }], [{}],
  ])('refuses text that is not a name: %j', async (body) => {
    process.env.LOOM_TRINO_URL = BASE;
    process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ sales: 'signed-in' });
    expect((await call(body)).status).toBe(400);
    expect(upstream).toHaveLength(0);
  });
});

describe('GET /api/sql/trino', () => {
  const get = async (qs = '') => {
    const { GET } = await import('../route');
    return GET(req(`https://loom.test/api/sql/trino${qs}`), {} as any);
  };
  beforeEach(() => { process.env.LOOM_TRINO_CATALOG_POLICY = JSON.stringify({ sales: 'signed-in', hr: { groups: ['g'] } }); });

  it('lists the catalogs the caller may read, without the engine', async () => {
    expect(await (await get()).json()).toMatchObject({ freeSql: false, catalogs: ['sales'] });
    process.env.LOOM_TENANT_ADMIN_OID = 'oid-1';
    expect(await (await get()).json()).toMatchObject({ freeSql: true, catalogs: ['hr', 'iceberg', 'jmx', 'memory', 'sales', 'system'] });
    expect(upstream).toHaveLength(0);
  });

  it('lists the tables of a granted catalog, and of no other', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    respond = () => new Response(JSON.stringify({ columns: [{ name: 'a', type: 'varchar' }, { name: 'b', type: 'varchar' }], data: [['public', 'leads']] }), { status: 200 });
    for (const c of ['hr', 'iceberg', 'system', 'mongo']) expect((await get(`?catalog=${c}`)).status).toBe(403);
    expect(upstream).toHaveLength(0);
    expect(await (await get('?catalog=Sales')).json()).toMatchObject({ tables: [{ schema: 'public', table: 'leads' }] });
    expect(String(upstream[0].init.body)).toContain('FROM "sales".information_schema.tables');
  });

  // Breaks if a table list, a refused one or a failed one leaves no audit row.
  it('writes one audit row per table list, as a query does', async () => {
    process.env.LOOM_TRINO_URL = BASE;
    respond = () => new Response(JSON.stringify({ columns: [{ name: 'a', type: 'varchar' }, { name: 'b', type: 'varchar' }], data: [['public', 'leads']] }), { status: 200 });
    await get('?catalog=sales');
    await get('?catalog=hr');
    respond = () => new Response(JSON.stringify({ error: { message: 'catalog is offline' } }), { status: 200 });
    await get('?catalog=sales').catch(() => undefined);
    expect(auditRows.map((r) => [r.action, r.actorOid, r.catalogs, r.outcome, r.rowCount])).toEqual([
      ['trino.sql.query', 'oid-1', ['sales'], 'success', 1],
      ['trino.sql.query', 'oid-1', ['hr'], 'failure', null],
      ['trino.sql.query', 'oid-1', ['sales'], 'failure', null],
    ]);
    expect(auditRows[0].statement).toContain('FROM "sales".information_schema.tables');
    expect(auditRows[1].summary).toContain('authorization denied');
    // The catalogs a caller may read are not data, so asking for them leaves none.
    await get();
    expect(auditRows).toHaveLength(3);
  });

  it('needs a signed-in user, and names the gate when the engine is not there', async () => {
    expect((await get('?catalog=sales')).status).toBe(503);
    sessionValue = null;
    expect((await get()).status).toBe(401);
  });
});
