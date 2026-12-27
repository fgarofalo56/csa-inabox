/**
 * SQL that a Slate app or a scorecard holds, through the real
 * routes, the real classifier and the real `executeQuery`. Replaced: the
 * session, mssql, the credential, the item store and the lakehouse roots.
 *
 * What breaks these: running the text as written for a caller who is not a
 * tenant admin, in the database they name or with their parameters; confining it
 * to another workspace than the item's; or no longer running an allowed query.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  oid: 'member', ran: [] as [string, string, string[]][], tokens: 0, asked: [] as string[],
  items: {} as Record<string, any>, goal: null as any, saved: [] as any[], closed: [] as string[],
}));
vi.mock('@/lib/auth/session', async (orig) => ({
  ...(await orig<any>()), getSession: () => (h.oid ? { claims: { oid: h.oid, tid: 't1', upn: 'u' } } : null),
}));
vi.mock('mssql', () => {
  class ConnectionPool {
    connected = true;
    constructor(private cfg: any) {}
    async connect() { return this; }
    on() { return this; }
    request() {
      const names: string[] = [];
      const cfg = this.cfg;
      return {
        on() { return this; },
        input(name: string) { names.push(name); return this; },
        async query(q: string) { h.ran.push([cfg.database, q, names]); return { recordset: [{ n: 7 }], rowsAffected: [1] }; },
      };
    }
  }
  return { default: { ConnectionPool, NVarChar: () => 'nvarchar', MAX: -1 } };
});
vi.mock('@/lib/azure/workspace-credential-factory', () => ({
  workspaceScopedCredential: () => ({ getToken: async () => { h.tokens += 1; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; } }),
}));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<any>()),
  loadOwnedItem: async (id: string, type: string, oid: string) => (oid === 'stranger' ? null : h.items[`${type}/${id}`] ?? null),
}));
vi.mock('@/lib/auth/item-access', async (orig) => ({
  ...(await orig<any>()),
  resolveItemAccessByOid: async (s: any, id: string, type: string) => {
    if (type === 'lakehouse') return h.closed.includes(id) ? null : { item: { id }, role: 'x', via: 'workspace-acl', canWrite: false };
    const item = s.claims.oid === 'stranger' ? null : h.items[`${type}/${id}`];
    return item ? { item, role: 'x', via: 'workspace-acl', canWrite: true } : null;
  },
}));
vi.mock('@/lib/azure/lakehouse-abfss', async (orig) => ({
  ...(await orig<any>()),
  resolveLakehouseStorage: async (id: string) => ({ ok: true, bound: { abfss: `abfss://bronze@lake.dfs.core.windows.net/${id}`, container: 'bronze', root: id } }),
}));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<any>()),
  itemsContainer: async () => ({
    items: { query: (_q: any, o: any) => ({ fetchAll: async () => { h.asked.push(o.partitionKey); return { resources: [{ id: `lh-${o.partitionKey}` }] }; } }) },
  }),
  scorecardGoalsContainer: async () => ({
    item: () => ({ read: async () => ({ resource: h.goal }) }), items: { upsert: async (r: any) => { h.saved.push(r); return {}; } },
  }),
}));

const file = (lakehouse: string) => `SELECT COUNT(*) AS n FROM OPENROWSET(BULK 'https://lake.dfs.core.windows.net/bronze/${lakehouse}/Files/a.parquet', FORMAT = 'PARQUET') AS r`;
const OWN = file('lh-ws1');

interface Answer { status: number; code?: string; error?: string; value: unknown }
/** Each surface runs `sql` and says what the caller sees of it. */
const SURFACES: [string, (sql: string, database?: string) => Promise<Answer>][] = [
  ['a Slate query', async (sql, database) => {
    const { POST } = await import('@/app/api/items/slate-app/[id]/query/run/route');
    const r = await POST(new Request('https://x', { method: 'POST', body: JSON.stringify({ query: { type: 'sql', sql, database }, parameters: [{ name: 'p', value: '1' }] }) }) as any, { params: Promise.resolve({ id: 'i1' }) });
    const b = await r.json();
    return { status: r.status, code: b.code, error: b.error, value: b.rows?.[0]?.[0] };
  }],
  ['a saved Slate query', async (sql, database) => {
    h.items['slate-app/i1'].state.queries = [{ id: 'q', type: 'sql', sql, database }];
    const { POST } = await import('@/app/api/items/slate-app/[id]/query/run/route');
    const r = await POST(new Request('https://x', { method: 'POST', body: JSON.stringify({ queryId: 'q' }) }) as any, { params: Promise.resolve({ id: 'i1' }) });
    const b = await r.json();
    return { status: r.status, code: b.code, error: b.error, value: b.rows?.[0]?.[0] };
  }],
  ['a scorecard metric', async (sql, database) => {
    h.goal = { id: 'loom:i1:g', connectedMetric: { sqlQuery: sql, database } };
    const { GET } = await import('@/app/api/items/scorecard/[id]/metric-value/route');
    const { NextRequest } = await import('next/server');
    const r = await GET(new NextRequest('https://x/?goalId=g'), { params: Promise.resolve({ id: 'loom:i1' }) });
    const b = await r.json();
    return { status: r.status, code: b.code, error: b.error, value: b.value };
  }],
];

beforeEach(() => {
  process.env.LOOM_SYNAPSE_WORKSPACE = 'loomsyn';
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  Object.assign(h, { oid: 'member', ran: [], tokens: 0, asked: [], goal: null, saved: [], closed: [] });
  h.items = Object.fromEntries(['slate-app', 'scorecard'].map((t) => [`${t}/i1`, { id: 'i1', itemType: t, workspaceId: 'ws1', state: {} }]));
});

describe.each(SURFACES)('%s', (_name, run) => {
  it('reads a lakehouse file of its workspace for a caller who is not a tenant admin, in master and without parameters', async () => {
    expect(await run(OWN, 'loom_lakehouse')).toMatchObject({ status: 200, value: 7 });
    expect(h.ran).toEqual([['master', `USE [master]; ${OWN}`, []]]);
    expect(h.asked).toEqual(['ws1']);
  });

  it.each([
    ['a lakehouse of another workspace', file('lh-ws2')],
    ['another container', OWN.replace('/bronze/', '/gold/')],
    ['a table of another database', 'SELECT * FROM loom_lakehouse.dbo.sales'],
    ['a view of the database it runs in', 'SELECT * FROM dbo.sales'],
    ['a view beside an allowed file', `SELECT * FROM (${OWN}) AS f CROSS JOIN sales`],
    ['a system view', 'SELECT * FROM sys.objects'],
    // No table is found in this one: the breaking input for a check that looks only at the names it found.
    ['a view named without its schema', 'SELECT * FROM master..sales'],
  ])('does not run %s', async (_n, sql) => {
    const r = await run(sql, 'loom_lakehouse');
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    // The refusal says what a tenant admin can do, or which files can be read.
    expect(r.error!.length).toBeGreaterThan(60);
    expect({ ran: h.ran, tokens: h.tokens, saved: h.saved }).toEqual({ ran: [], tokens: 0, saved: [] });
  });

  it('reads only the lakehouses that the caller can open, and the information schema', async () => {
    h.closed = ['lh-ws1'];
    expect((await run(OWN)).status).toBe(403);
    expect(h.ran).toEqual([]);
    // Breaking input: refuse every name in FROM.
    expect(await run('SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES')).toMatchObject({ status: 200, value: 7 });
    expect(h.ran).toHaveLength(1);
  });

  it('runs as written for a tenant admin', async () => {
    h.oid = 'admin';
    const sql = 'SELECT COUNT(*) AS n FROM sys.objects';
    expect(await run(sql)).toMatchObject({ status: 200, value: 7 });
    expect(h.ran.map(([db, q]) => [db, q])).toEqual([['master', sql]]);
  });
});

it('a scorecard metric is not found for a caller without access to the scorecard', async () => {
  h.oid = 'stranger';
  expect(await SURFACES[2][1](OWN)).toMatchObject({ status: 404, code: 'not_found' });
  expect(h.ran).toEqual([]);
  h.oid = 'admin';
  expect((await SURFACES[2][1](OWN)).status).toBe(200);
});

it('a tenant admin chooses the database and the parameters of a Slate query', async () => {
  h.oid = 'admin';
  await SURFACES[0][1]('SELECT @p AS n', 'other');
  expect(h.ran).toEqual([['other', 'SELECT @p AS n', ['p']]]);
});
