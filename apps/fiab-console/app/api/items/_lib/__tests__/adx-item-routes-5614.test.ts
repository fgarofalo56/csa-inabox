/**
 * #5614 B1 / B2 / fold-in 1 - every route that runs KQL resolves the ITEM's own
 * database, never a caller-named one, and refuses KQL text that names another.
 *
 * ADX is replaced at the `kusto-client` boundary by spies; the REAL routes, the
 * REAL guards (`guardAdxItemRequest`, `scopeAdxDatabase`) and the REAL text
 * guard run. `authorizeItemWorkspace` is the one mocked decision: it is the
 * owner / admin / ACL ladder, tested on its own elsewhere.
 *
 * What breaks each assertion is named per `.claude/rules/assertion-design.md`:
 * the generic check is "NO kusto call ever carries a database other than the
 * item's own" (`foreignCalls`), paired with "the item's own database WAS used".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({ getSession: () => SESSION, tenantScopeId: () => 'tid-1' }));

const guard = vi.hoisted(() => ({ authorizeItemWorkspace: vi.fn(async () => null as any) }));
vi.mock('@/lib/auth/workspace-guard', () => guard);
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
vi.mock('@/lib/azure/capacity-guardrails', () => ({ enforceAdmissionControl: async () => null }));
vi.mock('@/lib/finops/query-run', () => ({ recordQueryRun: vi.fn() }));
vi.mock('@/lib/azure/user-pool-registry', () => ({ resolveUserRead: vi.fn() }));

const RESULT = vi.hoisted(() => ({ columns: ['c'], columnTypes: ['long'], rows: [[1]], rowCount: 1, executionMs: 1, truncated: false }));
const kusto = vi.hoisted(() => ({ spies: {} as Record<string, any> }));
vi.mock('@/lib/azure/kusto-client', async (orig) => {
  const real = await orig<typeof import('@/lib/azure/kusto-client')>();
  const mk = (name: string, value: unknown) => (kusto.spies[name] = vi.fn(async () => value));
  return {
    ...real,
    kustoConfigGate: () => null,
    laConfigGate: () => null,
    defaultDatabase: () => 'loomdb_default',
    executeQuery: mk('executeQuery', RESULT),
    executeQueryCached: mk('executeQueryCached', RESULT),
    executeMgmtCommand: mk('executeMgmtCommand', RESULT),
    listTables: mk('listTables', [{ name: 'T' }]),
    listDatabases: mk('listDatabases', [{ name: 'loomws_ws_B' }, { name: 'loomdb_default' }]),
    getTableSchema: mk('getTableSchema', { OrderedColumns: [] }),
    saveItemState: vi.fn(),
  };
});

const cosmos = vi.hoisted(() => ({ byId: [] as any[], byWorkspace: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (spec: any) => ({
        fetchAll: async () => ({
          resources: String(spec?.query || '').includes('c.workspaceId') ? cosmos.byWorkspace : cosmos.byId,
        }),
      }),
    },
  }),
}));

import { POST as QUERYSET_RUN } from '../../kql-queryset/[id]/run/route';
import { POST as TILE_QUERY } from '../../dashboard/[id]/tile-query/route';
import { POST as TWIN_QUERY } from '../../digital-twin/[id]/query/route';
import { POST as TWIN_MATERIALIZE } from '../../digital-twin/[id]/materialize/route';
import { POST as TWIN_TIMESERIES } from '../../digital-twin/[id]/time-series/route';
import { GET as TWIN_SOURCE_SCHEMA } from '../../digital-twin/[id]/source-schema/route';
import { GET as ACTIVATOR_ADX_SOURCE } from '../../activator/[id]/adx-source/route';
import { POST as KQL_DB_QUERY } from '../../kql-database/[id]/query/route';
import { resolveItemDatabase, scopeAdxDatabase } from '../adx-item-scope';

import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';
const WS_A = 'ws-A';
const DB_A = 'loomws_ws_A';
const DB_B = 'loomws_ws_B';
const MONITOR = 'loomdb_workspace_monitor';

const TWIN_STATE = {
  entities: [{
    apiName: 'Pump', keyProperty: 'id',
    properties: [{ apiName: 'id', type: 'string' }, { apiName: 'temp', type: 'double' }],
    mapping: { kind: 'adx', sourceTable: 'Src', timestampColumn: 'ts', keyColumns: ['id'] },
  }],
  relationships: [],
};

function req(body: unknown, qs = ''): NextRequest {
  return {
    json: async () => body,
    headers: new Headers(),
    nextUrl: new URL(`http://x/api${qs}`),
  } as unknown as NextRequest;
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as any;
const item = (id: string, itemType: string, state: Record<string, unknown>): any =>
  ({ id, itemType, workspaceId: WS_A, displayName: `Item ${id}`, state });

/** Every database name any kusto-client spy was called with. */
function usedDatabases(): string[] {
  return Object.values(kusto.spies).flatMap((s: any) => s.mock.calls.map((c: unknown[]) => String(c[0])));
}
const foreignCalls = () => usedDatabases().filter((d) => d !== DB_A);

interface RouteCase {
  name: string;
  itemType: string;
  state: Record<string, unknown>;
  call: (id: string, database: string | undefined) => Promise<Response>;
}
const CASES: RouteCase[] = [
  {
    name: 'kql-queryset/[id]/run', itemType: 'kql-queryset', state: { kqlDatabase: DB_A },
    call: (id, database) => QUERYSET_RUN(req({ kql: 'T | take 1', database }), ctx(id)),
  },
  {
    name: 'dashboard/[id]/tile-query', itemType: 'dashboard', state: { kqlDatabase: DB_A },
    call: (id, database) => TILE_QUERY(req({ kind: 'kusto', query: 'T | take 1', database }), ctx(id)),
  },
  {
    name: 'digital-twin/[id]/query', itemType: 'digital-twin', state: { ...TWIN_STATE, kqlDatabase: DB_A },
    call: (id, database) => TWIN_QUERY(req({ pattern: '(a)-[e]->(b)', database }), ctx(id)),
  },
  {
    name: 'digital-twin/[id]/materialize', itemType: 'digital-twin', state: { ...TWIN_STATE, kqlDatabase: DB_A },
    call: (id, database) => TWIN_MATERIALIZE(req({ database }), ctx(id)),
  },
  {
    name: 'digital-twin/[id]/time-series', itemType: 'digital-twin', state: { ...TWIN_STATE, kqlDatabase: DB_A },
    call: (id, database) => TWIN_TIMESERIES(req({ entity: 'Pump', property: 'temp', database }), ctx(id)),
  },
  {
    name: 'digital-twin/[id]/source-schema', itemType: 'digital-twin', state: { ...TWIN_STATE, kqlDatabase: DB_A },
    call: (id, database) => TWIN_SOURCE_SCHEMA(req({}, database ? `?database=${database}` : `?database=${DB_A}`), ctx(id)),
  },
  {
    name: 'activator/[id]/adx-source', itemType: 'activator', state: { kqlDatabase: DB_A },
    call: (id, database) => ACTIVATOR_ADX_SOURCE(req({}, database ? `?database=${database}` : `?database=${DB_A}`), ctx(id)),
  },
  {
    name: 'kql-database/[id]/query', itemType: 'kql-database', state: { kqlDatabase: DB_A },
    call: (id, database) => KQL_DB_QUERY(req({ kql: 'T | take 1', db: database }), ctx(id)),
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  cosmos.byId = [];
  cosmos.byWorkspace = [];
});

describe('B1 - a caller-named database never reaches ADX', () => {
  it.each(CASES)('$name: body/query database loomws_ws_B is refused; nothing runs against it', async (c) => {
    const it_ = item('i1', c.itemType, c.state);
    cosmos.byId = [it_];
    cosmos.byWorkspace = [it_];
    const res = await c.call('i1', DB_B);
    // Breaks if the route passes the requested name through (executeQuery(DB_B, ...)).
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(String(body.error)).toContain(DB_B);
    expect(foreignCalls()).toEqual([]);
  });

  it.each(CASES)('$name: with no database named, the ITEM\'s own database is used (positive control)', async (c) => {
    const it_ = item('i1', c.itemType, c.state);
    cosmos.byId = [it_];
    cosmos.byWorkspace = [it_];
    const res = await c.call('i1', undefined);
    // Breaks if the route refuses everything or falls back to the default database.
    expect(res.status).toBeLessThan(500);
    expect(usedDatabases()).toContain(DB_A);
    expect(foreignCalls()).toEqual([]);
  });

  it.each(CASES)('$name: a caller who is not authorized on the item is refused and nothing runs', async (c) => {
    const it_ = item('i1', c.itemType, c.state);
    cosmos.byId = [it_];
    cosmos.byWorkspace = [it_];
    guard.authorizeItemWorkspace.mockResolvedValue(NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 }) as any);
    const res = await c.call('i1', undefined);
    // Breaks if the route stops authorizing against the item: a session alone would reach ADX.
    expect(res.status).toBe(403);
    expect(usedDatabases()).toEqual([]);
  });
});

describe('B1 - lists are scoped to the workspace, not the cluster', () => {
  it('twin source-schema and activator adx-source list only the workspace\'s own databases, never workspace B\'s', async () => {
    const own = item('i1', 'activator', { kqlDatabase: DB_A });
    cosmos.byId = [own];
    cosmos.byWorkspace = [own, item('k1', 'kql-database', { kqlDatabase: 'Legacy_Own' })];
    const res = await ACTIVATOR_ADX_SOURCE(req({}), ctx('i1'));
    const body = await res.json();
    const names = body.databases.map((d: { name: string }) => d.name);
    // Breaks if the route falls back to listDatabases() (which here returns loomws_ws_B).
    expect(names).not.toContain(DB_B);
    // A sibling's database ('Legacy_Own') is NOT offered: the database is the item's own.
    expect(names).toEqual([DB_A]);
    expect(kusto.spies.listDatabases).not.toHaveBeenCalled();

    const twin = item('t1', 'digital-twin', { ...TWIN_STATE, kqlDatabase: DB_A });
    cosmos.byId = [twin];
    cosmos.byWorkspace = [twin];
    const t = await (await TWIN_SOURCE_SCHEMA(req({}), ctx('t1'))).json();
    expect(t.databases.map((d: { name: string }) => d.name)).not.toContain(DB_B);
    expect(t.databases.map((d: { name: string }) => d.name)).toContain(DB_A);
  });

  it('an unsaved activator (id "new") has no workspace to scope to and is refused with a true message', async () => {
    const res = await ACTIVATOR_ADX_SOURCE(req({}), ctx('new'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Save the activator first/);
    expect(usedDatabases()).toEqual([]);
  });
});

describe('B2 - management commands naming another database are refused on the query route', () => {
  const run = async (kql: string) => {
    const it_ = item('i1', 'kql-database', { kqlDatabase: DB_A });
    cosmos.byId = [it_];
    cosmos.byWorkspace = [it_];
    return KQL_DB_QUERY(req({ kql }), ctx('i1'));
  };

  it.each([
    `.alter database ${DB_B} policy retention softdelete = 1d`,
    `.show database ${DB_B} schema`,
    '.show databases',
    `.alter-merge database ['${DB_B}'] policy caching hot = 1d`,
    '.show cluster',
    `database('${DB_B}').Orders | take 1`,
  ])('%s -> 403, ADX never called', async (kql) => {
    const res = await run(kql);
    // Breaks if the management arm of the guard (or the database() arm) is removed.
    expect(res.status).toBe(403);
    expect(kusto.spies.executeMgmtCommand).not.toHaveBeenCalled();
    expect(kusto.spies.executeQueryCached).not.toHaveBeenCalled();
  });

  it('a command on the item\'s OWN database passes (positive control)', async () => {
    const res = await run(`.alter database ${DB_A} policy retention softdelete = 30d`);
    expect(res.status).toBe(200);
    expect(kusto.spies.executeMgmtCommand.mock.calls[0][0]).toBe(DB_A);
  });
});

describe('fold-in 1 - user-writable state never moves the resolved database to a platform or foreign one', () => {
  const RECEIPT = { status: 'created', secondaryIds: { database: DB_A } };

  it.each([
    ['state.database', { database: MONITOR }],
    ['state.databaseName', { databaseName: MONITOR }],
    ['state.kqlDatabase', { kqlDatabase: MONITOR }],
  ])('PATCHing %s to the workspace-monitor database does not change an item that has a receipt', (_k, patch) => {
    const before = resolveItemDatabase({ workspaceId: WS_A, state: { provisioning: RECEIPT } });
    const after = resolveItemDatabase({ workspaceId: WS_A, state: { provisioning: RECEIPT, ...patch } });
    // Breaks if a user-writable key outranks the server-owned receipt.
    expect(before).toBe(DB_A);
    expect(after).toBe(DB_A);
  });

  it('with no receipt, a platform database named in state is skipped (the item resolves its own workspace database, never the monitor or the platform default)', () => {
    expect(resolveItemDatabase({ workspaceId: WS_A, state: { database: MONITOR } })).toBe(workspaceDatabaseName(WS_A));
    expect(resolveItemDatabase({ workspaceId: WS_A, state: { database: 'loomdb_default' } })).toBe(workspaceDatabaseName(WS_A));
    // Positive control: a database the server recorded (`adxCreatedDatabases`) still resolves.
    expect(resolveItemDatabase({ workspaceId: WS_A, state: { database: 'Legacy_Own', adxCreatedDatabases: ['Legacy_Own'] } })).toBe('Legacy_Own');
  });

  it('a request that NAMES the monitor database is refused by the scope check, even when a sibling declared it', async () => {
    const a = item('a', 'kql-database', { kqlDatabase: DB_A });
    const sib = item('s', 'kql-dashboard', { database: MONITOR });
    cosmos.byWorkspace = [a, sib];
    const r = await scopeAdxDatabase(a, MONITOR);
    // Breaks if a platform database can enter the scope through a sibling's writable state.
    expect(r.ok).toBe(false);
    expect((await scopeAdxDatabase(a, DB_A)).ok).toBe(true);
  });
});
