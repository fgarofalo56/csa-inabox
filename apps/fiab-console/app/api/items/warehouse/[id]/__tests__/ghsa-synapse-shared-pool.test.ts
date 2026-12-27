/**
 * The routes of the `warehouse` and `synapse-dedicated-sql-pool` items, which share one
 * dedicated pool that the Console reaches with its own identity: a role on the item, a
 * database of the item's workspace, and inside the pool the Scale role or an item that
 * recorded the table.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({
  getSession: () => SESSION,
  tenantScopeId: () => 'tid-1',
}));

const guard = vi.hoisted(() => ({ authorizeItemWorkspace: vi.fn(async () => null as any) }));
vi.mock('@/lib/auth/workspace-guard', () => guard);

/** The env-pinned shared pool — what every item resolves to by default. */
const POOL_DB = 'dwhpool01';
/** A second database on the SAME Synapse SQL server, bound to a sibling item. */
const SIBLING_DB = 'ws1_mart';
/** Another tenant's database on the same server. Exists; is not ours. */
const VICTIM_DB = 'tenantB_dw';

process.env.LOOM_SYNAPSE_WORKSPACE = 'syn-loom';
process.env.LOOM_SYNAPSE_DEDICATED_POOL = POOL_DB;

const WH_ITEM: any = {
  id: 'wh-1', itemType: 'warehouse', workspaceId: 'ws-1', displayName: 'Sales DW',
  state: { provisioning: { status: 'created', secondaryIds: { backend: 'synapse-dedicated', database: POOL_DB } } },
};
const POOL_ITEM: any = {
  id: 'dp-1', itemType: 'synapse-dedicated-sql-pool', workspaceId: 'ws-1', displayName: 'Pool',
  state: {},
};
const SIBLING_ITEM: any = {
  id: 'wh-2', itemType: 'warehouse', workspaceId: 'ws-1', displayName: 'Mart',
  state: { provisioning: { status: 'created', secondaryIds: { database: SIBLING_DB } } },
};

const cosmos = vi.hoisted(() => ({ byId: [] as any[], byWorkspace: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (spec: any) => ({
        fetchAll: async () => ({
          resources: String(spec?.query || '').includes('c.workspaceId')
            ? cosmos.byWorkspace
            : cosmos.byId,
        }),
      }),
    },
  }),
}));

/** The Scale role, what other items recorded, and what a request recorded. */
const owner = vi.hoisted(() => ({ scale: true, open: new Set<string>(), made: [] as string[] }));
vi.mock('@/lib/auth/dlz-gate', () => ({ denyIfNoDlzAccess: async () => (owner.scale ? null : Response.json({}, { status: 403 })) }));
vi.mock('@/lib/api/recorded-object-access', async (orig) => ({
  ...(await orig<object>()), mayUseRecordedObject: async (_s: unknown, ref: string, mode: string) => mode === 'read' && owner.open.has(ref),
}));
vi.mock('@/lib/azure/created-objects', async (orig) => ({
  ...(await orig<object>()), recordCreatedObject: async (item: { id: string }, ref: string) => { owner.made.push(`${item.id} ${ref}`); },
}));

const synapse = vi.hoisted(() => ({
  dedicatedTarget: vi.fn(() => ({
    server: 'syn-loom.sql.azuresynapse.net', database: 'dwhpool01', cacheKey: 'dedicated:syn-loom:dwhpool01',
  })),
  serverlessTarget: vi.fn(),
  executeQuery: vi.fn(async () => ({
    columns: ['name'], rows: [['x']], rowCount: 1, executionMs: 5,
    truncated: false, messages: [], recordsAffected: 1,
  })),
  executeQueryAsUser: vi.fn(async () => ({
    columns: [], rows: [], rowCount: 0, executionMs: 1, truncated: false, messages: [], recordsAffected: 0,
  })),
}));
vi.mock('@/lib/azure/synapse-sql-client', () => synapse);

const poolArm = vi.hoisted(() => ({
  getPoolState: vi.fn(async () => ({ state: 'Online', sku: 'DW100c' })),
  resumePool: vi.fn(),
}));
vi.mock('@/lib/azure/synapse-pool-arm', () => poolArm);

const scripting = vi.hoisted(() => ({
  enumerateSqlObjects: vi.fn(async () => ({ views: [], procedures: [], functions: [], warnings: [] })),
  scriptOutSqlObject: vi.fn(async () => ({ ok: true, script: 'CREATE VIEW …' })),
  asScriptObjectType: (v: unknown) => (v === 'view' ? 'view' : null),
  asScriptMode: (v: unknown) => (v === 'create' ? 'create' : null),
}));
vi.mock('@/lib/azure/sql-object-scripting', () => scripting);

const adls = vi.hoisted(() => ({
  KNOWN_CONTAINERS: ['bronze', 'silver', 'gold', 'landing'],
  listPaths: vi.fn(async () => [{ name: 'f.csv', isDirectory: false, size: 10 }]),
  getAccountName: vi.fn(() => 'stloomlake'),
  countParquetFiles: vi.fn(async () => ({ count: 3 })),
}));
vi.mock('@/lib/azure/adls-client', () => adls);

vi.mock('@/lib/azure/delta-history', async (importOriginal) => ({
  // The real path check: a copy here would not notice when the rule changes.
  cleanTablePath: (await importOriginal<typeof import('@/lib/azure/delta-history')>()).cleanTablePath,
  isKnownContainer: (c: string) => ['bronze', 'silver', 'gold', 'landing'].includes(c),
}));

// Which source a caller may load is tested in lib/api/__tests__/remaining-route-rules.test.ts.
vi.mock('@/lib/api/dq-access', () => ({ admitLakePath: async (_s: unknown, _c: string, path: string) => ({ at: { path } }) }));

vi.mock('@/lib/azure/databricks-client', () => ({
  databricksConfigGate: () => ({ missing: 'LOOM_DATABRICKS_HOST' }),
  listWarehouses: vi.fn(async () => []),
  executeStatement: vi.fn(async () => ({ columns: [], rows: [], executionMs: 1 })),
  getWarehouse: vi.fn(async () => ({ id: 'w', state: 'RUNNING' })),
}));

const rateLimit = vi.hoisted(() => ({ enforceRateLimit: vi.fn(async () => null as any) }));
vi.mock('@/lib/azure/rate-limiter', () => rateLimit);
vi.mock('@/lib/finops/query-run', () => ({ recordQueryRun: vi.fn(async () => undefined) }));
vi.mock('@/lib/azure/sql-access-mode', () => ({ resolveAccessMode: vi.fn(async () => 'service') }));
vi.mock('@/lib/azure/sql-user-token-store', () => ({ getUserSqlToken: vi.fn(async () => null) }));

import { resolveAccessMode } from '@/lib/azure/sql-access-mode';
import { getUserSqlToken } from '@/lib/azure/sql-user-token-store';
import { POST as whClonePOST } from '../clone/route';
import { GET as copyGET, POST as copyPOST } from '../copy-into/route';
import { POST as whQueryPOST } from '../query/route';
import { GET as whSchemaGET } from '../schema/route';
import { GET as whScriptGET } from '../script-out/route';
import { POST as dpClonePOST } from '../../../synapse-dedicated-sql-pool/[id]/clone/route';
import { POST as dpQueryPOST } from '../../../synapse-dedicated-sql-pool/[id]/query/route';

const whCtx = { params: Promise.resolve({ id: 'wh-1' }) } as any;
const dpCtx = { params: Promise.resolve({ id: 'dp-1' }) } as any;

function req(body: any = {}, query: Record<string, string> = {}) {
  const url = new URL('http://x/');
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return { url: url.toString(), nextUrl: url, json: async () => body } as any;
}

const CLONE_BODY = { sourceSchema: 'gold', sourceTable: 'fact_sales', targetSchema: 'dbo', targetTable: 'copy' };
const COPY_BODY = { targetSchema: 'dbo', targetTable: 'landing', container: 'bronze', sourcePath: 'a/b.csv' };

const WH_WRITE_GUARD = { workspaceId: null, itemId: 'wh-1', itemType: 'warehouse', notFound: 'warehouse not found' };
const DP_WRITE_GUARD = {
  workspaceId: null, itemId: 'dp-1', itemType: 'synapse-dedicated-sql-pool',
  notFound: 'dedicated SQL pool not found',
};

async function denyAll() {
  const { NextResponse } = await import('next/server');
  guard.authorizeItemWorkspace.mockResolvedValue(
    NextResponse.json({ ok: false, error: 'not found' }, { status: 404 }) as any,
  );
}

beforeEach(() => {
  Object.assign(owner, { scale: true, open: new Set(), made: [] });
  vi.clearAllMocks();
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  rateLimit.enforceRateLimit.mockResolvedValue(null as any);
  poolArm.getPoolState.mockResolvedValue({ state: 'Online', sku: 'DW100c' } as any);
  synapse.dedicatedTarget.mockReturnValue({
    server: 'syn-loom.sql.azuresynapse.net', database: POOL_DB, cacheKey: `dedicated:syn-loom:${POOL_DB}`,
  } as any);
  synapse.executeQuery.mockResolvedValue({
    columns: ['name'], rows: [[POOL_DB], [SIBLING_DB], [VICTIM_DB]], rowCount: 3, executionMs: 5,
    truncated: false, messages: [], recordsAffected: 1,
  } as any);
  scripting.scriptOutSqlObject.mockResolvedValue({ ok: true, script: 'CREATE VIEW …' } as any);
  cosmos.byId = [WH_ITEM, POOL_ITEM];
  cosmos.byWorkspace = [WH_ITEM, POOL_ITEM, SIBLING_ITEM];
});

// ── LAYER 1 — the caller is authorized against the item ─────────────────────

describe('layer 1 — a denied caller reaches no backend', () => {
  it('warehouse clone / copy-into (both verbs) / query / schema / script-out', async () => {
    await denyAll();
    expect((await whClonePOST(req(CLONE_BODY), whCtx)).status).toBe(404);
    expect((await copyGET(req({}, { container: 'bronze' }), whCtx)).status).toBe(404);
    expect((await copyPOST(req(COPY_BODY), whCtx)).status).toBe(404);
    expect((await whQueryPOST(req({ sql: 'SELECT 1' }), whCtx)).status).toBe(404);
    expect((await whSchemaGET(req(), whCtx)).status).toBe(404);
    expect((await whScriptGET(req({}, { schema: 'gold', name: 'v', type: 'view', mode: 'create' }), whCtx)).status).toBe(404);

    expect(synapse.executeQuery).not.toHaveBeenCalled();
    expect(scripting.scriptOutSqlObject).not.toHaveBeenCalled();
    expect(scripting.enumerateSqlObjects).not.toHaveBeenCalled();
    expect(adls.listPaths).not.toHaveBeenCalled();
  });

  it('dedicated-pool clone / query', async () => {
    await denyAll();
    expect((await dpClonePOST(req(CLONE_BODY), dpCtx)).status).toBe(404);
    expect((await dpQueryPOST(req({ sql: 'SELECT 1' }), dpCtx)).status).toBe(404);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
    expect(synapse.executeQueryAsUser).not.toHaveBeenCalled();
  });

  it('an id naming no item is refused, not fallen through to TDS', async () => {
    cosmos.byId = [];
    expect((await whClonePOST(req(CLONE_BODY), whCtx)).status).toBe(404);
    expect((await whQueryPOST(req({ sql: 'SELECT 1' }), whCtx)).status).toBe(404);
    expect((await dpClonePOST(req(CLONE_BODY), dpCtx)).status).toBe(404);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
  });
});

describe('layer 1 — write routes guard WRITE-scoped, read routes read-scoped', () => {
  it('clone / copy-into POST / query carry NO allowReadRoles key', async () => {
    await whClonePOST(req(CLONE_BODY), whCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, WH_WRITE_GUARD);

    vi.clearAllMocks();
    guard.authorizeItemWorkspace.mockResolvedValue(null as any);
    await copyPOST(req(COPY_BODY), whCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, WH_WRITE_GUARD);

    vi.clearAllMocks();
    guard.authorizeItemWorkspace.mockResolvedValue(null as any);
    await whQueryPOST(req({ sql: 'SELECT 1' }), whCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, WH_WRITE_GUARD);

    vi.clearAllMocks();
    guard.authorizeItemWorkspace.mockResolvedValue(null as any);
    await dpClonePOST(req(CLONE_BODY), dpCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, DP_WRITE_GUARD);

    vi.clearAllMocks();
    guard.authorizeItemWorkspace.mockResolvedValue(null as any);
    await dpQueryPOST(req({ sql: 'SELECT 1' }), dpCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, DP_WRITE_GUARD);
  });

  it('copy-into answers 400 to a source path it cannot use, and runs the one it can', async () => {
    for (const sourcePath of ['a/../b.csv', '..', 'a/`/b.csv', 'a\u0001b.csv']) {
      expect((await copyPOST(req({ ...COPY_BODY, sourcePath }), whCtx)).status, sourcePath).toBe(400);
    }
    expect(synapse.executeQuery).not.toHaveBeenCalled();
    expect((await copyPOST(req(COPY_BODY), whCtx)).status).toBe(200);
    expect(synapse.executeQuery).toHaveBeenCalledTimes(1);
  });

  it('schema / script-out / the copy-into source picker admit shared read roles', async () => {
    await whSchemaGET(req(), whCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, { ...WH_WRITE_GUARD, allowReadRoles: true });

    vi.clearAllMocks();
    guard.authorizeItemWorkspace.mockResolvedValue(null as any);
    await whScriptGET(req({}, { schema: 'gold', name: 'v', type: 'view', mode: 'create' }), whCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, { ...WH_WRITE_GUARD, allowReadRoles: true });

    vi.clearAllMocks();
    guard.authorizeItemWorkspace.mockResolvedValue(null as any);
    await copyGET(req({}, {}), whCtx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, { ...WH_WRITE_GUARD, allowReadRoles: true });
  });
});

// ── LAYER 2 — the `database` coordinate is bound to the item's workspace ────

describe('layer 2 — the cross-database re-point is bound', () => {
  it('warehouse query refuses a database outside the workspace — nothing runs', async () => {
    const res = await whQueryPOST(req({ sql: 'SELECT * FROM dbo.Secrets', database: VICTIM_DB }), whCtx);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/not bound to any item in this workspace/i);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
  });

  it('dedicated-pool query refuses it too — the sibling URL is not a way round', async () => {
    const res = await dpQueryPOST(req({ sql: 'SELECT 1', database: VICTIM_DB }), dpCtx);
    expect(res.status).toBe(403);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
    expect(synapse.executeQueryAsUser).not.toHaveBeenCalled();
  });

  it('refuses a syntactically invalid database name before any lookup', async () => {
    const res = await whQueryPOST(req({ sql: 'SELECT 1', database: 'a";DROP--' }), whCtx);
    expect(res.status).toBe(400);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
  });

  it('the schema picker offers exactly what the query route will admit', async () => {
    // `sys.databases` returns all three; only the two bound to ws-1 come back.
    const res = await whSchemaGET(req(), whCtx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.databases.sort()).toEqual([POOL_DB, SIBLING_DB].sort());
    expect(j.databases).not.toContain(VICTIM_DB);
  });
});

// ── The legitimate owner is NOT refused ─────────────────────────────────────

describe('a legitimate owner still succeeds', () => {
  it('clone runs the real CTAS on the pool', async () => {
    const res = await whClonePOST(req(CLONE_BODY), whCtx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.engine).toBe('synapse-dedicated');
    expect(j.sql).toMatch(/CREATE TABLE \[dbo\]\.\[copy\] WITH \( DISTRIBUTION = ROUND_ROBIN \) AS SELECT \* FROM \[gold\]\.\[fact_sales\]/);
    expect(synapse.executeQuery).toHaveBeenCalled();
  });

  it('dedicated-pool clone runs the real SELECT INTO', async () => {
    const res = await dpClonePOST(req(CLONE_BODY), dpCtx);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(synapse.executeQuery).toHaveBeenCalled();
  });

  it('copy-into runs the real COPY INTO and lists real storage paths', async () => {
    const g = await copyGET(req({}, { container: 'bronze', prefix: 'in' }), whCtx);
    expect(g.status).toBe(200);
    expect(adls.listPaths).toHaveBeenCalledWith('bronze', 'in', 200);

    const p = await copyPOST(req(COPY_BODY), whCtx);
    expect(p.status).toBe(200);
    expect((await p.json()).sql).toMatch(/^COPY INTO \[dbo\]\.\[landing\]/);
    expect(synapse.executeQuery).toHaveBeenCalled();
  });

  it('an EMPTY database (what the editor sends by default) still works', async () => {
    const res = await whQueryPOST(req({ sql: 'SELECT 1' }), whCtx);
    expect(res.status).toBe(200);
    expect((await res.json()).database).toBe(POOL_DB);
    expect(synapse.executeQuery).toHaveBeenCalled();
  });

  it('a database bound to a SIBLING item in the same workspace is admitted', async () => {
    const res = await whQueryPOST(req({ sql: 'SELECT 1', database: SIBLING_DB }), whCtx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.database).toBe(SIBLING_DB);
    // ...and the TDS connection really was re-pointed at it.
    expect(synapse.executeQuery.mock.calls[0][0]).toMatchObject({ database: SIBLING_DB });
  });

  it('script-out still returns a real object definition', async () => {
    const res = await whScriptGET(req({}, { schema: 'gold', name: 'v', type: 'view', mode: 'create' }), whCtx);
    expect(res.status).toBe(200);
    expect(scripting.scriptOutSqlObject).toHaveBeenCalled();
  });
});

// ── THE OUTER ERROR ENVELOPE — a regression this PR introduced and closed ───

describe('an error outside the query itself is still answered as JSON', () => {
  it('warehouse/query returns STRUCTURED json when dedicatedTarget() throws', async () => {
    synapse.dedicatedTarget.mockImplementation(() => {
      throw new Error('Missing env var: LOOM_SYNAPSE_DEDICATED_POOL');
    });
    const res = await whQueryPOST(req({ sql: 'SELECT 1' }), whCtx);
    expect(res.status).toBe(500);
    // Parseable — this is the whole point; an HTML body throws here.
    const j = await res.json();
    expect(j.ok).toBe(false);
    expect(typeof j.error).toBe('string');
  });

  it('warehouse/query returns STRUCTURED json when the rate limiter throws', async () => {
    rateLimit.enforceRateLimit.mockRejectedValue(new Error('redis unreachable'));
    const res = await whQueryPOST(req({ sql: 'SELECT 1' }), whCtx);
    expect(res.status).toBe(500);
    expect((await res.json()).ok).toBe(false);
  });

  it('dedicated-pool/query too (pre-existing gap, same failure mode)', async () => {
    synapse.dedicatedTarget.mockImplementation(() => {
      throw new Error('Missing env var: LOOM_SYNAPSE_DEDICATED_POOL');
    });
    const res = await dpQueryPOST(req({ sql: 'SELECT 1' }), dpCtx);
    expect(res.status).toBe(500);
    expect((await res.json()).ok).toBe(false);
  });

  it('the INNER catch is still the one that classifies a cancelled query', async () => {
    // Proves the outer envelope did not swallow the inner behaviour — the
    // failure mode of "just wrap everything in one try".
    synapse.executeQuery.mockRejectedValue(Object.assign(new Error('Query canceled'), { code: 'ECANCEL' }));
    const res = await whQueryPOST(req({ sql: 'SELECT 1' }), whCtx);
    expect(res.status).toBe(200);
    expect((await res.json()).canceled).toBe(true);
  });
});

// ── Inside the shared pool ──────────────────────────────────────────────────

const POOL_REFUSED = 'Running SQL on the shared pool needs the Scale role';
describe('SQL of the caller on the shared pool needs the Scale role', () => {
  const runs: [string, () => Promise<Response>][] = [
    ['warehouse query', () => whQueryPOST(req({ sql: 'SELECT * FROM gold.payroll' }), whCtx)],
    ['dedicated pool query', () => dpQueryPOST(req({ sql: 'SELECT * FROM gold.payroll' }), dpCtx)],
    ['copy-into', () => copyPOST(req(COPY_BODY), whCtx)],
    ['script-out', () => whScriptGET(req({}, { type: 'view', schema: 'gold', name: 'v', mode: 'create' }), whCtx)],
  ];
  it.each(runs)('%s', async (_name, run) => {
    owner.scale = false;
    owner.open.add('pool-table:[dwhpool01].[gold].[payroll]');
    const refused = await run();
    // Breaks when the check is gone (200, and the pool is called) or says something else.
    expect(refused.status).toBe(403);
    expect((await refused.json()).reason).toContain(POOL_REFUSED);
    expect([synapse.executeQuery.mock.calls.length, scripting.scriptOutSqlObject.mock.calls.length]).toEqual([0, 0]);
    owner.scale = true;
    expect((await run()).status).toBe(200);
    expect(synapse.executeQuery.mock.calls.length + scripting.scriptOutSqlObject.mock.calls.length).toBeGreaterThan(0);
  });
  it('a run as the signed-in user stays open, and does not continue as the Console', async () => {
    owner.scale = false;
    vi.mocked(resolveAccessMode).mockResolvedValue('user');
    // No token of the user: refused, never run with the Console identity.
    expect((await dpQueryPOST(req({ sql: 'SELECT 1' }), dpCtx)).status).toBeGreaterThanOrEqual(400);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
    expect(synapse.executeQueryAsUser).not.toHaveBeenCalled();
    vi.mocked(getUserSqlToken).mockResolvedValue('user-token' as never);
    expect((await dpQueryPOST(req({ sql: 'SELECT 1' }), dpCtx)).status).toBe(200);
    expect(synapse.executeQueryAsUser).toHaveBeenCalledTimes(1);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
    // The user's own run fails: the error is the answer.
    synapse.executeQueryAsUser.mockRejectedValueOnce(new Error('Login failed for user'));
    await dpQueryPOST(req({ sql: 'SELECT 1' }), dpCtx);
    expect(synapse.executeQuery).not.toHaveBeenCalled();
    vi.mocked(resolveAccessMode).mockResolvedValue('service');
    vi.mocked(getUserSqlToken).mockResolvedValue(null as never);
  });
});

describe.each([['wh-1', whClonePOST, whCtx], ['dp-1', dpClonePOST, dpCtx]] as const)('a clone of %s copies a recorded table', (id, post, ctx) => {
  const clone = (sourceSchema: string, sourceTable: string) => post(req({ sourceSchema, sourceTable, targetSchema: 'dbo', targetTable: 'Mine' }), ctx);
  beforeEach(() => { cosmos.byId = [WH_ITEM, POOL_ITEM].filter((i) => i.id === id); });
  it('needs an item that recorded the source, or the Scale role, and records the copy', async () => {
    owner.scale = false;
    // Breaking inputs: no check; names joined with a dot, so that two tables look the same.
    owner.open.add('pool-table:[dwhpool01].[gold.fact].[sales]');
    for (const [schema, table] of [['gold', 'payroll'], ['gold', 'fact.sales']]) {
      const refused = await clone(schema, table);
      expect({ status: refused.status, made: owner.made }).toEqual({ status: 403, made: [] });
      expect((await refused.json()).reason).toContain(`"${schema}.${table}"`);
    }
    expect(synapse.executeQuery).not.toHaveBeenCalled();
    owner.open.add('pool-table:[dwhpool01].[gold].[payroll]');
    const own = await clone('Gold', 'Payroll');
    expect({ status: own.status, made: owner.made }).toEqual({ status: 200, made: [`${id} pool-table:[dwhpool01].[dbo].[mine]`] });
    expect(synapse.executeQuery).toHaveBeenCalledTimes(1);
    owner.scale = true;
    expect((await clone('gold', 'other')).status).toBe(200);
  });
  it('a clone that fails records nothing', async () => {
    synapse.executeQuery.mockRejectedValueOnce(new Error('There is already an object named Mine'));
    expect((await clone('gold', 'x')).status).toBeGreaterThanOrEqual(500);
    expect(owner.made).toEqual([]);
  });
});

describe('the objects of the shared pool are listed for every warehouse', () => {
  it('names of every schema, with row counts', async () => {
    synapse.executeQuery.mockResolvedValue({
      columns: ['qualified', 'table_name', 'schema_name', 'row_count'],
      rows: [
        ['gold.fact_sales', 'fact_sales', 'gold', 42],
        ['tenantB_gold.payroll', 'payroll', 'tenantB_gold', 9_000_000],
      ],
      rowCount: 2, executionMs: 5, truncated: false, messages: [], recordsAffected: 0,
    } as any);
    const res = await whSchemaGET(req(), whCtx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(Object.keys(j.schemas)).toContain('tenantB_gold');
    expect(j.schemas.tenantB_gold).toEqual([{ table: 'payroll', rows: 9_000_000 }]);
  });
});
