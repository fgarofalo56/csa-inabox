/**
 * GHSA-v2g8-gp3r-rg4r — RESIDUAL POPULATION, tapestry family (link / geo /
 * timeline).
 *
 * Tapestry is the THIRD editor family reading the same materialized
 * `Node_*`/`Edge_*` ADX tables as `graph-model` and `gql-graph`. #3600 fixed
 * those two and did not reach this one, so all three tapestry panes still
 * carried the advisory's shape verbatim: `_ctx` accepted and never read,
 * `getSession()` as the only check, and
 * `String(body?.database || defaultDatabase())` straight into
 * `discoverGraphTables` + `executeQuery` as the Console's UAMI, which reaches
 * every database on the shared cluster.
 *
 * The advisory's own note is why all three are bound in one change rather than
 * one at a time: fixing a single sibling "does not remove the read primitive, it
 * relocates which URL carries it".
 *
 * WHY THERE IS NO `crossDatabaseReference` ASSERTION HERE, stated so its absence
 * is not read as an oversight: unlike `gql-graph/[id]/query`, none of these
 * routes concatenates caller-authored KQL. Every fragment comes from the typed
 * `analysis` / `window` enums, numeric bounds, or ids already refused by
 * `isSafeId`, so there is no text through which a `database(…)` qualifier could
 * arrive. `discoverGraphTables` is the only ADX call that takes the coordinate,
 * and it is now called with the bound name.
 *
 * MUTATION PROOF — applied to the routes, whole FILE run, reverted. Each turns
 * this file RED:
 *   1. link — restore `const db = String(body?.database || defaultDatabase())`
 *        → "link refuses a foreign database" FAILS and `discoverGraphTables` is
 *          reached with the victim name. tsc-clean (exit 0).
 *   2. geo — same restoration → "geo refuses a foreign database" FAILS.
 *   3. timeline — same restoration → "timeline refuses a foreign database" FAILS.
 *   4. any one route — drop `if (guard.res) return guard.res;`
 *        → the matching "a denied caller never reaches ADX" leg FAILS.
 *   5. link — move the `scopeAdxDatabase` call BELOW `discoverGraphTables`
 *        → "the binding happens BEFORE the discovery probe" FAILS: the refusal
 *          status is still 403 but ADX was already touched with the foreign
 *          name, which is a disclosure (does that database exist? does it hold a
 *          graph?) even when the response is a refusal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({ getSession: () => SESSION }));

const guard = vi.hoisted(() => ({
  authorizeItemWorkspace: vi.fn(async () => null as any),
  authorizeWorkspace: vi.fn(async () => null as any),
}));
vi.mock('@/lib/auth/workspace-guard', () => guard);

/**
 * A tapestry item declares no database of its own — the editor's "ADX database
 * (optional)" field is ephemeral UI state, never persisted — so it resolves to
 * the deployment default, exactly as the shipped route did when the field was
 * left blank. `graphdb` is a graph-model SIBLING in the same workspace, which is
 * what makes a non-empty pick legitimate at all. `victimdb` is another tenant's.
 */
const DEFAULT_DB = 'loomdb-default';
const SIBLING_DB = 'graphdb';
const VICTIM_DB = 'victimdb';

const ITEM: any = {
  id: 'tap-1',
  itemType: 'tapestry',
  workspaceId: 'ws-1',
  displayName: 'Case 42',
  state: {},
};
const SIBLING: any = {
  id: 'gm-1',
  itemType: 'graph-model',
  workspaceId: 'ws-1',
  displayName: 'Fraud graph',
  state: { database: SIBLING_DB, provisioning: { status: 'created', secondaryIds: { database: SIBLING_DB } } },
};

/** A KQL database item of the SAME workspace with its own dedicated database. */
const KQL_DB = 'kqldb_dedicated';
const KQL: any = {
  id: 'kql-1', itemType: 'kql-database', workspaceId: 'ws-1', displayName: 'Telemetry',
  state: { databaseName: KQL_DB, provisioning: { status: 'created', secondaryIds: { database: KQL_DB } } },
};
/** The same shape in ANOTHER workspace: a cross-workspace reference must be refused. */
const KQL_OTHER_WS: any = {
  ...KQL, id: 'kql-x', workspaceId: 'ws-2', displayName: 'Other',
  state: { databaseName: 'kqldb_other', provisioning: { status: 'created', secondaryIds: { database: 'kqldb_other' } } },
};

const cosmos = vi.hoisted(() => ({ byId: [] as any[], byWorkspace: [] as any[], sources: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (spec: any) => ({
        fetchAll: async () => {
          const params: any[] = spec?.parameters || [];
          const types: string[] | undefined = params.find((p) => p.name === '@types')?.value;
          const idParam = params.find((p) => p.name === '@id');
          // A data-source lookup (#5614 item 6c): by id AND item type, over the
          // KQL database / eventhouse items.
          if (types && idParam) return { resources: cosmos.sources.filter((x) => x.id === idParam.value && types.includes(x.itemType)) };
          if (String(spec?.query || '').includes('c.workspaceId')) {
            return { resources: types ? cosmos.byWorkspace.filter((x) => types.includes(x.itemType)) : cosmos.byWorkspace };
          }
          return { resources: cosmos.byId };
        },
      }),
    },
  }),
}));

const kusto = vi.hoisted(() => {
  class FakeKustoError extends Error {
    status: number;
    constructor(message: string, status = 502) { super(message); this.status = status; }
  }
  return {
    KustoError: FakeKustoError,
    kustoConfigGate: vi.fn(() => null as any),
    defaultDatabase: vi.fn(() => 'loomdb-default'),
    executeQuery: vi.fn(async () => ({
      columns: ['Id', 'Name', 'Label', 'Latitude', 'Longitude', 'Source', 'Target'],
      rows: [['n1', 'Ada', 'Person', 51.5, -0.1, 'n1', 'n2']],
    })),
  };
});
vi.mock('@/lib/azure/kusto-client', () => kusto);

/**
 * `discoverGraphTables` is the FIRST ADX call each pane makes, so it is the
 * probe that must never see an unbound name. Kept as a spy for that reason.
 */
const tapestry = vi.hoisted(() => ({
  discoverGraphTables: vi.fn(async () => ({
    nodeTables: ['Node_Person'],
    edgeTables: ['Edge_Knows'],
  })),
  buildGraphPrelude: vi.fn(() => 'let G = …;'),
  buildLinkKql: vi.fn(() => 'G | graph-match (a)-[e]->(b) project a, e, b'),
  buildGeoKql: vi.fn(() => 'Node_Person | project Id, Name, Label, Latitude, Longitude'),
  buildTimelineKql: vi.fn(() => 'Edge_Knows | summarize count() by bin(ts, 1d)'),
  isSafeId: vi.fn((v: string) => /^[A-Za-z0-9_\-.]+$/.test(v)),
  TIMELINE_WINDOWS: { hour: '1h', day: '1d', week: '7d' },
}));
vi.mock('@/lib/azure/tapestry-graph', () => tapestry);

import { POST as linkPOST } from '../link/route';
import { POST as geoPOST } from '../geo/route';
import { POST as timelinePOST } from '../timeline/route';
import { GET as databasesGET } from '../databases/route';

const ctx = { params: Promise.resolve({ id: 'tap-1' }) } as any;

function req(body: any = {}) {
  const url = new URL('http://x/');
  return { url: url.toString(), nextUrl: url, json: async () => body } as any;
}

const EXPECTED_READ_GUARD = {
  workspaceId: null,
  itemId: 'tap-1',
  itemType: 'tapestry',
  notFound: 'tapestry not found',
  allowReadRoles: true,
};

/** Every pane, so a fix that lands on two of three cannot read as green. */
const PANES: Array<[string, (r: any, c: any) => Promise<Response>]> = [
  ['link', linkPOST as any],
  ['geo', geoPOST as any],
  ['timeline', timelinePOST as any],
];

beforeEach(() => {
  vi.clearAllMocks();
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  guard.authorizeWorkspace.mockResolvedValue(null as any);
  kusto.kustoConfigGate.mockReturnValue(null as any);
  tapestry.discoverGraphTables.mockResolvedValue({
    nodeTables: ['Node_Person'], edgeTables: ['Edge_Knows'],
  } as any);
  tapestry.isSafeId.mockImplementation((v: string) => /^[A-Za-z0-9_\-.]+$/.test(v));
  cosmos.byId = [ITEM];
  cosmos.byWorkspace = [ITEM, SIBLING, KQL];
  cosmos.sources = [KQL, KQL_OTHER_WS];
});

describe.each(PANES)('tapestry [id]/%s', (name, handler) => {
  it('a denied caller never reaches ADX', async () => {
    const { NextResponse } = await import('next/server');
    guard.authorizeItemWorkspace.mockResolvedValue(
      NextResponse.json({ ok: false, error: 'tapestry not found' }, { status: 404 }) as any,
    );
    const res = await handler(req({ analysis: 'pattern', database: SIBLING_DB }), ctx);
    expect(res.status).toBe(404);
    expect(tapestry.discoverGraphTables).not.toHaveBeenCalled();
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });

  it('admits shared read roles — these panes only query', async () => {
    await handler(req({ analysis: 'pattern' }), ctx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, EXPECTED_READ_GUARD);
  });

  it(`${name} refuses a raw database NAME (a foreign one) with 0 ADX calls`, async () => {
    const res = await handler(req({ analysis: 'pattern', database: VICTIM_DB }), ctx);
    // Breaks if a body-named database is honoured again: 200 and a query on victimdb.
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/database name is not accepted/i);
    expect(kusto.executeQuery).not.toHaveBeenCalled();
    expect(tapestry.discoverGraphTables).not.toHaveBeenCalled();
  });

  it(`${name} refuses even the item's OWN database when named as a raw string`, async () => {
    const res = await handler(req({ analysis: 'pattern', database: DEFAULT_DB }), ctx);
    // A name is never a data source, whoever owns it: breaks if equality-with-own is re-admitted.
    expect(res.status).toBe(400);
    expect(tapestry.discoverGraphTables).not.toHaveBeenCalled();
  });

  it(`${name}: an authorized sibling KQL ITEM reference runs on THAT item's resolved database`, async () => {
    const res = await handler(req({ analysis: 'pattern', dataSourceItemId: 'kql-1' }), ctx);
    expect(res.status).toBe(200);
    // Breaks if the item id were ignored (the tapestry's own DEFAULT_DB) or the name were not resolved.
    expect(tapestry.discoverGraphTables).toHaveBeenCalledWith(KQL_DB);
    expect((await res.json()).database).toBe(KQL_DB);
  });

  it(`${name}: a KQL item the caller is NOT authorized on is a 403 naming the item id, 0 ADX calls`, async () => {
    const { NextResponse } = await import('next/server');
    guard.authorizeItemWorkspace.mockImplementation((async (_s: any, o: any) =>
      (o.itemType === 'kql-database'
        ? NextResponse.json({ ok: false, error: 'workspace not found' }, { status: 404 })
        : null)) as any);
    const res = await handler(req({ analysis: 'pattern', dataSourceItemId: 'kql-1' }), ctx);
    // Breaks if the per-item authorization is dropped: 200 and a query on kqldb_dedicated.
    expect(res.status).toBe(403);
    const err = (await res.json()).error as string;
    expect(err).toContain('"kql-1"');
    expect(err).not.toContain(KQL_DB);
    expect(tapestry.discoverGraphTables).not.toHaveBeenCalled();
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });

  it(`${name}: a KQL item of ANOTHER workspace is refused (403), 0 ADX calls`, async () => {
    const res = await handler(req({ analysis: 'pattern', dataSourceItemId: 'kql-x' }), ctx);
    // Breaks if the workspace comparison is dropped: 200 on kqldb_other.
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/different workspace/i);
    expect(tapestry.discoverGraphTables).not.toHaveBeenCalled();
  });

  it(`${name}: an unknown KQL item id is a 404 naming the id, never the default database`, async () => {
    const res = await handler(req({ analysis: 'pattern', dataSourceItemId: 'nope-9' }), ctx);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain('"nope-9"');
    expect(tapestry.discoverGraphTables).not.toHaveBeenCalled();
  });

  it('the binding happens BEFORE the discovery probe', async () => {
    // A refusal issued AFTER `discoverGraphTables` would still leak whether the
    // named database exists and whether it holds a materialized graph.
    await handler(req({ analysis: 'pattern', database: VICTIM_DB }), ctx);
    expect(tapestry.discoverGraphTables).not.toHaveBeenCalled();
  });

  it('an id naming no tapestry is refused, not fallen through to ADX', async () => {
    cosmos.byId = [];
    const res = await handler(req({ analysis: 'pattern' }), ctx);
    expect(res.status).toBe(404);
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });

  it('an EMPTY database (the editor default) resolves to the item’s own', async () => {
    const res = await handler(req({ analysis: 'pattern' }), ctx);
    expect(res.status).toBe(200);
    // #5614g: an unbound tapestry resolves its OWN workspace database, never the platform default.
    expect((await res.json()).database).toBe(workspaceDatabaseName('ws-1'));
    expect(tapestry.discoverGraphTables).toHaveBeenCalledWith(workspaceDatabaseName('ws-1'));
  });

  it('a SIBLING graph-model’s database in the same workspace is NOT selectable (#5614)', async () => {
    const res = await handler(req({ analysis: 'pattern', database: SIBLING_DB }), ctx);
    // Breaks if sibling admission is restored: 200 and a query against the sibling.
    expect(res.status).toBe(400);
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });
});

describe('the panes still do their job for a legitimate owner', () => {
  it('link returns graph rows', async () => {
    const res = await linkPOST(req({ analysis: 'pattern' }), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.backend).toBe('adx');
    expect(j.graph).toEqual({ nodeTables: ['Node_Person'], edgeTables: ['Edge_Knows'] });
    expect(j.rows).toHaveLength(1);
  });

  it('geo returns a GeoJSON FeatureCollection', async () => {
    const res = await geoPOST(req({}), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.count).toBe(1);
    expect(j.featureCollection.features[0].geometry.coordinates).toEqual([-0.1, 51.5]);
  });

  it('timeline returns binned rows', async () => {
    const res = await timelinePOST(req({ window: 'week' }), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.window).toBe('week');
    expect(tapestry.buildTimelineKql).toHaveBeenCalledWith(['Edge_Knows'], 'week');
  });

  it('link still rejects an unsafe id BEFORE touching ADX', async () => {
    const res = await linkPOST(
      req({ analysis: 'neighbors', sourceId: "x' | union database('victimdb').Secrets //" }), ctx,
    );
    expect(res.status).toBe(400);
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });
});

// ── The PICKER must offer exactly what the panes accept ─────────────────────

/**
 * Binding the panes created, in the tapestry editor, the exact defect
 * `graph-model/[id]/source-schema` had just lost: its database control was a
 * free-text `<Input>` hinted "Defaults to LOOM_KUSTO_DEFAULT_DB", so any typed
 * value outside the workspace scope now 403s — the field failing on its own
 * documented use. `[id]/databases` is the picker that fixes it, and these tests
 * pin the property that matters: THE PICKER'S LIST AND THE PANES' ADMISSION SET
 * ARE THE SAME SET. A picker that offers a choice its consumer refuses is the
 * bug; asserting the list contents alone would not catch that.
 *
 * MUTATION PROOF (applied, whole file run, reverted):
 *   20. `databases/route.ts` — return `listDatabases()` instead of
 *       `workspaceAdxScope(item)`
 *         → "offers ONLY databases the panes accept" fails: victimdb is offered
 *           and the pane refuses it.
 *   21. `databases/route.ts` — drop `if (guard.res) return guard.res;`
 *         → "a denied caller gets no database list" fails.
 */
describe('[id]/databases — the picker and the panes agree by construction', () => {
  it('a denied caller gets no database list', async () => {
    const { NextResponse } = await import('next/server');
    guard.authorizeItemWorkspace.mockResolvedValue(
      NextResponse.json({ ok: false, error: 'tapestry not found' }, { status: 404 }) as any,
    );
    const res = await databasesGET(req({}), ctx);
    expect(res.status).toBe(404);
  });

  it('admits shared read roles — it feeds read-only panes', async () => {
    await databasesGET(req({}), ctx);
    expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(SESSION, EXPECTED_READ_GUARD);
  });

  it('lists the workspace KQL ITEMS by id and name, never a database name', async () => {
    const res = await databasesGET(req({}), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    // Exactly the one KQL database item of ws-1: not the tapestry, not the
    // graph-model sibling, not the ws-2 item.
    expect(j.items).toEqual([{ id: 'kql-1', displayName: 'Telemetry', itemType: 'kql-database' }]);
    expect(JSON.stringify(j)).not.toContain(KQL_DB);
    expect(JSON.stringify(j)).not.toContain(VICTIM_DB);
  });

  it('every option the picker offers round-trips through every pane', async () => {
    const offered = (await (await databasesGET(req({}), ctx)).json()).items.map((d: any) => d.id);
    expect(offered).toEqual(['kql-1']);
    for (const itemId of offered) {
      for (const [, handler] of PANES) {
        const res = await handler(req({ analysis: 'pattern', dataSourceItemId: itemId }), ctx);
        expect(res.status).toBe(200);
      }
    }
  });

  it('a denied workspace gets an empty picker, not another workspace\'s items', async () => {
    const { NextResponse } = await import('next/server');
    guard.authorizeWorkspace.mockResolvedValue(NextResponse.json({ ok: false }, { status: 404 }) as any);
    const j = await (await databasesGET(req({}), ctx)).json();
    expect(j.items).toEqual([]);
  });

  it('surfaces the ADX config gate rather than an empty picker', async () => {
    kusto.kustoConfigGate.mockReturnValue({ missing: 'LOOM_KUSTO_CLUSTER_URI' } as any);
    const res = await databasesGET(req({}), ctx);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/LOOM_KUSTO_CLUSTER_URI/);
  });
});
