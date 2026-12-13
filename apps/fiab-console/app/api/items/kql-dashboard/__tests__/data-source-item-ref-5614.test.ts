/**
 * #5614 item 6c - KQL data sources are referenced by ITEM ID, authorized and
 * resolved server-side. Surfaces covered here: Real-Time Dashboard run /
 * param-values / GET (stored + legacy content).
 *
 * Every assertion names the input that breaks it:
 *   (a) tile -> sibling item S, caller authorized      : runs on S's database
 *       (breaks if the id were ignored -> fallback db, or resolved to the wrong item)
 *   (b) same reference, caller NOT authorized          : 403 naming the id, 0 Kusto calls
 *       (breaks if the per-item authorization call is dropped)
 *   (c) body names a raw database (workspace db of another workspace, a
 *       sibling's dedicated db, a plain name)           : 400, 0 Kusto calls
 *       (breaks if a body-named database is honoured again)
 *   (d) legacy stored name, unique authorized owner    : mapped to the item id
 *       zero / ambiguous / unauthorized owner          : needsRepick (200, guided), 0 Kusto calls
 *   (f) item in ANOTHER workspace                      : 403 "different workspace", 0 Kusto calls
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
    resolveDatabase: vi.fn(() => 'loomdb-default'),
    defaultDatabase: vi.fn(() => 'loomdb-default'),
  };
});

const cosmos = vi.hoisted(() => ({ items: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (spec: any) => ({
        fetchAll: async () => {
          const param = (n: string) => (spec?.parameters || []).find((p: any) => p.name === n)?.value;
          // by id, or the workspace listing (`@w`) - like Cosmos, only that workspace's items.
          return {
            resources: cosmos.items.filter((x) =>
              (param('@id') === undefined || x.id === param('@id'))
              && (param('@w') === undefined || x.workspaceId === param('@w'))),
          };
        },
      }),
    },
  }),
}));

const guard = vi.hoisted(() => ({
  authorizeItemWorkspace: vi.fn(async () => null as any),
  authorizeWorkspace: vi.fn(async () => null as any),
}));
vi.mock('@/lib/auth/workspace-guard', () => guard);

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { executeQuery, loadKustoItem, saveItemState } from '@/lib/azure/kusto-client';
import { GET, PUT } from '../[id]/route';
import { POST as RUN } from '../[id]/run/route';
import { POST as PARAM_VALUES } from '../[id]/param-values/route';

const ctx = { params: Promise.resolve({ id: 'dash-1' }) };
const ctxNew = { params: Promise.resolve({ id: 'new' }) };
const getReq = (qs = '') => ({ nextUrl: new URL(`https://x/api/items/kql-dashboard/dash-1${qs}`) }) as any;
const jsonReq = (body: any) => ({ json: async () => body }) as any;
const RESULT = { columns: ['c'], columnTypes: ['long'], rows: [[1]], rowCount: 1, executionMs: 3, truncated: false };

const kql = (id: string, ws: string, db: string, name = id) => ({
  id, itemType: 'kql-database', workspaceId: ws, displayName: name,
  state: { databaseName: db, provisioning: { status: 'created', secondaryIds: { database: db } } },
});
const DASH = { id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D' };

/** The caller is denied on kql-database items only (the dashboard itself stays allowed). */
function denyKqlItems() {
  guard.authorizeItemWorkspace.mockImplementation((async (_s: any, o: any) =>
    (o.itemType === 'kql-database' ? NextResponse.json({ ok: false }, { status: 404 }) : null)) as any);
}

beforeEach(() => {
  vi.resetAllMocks();
  (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
  (executeQuery as any).mockResolvedValue(RESULT);
  (loadKustoItem as any).mockResolvedValue({ ...DASH, state: {} });
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  guard.authorizeWorkspace.mockResolvedValue(null as any);
  cosmos.items = [
    kql('k1', 'w', 'db_a', 'Alpha'),
    kql('k2', 'w', 'loomdb_dedicated_b', 'Beta'),
    kql('kx', 'other-ws', 'loomdb_other', 'Elsewhere'),
  ];
});

const RUN_BODY = (itemId: string) => ({
  tiles: [{ title: 'T', kql: 'print 1', viz: 'table', dataSourceId: 's' }],
  dataSources: [{ id: 's', name: 'S', itemId }],
});

describe('(a) an authorized sibling item reference resolves server-side', () => {
  it('run: the tile executes on the referenced item\'s database, not the fallback or another item\'s', async () => {
    const res = await RUN(jsonReq(RUN_BODY('k2')), ctx);
    const j = await res.json();
    expect(res.status).toBe(200);
    expect((executeQuery as any).mock.calls[0][0]).toBe('loomdb_dedicated_b');
    expect(j.tiles[0].resolvedDatabase).toBe('loomdb_dedicated_b');
    // The authorization question was asked about THAT item (breaks if it is skipped).
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ itemId: 'k2', itemType: 'kql-database', workspaceId: 'w' }),
    );
  });

  it('param-values: a query parameter runs on the referenced item\'s database', async () => {
    const res = await PARAM_VALUES(jsonReq({ query: 'T | distinct x', dataSourceId: 's', dataSources: RUN_BODY('k1').dataSources }), ctx);
    expect(res.status).toBe(200);
    expect((executeQuery as any).mock.calls[0][0]).toBe('db_a');
  });

  it('an unsaved dashboard may reference an item the caller is authorized on', async () => {
    const res = await RUN(jsonReq(RUN_BODY('k1')), ctxNew);
    expect(res.status).toBe(200);
    expect((executeQuery as any).mock.calls[0][0]).toBe('db_a');
  });
});

describe('(b) a caller NOT authorized on the referenced item', () => {
  it('run: 403 naming the item id, 0 Kusto calls, and the database name is not disclosed', async () => {
    denyKqlItems();
    const res = await RUN(jsonReq(RUN_BODY('k2')), ctx);
    expect(res.status).toBe(403);
    const err = (await res.json()).error as string;
    expect(err).toContain('"k2"');
    expect(err).not.toContain('loomdb_dedicated_b');
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('param-values: 403, 0 Kusto calls', async () => {
    denyKqlItems();
    const res = await PARAM_VALUES(jsonReq({ query: 'T | distinct x', dataSourceId: 's', dataSources: RUN_BODY('k2').dataSources }), ctx);
    expect(res.status).toBe(403);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('a referenced item that does not exist is a 404 naming the id, never the default database', async () => {
    const res = await RUN(jsonReq(RUN_BODY('nope-1')), ctx);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain('"nope-1"');
    expect(executeQuery).not.toHaveBeenCalled();
  });
});

describe('(c) a raw database NAME in a request is never a data source', () => {
  const NAMES = ['loomws_someotherworkspace', 'loomdb_dedicated_b', 'loomdb_x'];
  it.each(NAMES)('run: a data source naming %s is refused (400), 0 Kusto calls', async (name) => {
    const res = await RUN(jsonReq({
      tiles: [{ title: 'T', kql: 'print 1', viz: 'table', dataSourceId: 's' }],
      dataSources: [{ id: 's', name: 'S', database: name }],
    }), ctx);
    // Breaks if a body-named database is honoured: 200 and executeQuery(name, ...).
    // 'loomdb_dedicated_b' is a REAL sibling database the caller is authorized
    // on - it is refused because it is a NAME, not because nobody may read it.
    expect(res.status).toBe(400);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('run: a tile-level database override is refused (400), 0 Kusto calls', async () => {
    const res = await RUN(jsonReq({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'loomdb_x' }] }), ctx);
    expect(res.status).toBe(400);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('run: the response does not echo the refused database name', async () => {
    const res = await RUN(jsonReq({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'loomws_secretname' }] }), ctx);
    expect(JSON.stringify(await res.json())).not.toContain('loomws_secretname');
  });

  it('param-values: a body-level database is refused (400), 0 Kusto calls', async () => {
    const res = await PARAM_VALUES(jsonReq({ query: 'T | distinct x', database: 'loomdb_dedicated_b' }), ctx);
    expect(res.status).toBe(400);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('positive pair: the same board referencing the item by id still runs', async () => {
    const res = await RUN(jsonReq(RUN_BODY('k2')), ctx);
    expect(res.status).toBe(200);
  });
});

describe('(f) a cross-workspace item reference is refused', () => {
  it('run: 403 "different workspace" naming the id, 0 Kusto calls', async () => {
    const res = await RUN(jsonReq(RUN_BODY('kx')), ctx);
    // Breaks if the workspace comparison is dropped: 200 on loomdb_other.
    expect(res.status).toBe(403);
    const err = (await res.json()).error as string;
    expect(err).toMatch(/different workspace/i);
    expect(err).toContain('"kx"');
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('repo has no cross-workspace sharing model for ADX data sources: the refusal holds even when authorized on the other workspace', async () => {
    guard.authorizeItemWorkspace.mockResolvedValue(null as any); // authorized on kx's workspace
    const res = await PARAM_VALUES(jsonReq({ query: 'T | distinct x', dataSourceId: 's', dataSources: RUN_BODY('kx').dataSources }), ctx);
    expect(res.status).toBe(403);
    expect(executeQuery).not.toHaveBeenCalled();
  });
});

describe('(d) legacy saved content that stored a database NAME', () => {
  const legacyDash = (state: any) => (loadKustoItem as any).mockResolvedValue({ ...DASH, state });

  it('a name with a unique authorized same-workspace owner is mapped to the item id and runs there', async () => {
    legacyDash({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'loomdb_dedicated_b' }] });
    const res = await GET(getReq('?run=1'), ctx);
    const j = await res.json();
    expect(res.status).toBe(200);
    // The item id is what the next save persists; the raw name is gone.
    expect(j.dataSources).toEqual([expect.objectContaining({ itemId: 'k2', name: 'Beta' })]);
    expect(j.tiles[0].dataSourceId).toBe(j.dataSources[0].id);
    expect(j.tiles[0].database).toBeUndefined();
    expect((executeQuery as any).mock.calls[0][0]).toBe('loomdb_dedicated_b');
  });

  it('a stored data-source name is mapped the same way', async () => {
    legacyDash({
      tiles: [{ title: 'T', kql: 'print 1', viz: 'table', dataSourceId: 's' }],
      dataSources: [{ id: 's', name: 'Mine', database: 'db_a' }],
    });
    const j = await (await GET(getReq(), ctx)).json();
    expect(j.dataSources[0]).toMatchObject({ id: 's', name: 'Mine', itemId: 'k1' });
    expect(j.dataSources[0].database).toBeUndefined();
  });

  it('zero owners: a guided re-pick state (200, needsRepick) - not an error, nothing executed', async () => {
    legacyDash({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'db_nobody_owns' }] });
    const res = await GET(getReq('?run=1'), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.dataSources[0]).toMatchObject({ needsRepick: true, legacyDatabase: 'db_nobody_owns' });
    expect(j.dataSources[0].itemId).toBeUndefined();
    expect(j.tiles[0].needsRepick).toBe(true);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('ambiguous owners: two items own the database -> needsRepick, never an arbitrary pick', async () => {
    cosmos.items.push(kql('k3', 'w', 'loomdb_dedicated_b', 'Gamma'));
    legacyDash({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'loomdb_dedicated_b' }] });
    const res = await GET(getReq('?run=1'), ctx);
    const j = await res.json();
    expect(res.status).toBe(200);
    // Breaks if the mapper picks the first owner: itemId would be set and Kusto called.
    expect(j.dataSources[0].needsRepick).toBe(true);
    expect(j.dataSources[0].itemId).toBeUndefined();
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('a unique owner the caller is NOT authorized on -> needsRepick, nothing executed', async () => {
    denyKqlItems();
    legacyDash({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'loomdb_dedicated_b' }] });
    const res = await GET(getReq('?run=1'), ctx);
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(j.dataSources[0].needsRepick).toBe(true);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('an owner in ANOTHER workspace is never mapped', async () => {
    legacyDash({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'loomdb_other' }] });
    const j = await (await GET(getReq('?run=1'), ctx)).json();
    expect(j.dataSources[0].needsRepick).toBe(true);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('a tile that named the dashboard\'s own database simply uses the default again', async () => {
    legacyDash({ tiles: [{ title: 'T', kql: 'print 1', viz: 'table', database: 'db_a' }] });
    const j = await (await GET(getReq('?run=1'), ctx)).json();
    expect(j.dataSources).toEqual([]);
    expect(j.tiles[0].database).toBeUndefined();
    // The fallback is the dashboard's resolved database (first provisioned sibling: db_a).
    expect((executeQuery as any).mock.calls[0][0]).toBe('db_a');
  });
});

describe('GET /api/items/kql-dashboard/[id]/data-sources (the picker)', () => {
  it('lists the workspace\'s KQL items by id + name, never a database name or another workspace\'s item', async () => {
    const { GET: SOURCES } = await import('../[id]/data-sources/route');
    const res = await SOURCES(getReq(), ctx);
    const j = await res.json();
    // Breaks if the list leaks the ws 'other-ws' item (kx) or any database name.
    expect(j.items.map((i: any) => i.id).sort()).toEqual(['k1', 'k2']);
    expect(JSON.stringify(j)).not.toMatch(/db_a|loomdb_dedicated_b|loomdb_other/);
  });

  it('a caller denied on the workspace gets an empty picker', async () => {
    guard.authorizeWorkspace.mockResolvedValue(NextResponse.json({ ok: false }, { status: 404 }) as any);
    const { GET: SOURCES } = await import('../[id]/data-sources/route');
    const j = await (await SOURCES(getReq(), ctx)).json();
    // Breaks if the list is returned without the workspace check.
    expect(j.items).toEqual([]);
  });

  it('the picker authorizes on the WORKSPACE (read roles), not on whichever item is first', async () => {
    const { GET: SOURCES } = await import('../[id]/data-sources/route');
    await SOURCES(getReq(), ctx);
    expect(guard.authorizeWorkspace).toHaveBeenCalledWith(expect.anything(), 'w', { allowReadRoles: true });
    expect(guard.authorizeItemWorkspace).not.toHaveBeenCalled();
  });

  it('an unsaved dashboard has no workspace: guided "save first", not an error', async () => {
    const { GET: SOURCES } = await import('../[id]/data-sources/route');
    const res = await SOURCES(getReq(), ctxNew);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, items: [], needsSave: true });
  });
});

describe("the dashboard's own fallback database is resolved server-side from the item's records", () => {
  const TILE = { title: 'T', kql: 'print 1', viz: 'table' };
  const dashWith = (state: Record<string, unknown>) =>
    (loadKustoItem as any).mockResolvedValue({ ...DASH, state: { tiles: [TILE], ...state } });

  it('PUT with a databaseName naming a sibling\'s dedicated database is 400 and nothing is written', async () => {
    dashWith({});
    const res = await PUT(jsonReq({ tiles: [TILE], databaseName: 'loomdb_dedicated_b' }), ctx);
    // Breaks if PUT stores body.databaseName again (200 + saveItemState called).
    expect(res.status).toBe(400);
    expect(saveItemState).not.toHaveBeenCalled();
    expect(JSON.stringify(await res.json())).not.toContain('loomdb_dedicated_b');
  });

  it('a stored, unrecorded state.databaseName + a tile with no data source: GET ?run=1 runs nothing, guided re-pick', async () => {
    dashWith({ databaseName: 'loomdb_dedicated_b' });
    const res = await GET(getReq('?run=1'), ctx);
    // Breaks if the stored name is honoured as the fallback: executeQuery('loomdb_dedicated_b', ...).
    expect(executeQuery).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.tiles[0].needsRepick).toBe(true);
    expect(j.tiles[0].result).toBeUndefined();
    expect(JSON.stringify(j)).not.toContain('loomdb_dedicated_b');
  });

  it('run: the same stored name gives the same guided state with 0 Kusto calls', async () => {
    dashWith({ databaseName: 'loomdb_dedicated_b' });
    const res = await RUN(jsonReq({ tiles: [TILE] }), ctx);
    expect(executeQuery).not.toHaveBeenCalled();
    expect((await res.json()).tiles[0].needsRepick).toBe(true);
  });

  it('param-values: the same stored name is refused (409), 0 Kusto calls', async () => {
    dashWith({ databaseName: 'loomdb_dedicated_b' });
    const res = await PARAM_VALUES(jsonReq({ query: 'T | distinct x' }), ctx);
    expect(res.status).toBe(409);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('positive control: a dashboard with its own provisioning receipt still runs on that database', async () => {
    dashWith({ provisioning: { status: 'created', secondaryIds: { database: 'db_own_receipt' } } });
    const res = await GET(getReq('?run=1'), ctx);
    expect(res.status).toBe(200);
    expect((executeQuery as any).mock.calls[0][0]).toBe('db_own_receipt');
  });
});

describe('a referenced item that records no workspace is refused (the authorizer allows by default)', () => {
  it('unsaved dashboard + item with workspaceId "" : 403 naming the item id, 0 Kusto calls', async () => {
    cosmos.items = [...cosmos.items, { ...kql('kn', '', 'loomdb_nows'), displayName: 'NoWs' }];
    const res = await RUN(jsonReq(RUN_BODY('kn')), ctxNew);
    // Breaks if the empty workspace is passed to the authorizer (mocked here as allow, like prod's empty-workspace path).
    expect(res.status).toBe(403);
    const err = (await res.json()).error as string;
    expect(err).toContain('"kn"');
    expect(err).toMatch(/no workspace/i);
    expect(executeQuery).not.toHaveBeenCalled();
  });
});
