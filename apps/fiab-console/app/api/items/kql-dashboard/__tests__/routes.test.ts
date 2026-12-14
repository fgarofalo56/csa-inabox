/**
 * Backend contract tests for the KQL Dashboard (Fabric Real-Time Dashboard
 * parity) routes:
 *
 *   GET  /api/items/kql-dashboard/[id]            read model (+ ?run=1 execute)
 *   PUT  /api/items/kql-dashboard/[id]            save model (tiles+sources+params)
 *   POST /api/items/kql-dashboard/[id]/run        run a transient builder model
 *   POST /api/items/kql-dashboard/[id]/param-values  query-based param values
 *
 * Real Kusto I/O is mocked at the kusto-client boundary; these tests pin the
 * route contract: auth gates, param/time substitution into the executed KQL,
 * tile→database binding, content-type behavior, and structured errors.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
vi.mock('@/lib/azure/kusto-client', async () => {
  const actual: any = await vi.importActual('@/lib/azure/kusto-client');
  return {
    ...actual,
    executeQuery: vi.fn(),
    loadKustoItem: vi.fn(),
    saveItemState: vi.fn(),
    defaultDatabase: vi.fn(() => 'loomdb-default'),
  };
});

// #5614: tiles may only name databases bound to the dashboard's workspace; the
// workspace's ADX-backed items are read through the Cosmos items container.
const cosmos = vi.hoisted(() => ({ siblings: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      // A by-id lookup (`@id`) returns only the item with that id; any other
      // query (the workspace listing) returns every sibling.
      query: (spec: any) => ({
        fetchAll: async () => {
          const idParam = (spec?.parameters || []).find((p: any) => p.name === '@id');
          return {
            resources: idParam
              ? cosmos.siblings.filter((x: any) => x.id === idParam.value)
              : cosmos.siblings,
          };
        },
      }),
    },
  }),
}));
// The caller is authorized on every referenced item unless a test says otherwise.
vi.mock('@/lib/auth/workspace-guard', () => ({ authorizeItemWorkspace: vi.fn(async () => null) }));

import { getSession } from '@/lib/auth/session';
import { executeQuery, loadKustoItem, saveItemState } from '@/lib/azure/kusto-client';
import { GET, PUT } from '../[id]/route';
import { POST as RUN } from '../[id]/run/route';
import { POST as PARAM_VALUES } from '../[id]/param-values/route';

const ctx = { params: Promise.resolve({ id: 'dash-1' }) };
const ctxNew = { params: Promise.resolve({ id: 'new' }) };

function getReq(qs = '') {
  return { nextUrl: new URL(`https://x/api/items/kql-dashboard/dash-1${qs}`) } as any;
}
function jsonReq(body: any) {
  return { json: async () => body } as any;
}

const RESULT = { columns: ['c'], columnTypes: ['long'], rows: [[1]], rowCount: 1, executionMs: 3, truncated: false };

beforeEach(() => {
  vi.resetAllMocks();
  (executeQuery as any).mockResolvedValue(RESULT);
  cosmos.siblings = [
    { id: 'k1', itemType: 'kql-database', workspaceId: 'w', displayName: 'A', state: { databaseName: 'db_a', provisioning: { status: 'created', secondaryIds: { database: 'db_a' } } } },
    { id: 'k2', itemType: 'kql-database', workspaceId: 'w', displayName: 'B', state: { databaseName: 'db_b', provisioning: { status: 'created', secondaryIds: { database: 'db_b' } } } },
  ];
});

describe('GET /api/items/kql-dashboard/[id]', () => {
  it('401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await GET(getReq(), ctx);
    expect(res.status).toBe(401);
  });

  it('404 when the item is missing', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue(null);
    const res = await GET(getReq(), ctx);
    expect(res.status).toBe(404);
  });

  it('returns the saved model without executing when run is absent', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({
      id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D',
      state: { tiles: [{ title: 'T', kql: 'print 1', viz: 'stat' }], dataSources: [{ id: 's', name: 'S', database: 'db1' }], parameters: [] },
    });
    const res = await GET(getReq(), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.tiles[0].title).toBe('T');
    // 'db1' is owned by no item of workspace 'w': a guided re-pick state (200,
    // not an error), and the raw name is not echoed back as a database.
    expect(j.dataSources[0]).toMatchObject({ id: 's', needsRepick: true, legacyDatabase: 'db1' });
    expect(j.dataSources[0].database).toBeUndefined();
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('?run=1 executes each tile with the time range substituted into the KQL', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({
      id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D',
      state: { tiles: [{ title: 'T', kql: 'T | where ts > _startTime', viz: 'timechart' }] },
    });
    const res = await GET(getReq('?run=1&time=last-7d'), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.tiles[0].result).toEqual({ ok: true, ...RESULT });
    const [, executedKql] = (executeQuery as any).mock.calls[0];
    expect(executedKql).toContain('ago(7d)');
  });

  it('?param.<var> override is substituted into the tile KQL', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({
      id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D',
      state: { tiles: [{ title: 'T', kql: 'T | where State == _state', viz: 'table' }],
        parameters: [{ variableName: '_state', type: 'freetext', dataType: 'string', value: '' }] },
    });
    const res = await GET(getReq('?run=1&param._state=Texas'), ctx);
    await res.json();
    const [, executedKql] = (executeQuery as any).mock.calls[0];
    // Params are bound safely via a `declare query_parameters(...)` prefix
    // (Kusto-native parameterization) rather than inlined into the predicate —
    // the value appears in the declare block, and the body still references the
    // variable token. This is safer than literal substitution (no injection).
    expect(executedKql).toMatch(/declare query_parameters\([^)]*_state:string = "Texas"/);
    expect(executedKql).toContain('State == _state');
  });

  it('binds a tile to the database of its data source ITEM (resolved server-side)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({
      id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D',
      state: {
        tiles: [{ title: 'T', kql: 'print 1', viz: 'table', dataSourceId: 'srcB' }],
        dataSources: [{ id: 'srcA', name: 'A', itemId: 'k1' }, { id: 'srcB', name: 'B', itemId: 'k2' }],
      },
    });
    await GET(getReq('?run=1'), ctx);
    const [db] = (executeQuery as any).mock.calls[0];
    // Breaks if the tile ran on k1's database (db_a) or the fallback.
    expect(db).toBe('db_b');
  });

  it('REFUSES a tile whose data source item is in ANOTHER workspace (nothing is executed)', async () => {
    cosmos.siblings.push({ id: 'kx', itemType: 'kql-database', workspaceId: 'other-ws', displayName: 'X', state: { databaseName: 'db_x', provisioning: { status: 'created', secondaryIds: { database: 'db_x' } } } });
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({
      id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D',
      state: {
        tiles: [{ title: 'T', kql: 'print 1', viz: 'table', dataSourceId: 'srcX' }],
        dataSources: [{ id: 'srcX', name: 'X', itemId: 'kx' }],
      },
    });
    const res = await GET(getReq('?run=1'), ctx);
    const body = await res.json();
    // Breaks if the workspace comparison is dropped: executeQuery would run on db_x.
    expect(executeQuery).not.toHaveBeenCalled();
    expect(body.tiles[0].error).toContain('"kx"');
    expect(body.tiles[0].error).toContain('different workspace');
    expect(body.tiles[0].error).not.toContain('db_x');
  });

  it('REFUSES a tile whose KQL names another database, even one in the workspace (nothing is executed)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({
      id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D',
      state: { tiles: [{ title: 'T', kql: "database('db_a').T | take 1", viz: 'table', dataSourceId: 'srcB' }],
        dataSources: [{ id: 'srcB', name: 'B', itemId: 'k2' }] },
    });
    const res = await GET(getReq('?run=1'), ctx);
    const body = await res.json();
    expect(executeQuery).not.toHaveBeenCalled();
    expect(body.tiles[0].error).toContain("database('db_a')");
  });
});

describe('PUT /api/items/kql-dashboard/[id]', () => {
  it('401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await PUT(jsonReq({ tiles: [] }), ctx);
    expect(res.status).toBe(401);
  });

  it('saves the full model (tiles + sources + params) to Cosmos', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} });
    (saveItemState as any).mockImplementation(async (_item: any, patch: any) => ({ state: patch }));
    const body = {
      tiles: [{ title: 'T', kql: 'print 1', viz: 'pie', w: 6, h: 3 }],
      dataSources: [{ id: 's', name: 'S', itemId: 'k1' }],
      parameters: [{ variableName: '_x', type: 'fixed', dataType: 'string', values: ['a', 'b'] }],
      baseQueries: [{ id: 'bq1', name: 'Filtered', kql: 'T | where x == 1' }],
      timeRange: 'last-1h',
    };
    const res = await PUT(jsonReq(body), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(saveItemState).toHaveBeenCalledTimes(1);
    const patch = (saveItemState as any).mock.calls[0][1];
    expect(patch.tiles[0].viz).toBe('pie');
    // The item id is persisted.
    expect(patch.dataSources[0].itemId).toBe('k1');
    expect(patch.parameters[0].variableName).toBe('_x');
    expect(patch.baseQueries[0]).toMatchObject({ id: 'bq1', name: 'Filtered', kql: 'T | where x == 1' });
    expect(patch.timeRange).toBe('last-1h');
    // The save response echoes the persisted base queries back to the client.
    expect(j.baseQueries[0].name).toBe('Filtered');
  });

  it('round-trips a tile drillthrough through PUT (persists and returns it)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} });
    (saveItemState as any).mockImplementation(async (_item: any, patch: any) => ({ state: patch }));
    const body = {
      tiles: [{ title: 'T', kql: 'print 1', viz: 'table', drillthrough: { column: 'State', paramName: '_state' } }],
    };
    const res = await PUT(jsonReq(body), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    const patch = (saveItemState as any).mock.calls[0][1];
    expect(patch.tiles[0].drillthrough).toEqual({ column: 'State', paramName: '_state' });
    expect(j.tiles[0].drillthrough).toEqual({ column: 'State', paramName: '_state' });
  });

  it('strips a partial (column-only) drillthrough on PUT', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} });
    (saveItemState as any).mockImplementation(async (_item: any, patch: any) => ({ state: patch }));
    const body = {
      tiles: [{ title: 'T', kql: 'print 1', viz: 'table', drillthrough: { column: 'State', paramName: '' } }],
    };
    await PUT(jsonReq(body), ctx);
    const patch = (saveItemState as any).mock.calls[0][1];
    expect(patch.tiles[0].drillthrough).toBeUndefined();
  });

  // U8 — pages + markdown text tiles + page-targeted drill-through persist
  // through the same PUT → sanitizeModel → Cosmos path.
  it('round-trips pages, tile pageIds, a markdown text tile, and a drillthrough targetPageId (U8)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} });
    (saveItemState as any).mockImplementation(async (_item: any, patch: any) => ({ state: patch }));
    const body = {
      pages: [{ id: 'p1', name: 'Overview' }, { id: 'p2', name: 'Detail' }],
      tiles: [
        { title: 'Q', kql: 'print 1', viz: 'table', pageId: 'p1', drillthrough: { column: 'State', paramName: '_state', targetPageId: 'p2' } },
        { title: 'Note', kql: '', viz: 'markdown', markdown: '## About this board', pageId: 'p2' },
      ],
    };
    const res = await PUT(jsonReq(body), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    const patch = (saveItemState as any).mock.calls[0][1];
    expect(patch.pages).toEqual([{ id: 'p1', name: 'Overview' }, { id: 'p2', name: 'Detail' }]);
    expect(patch.tiles).toHaveLength(2); // the markdown tile survives without KQL
    expect(patch.tiles[0].drillthrough).toMatchObject({ column: 'State', paramName: '_state', targetPageId: 'p2' });
    expect(patch.tiles[1]).toMatchObject({ viz: 'markdown', markdown: '## About this board', pageId: 'p2' });
    // Echoed back so the editor can confirm the persisted pages.
    expect(j.pages).toHaveLength(2);
  });

  // EventhouseEditor "New dashboard" ribbon (Fabric Eventhouse parity): after the
  // dashboard Cosmos item is created, the editor seeds a data source bound to the
  // eventhouse's current/default KQL database plus a starter tile referencing that
  // source. This pins the exact seed payload that wiring sends.
  it('seeds the eventhouse "New dashboard" data source + starter tile', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} });
    (saveItemState as any).mockImplementation(async (_item: any, patch: any) => ({ state: patch }));
    const dsId = 'ds-eh-1';
    const dbName = 'telemetrydb';
    const body = {
      tiles: [{
        title: 'Getting started',
        kql: `print Note="Dashboard wired to the '${dbName}' KQL database. Edit this tile to query your tables."`,
        viz: 'table',
        dataSourceId: dsId,
      }],
      dataSources: [{ id: dsId, name: dbName, itemId: 'eh-1' }],
      parameters: [],
      baseQueries: [],
      timeRange: 'last-24h',
    };
    const res = await PUT(jsonReq(body), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    const patch = (saveItemState as any).mock.calls[0][1];
    // Data source resolves to the eventhouse database.
    expect(patch.dataSources).toHaveLength(1);
    expect(patch.dataSources[0]).toMatchObject({ id: dsId, name: dbName, itemId: 'eh-1' });
    // Starter tile is bound to that data source and survives sanitization.
    expect(patch.tiles).toHaveLength(1);
    expect(patch.tiles[0].dataSourceId).toBe(dsId);
    expect(patch.tiles[0].viz).toBe('table');
    expect(patch.tiles[0].kql).toContain(dbName);
    expect(patch.timeRange).toBe('last-24h');
    // Echoed back so the editor can confirm the persisted seed.
    expect(j.dataSources[0].itemId).toBe('eh-1');
  });
});

describe('POST /api/items/kql-dashboard/[id]/run', () => {
  beforeEach(() => { (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} }); });
  it('401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await RUN(jsonReq({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table' }] }), ctx);
    expect(res.status).toBe(401);
  });

  it('400 when there are no tiles', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    const res = await RUN(jsonReq({ tiles: [] }), ctx);
    expect(res.status).toBe(400);
  });

  it('runs a transient (unsaved /new) model without a Cosmos record', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    const body = {
      tiles: [{ title: 'T', kql: 'T | where ts > _startTime and State == _s', viz: 'column' }],
      parameters: [{ variableName: '_s', type: 'freetext', dataType: 'string', value: 'CA' }],
      timeRange: 'last-1h',
    };
    const res = await RUN(jsonReq(body), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.tiles[0].result).toEqual({ ok: true, ...RESULT });
    // #5614g: an unsaved /new dashboard has no workspace and is refused (see workspace-db-5614g); this runs a saved one.
    const [, executedKql] = (executeQuery as any).mock.calls[0];
    // Synthetic time tokens (_startTime) are text-substituted; named params
    // (_s) are bound via a `declare query_parameters(...)` prefix and the body
    // keeps the variable token (safer than literal inlining).
    expect(executedKql).toContain('ago(1h)');
    expect(executedKql).toMatch(/declare query_parameters\([^)]*_s:string = "CA"/);
    expect(executedKql).toContain('State == _s');
  });

  it('returns a per-tile error instead of failing the whole run', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (executeQuery as any).mockRejectedValueOnce(new Error('Semantic error: bad column'));
    const res = await RUN(jsonReq({ tiles: [{ title: 'Bad', kql: 'print x', viz: 'table' }] }), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.tiles[0].error).toContain('Semantic error');
    expect(j.tiles[0].result).toBeUndefined();
  });

  // U8 — text (markdown) tiles NEVER execute against ADX: the run route
  // returns them unchanged while every query tile still runs for real.
  it('skips executing markdown text tiles but still runs query tiles (U8)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    const body = {
      tiles: [
        { title: 'Note', kql: '', viz: 'markdown', markdown: '## Section' },
        { title: 'Q', kql: 'print 1', viz: 'table' },
      ],
    };
    const res = await RUN(jsonReq(body), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    // Only the query tile hit the cluster.
    expect(executeQuery).toHaveBeenCalledTimes(1);
    expect(j.tiles[0]).toMatchObject({ viz: 'markdown', markdown: '## Section' });
    expect(j.tiles[0].result).toBeUndefined();
    expect(j.tiles[0].error).toBeUndefined();
    expect(j.tiles[1].result).toEqual({ ok: true, ...RESULT });
  });

  it('inlines a $baseQuery() reference into the executed tile KQL', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    const body = {
      tiles: [{ title: 'T', kql: `$baseQuery('Filtered') | where ts > _startTime | count`, viz: 'stat' }],
      baseQueries: [{ id: 'bq1', name: 'Filtered', kql: 'StormEvents | where State == "Texas"' }],
      timeRange: 'last-1h',
    };
    const res = await RUN(jsonReq(body), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    const [, executedKql] = (executeQuery as any).mock.calls[0];
    expect(executedKql).toContain('(StormEvents | where State == "Texas")');
    expect(executedKql).toContain('ago(1h)');
    expect(executedKql).not.toContain('$baseQuery');
  });
});

describe('POST /api/items/kql-dashboard/[id]/param-values', () => {
  beforeEach(() => { (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} }); });
  it('401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await PARAM_VALUES(jsonReq({ query: 'T | distinct x' }), ctx);
    expect(res.status).toBe(401);
  });

  it('400 when query missing', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    const res = await PARAM_VALUES(jsonReq({}), ctx);
    expect(res.status).toBe(400);
  });

  it('returns distinct first-column values from the real query', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (executeQuery as any).mockResolvedValue({ columns: ['State'], rows: [['CA'], ['TX'], ['CA']], rowCount: 3, executionMs: 2, truncated: false, columnTypes: ['string'] });
    const res = await PARAM_VALUES(jsonReq({ query: 'StormEvents | distinct State' }), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.values).toEqual(['CA', 'TX']);
  });

  it('502 with structured error when the param query throws', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
    (executeQuery as any).mockRejectedValue(new Error('boom'));
    const res = await PARAM_VALUES(jsonReq({ query: 'bad' }), ctx);
    expect(res.status).toBe(502);
    const j = await res.json();
    expect(j.ok).toBe(false);
    expect(j.error).toContain('boom');
  });
});
