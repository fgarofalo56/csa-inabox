/**
 * #5614 (item 6d) - the `/api/adx/*` routes resolve an item's database
 * SERVER-SIDE from the item's own records, the same as the item routes.
 *
 * THE SEAM UNDER TEST. The real `PATCH /api/cosmos-items/[type]/[id]` handler
 * writes `state.databaseName` onto an item (any writer may), and the real
 * `GET /api/adx/tables` and `POST /api/adx/anomaly` handlers then read that SAME
 * in-memory store. Only the Azure edges are faked: Cosmos (an in-memory store
 * shared by both routes), the workspace ladder (admits the caller), and Kusto
 * (spies that count calls). The resolvers under test are the real ones.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - refusal tests: a stored name the item has no record of (`kql_unrecorded_db`,
 *     or another workspace's `loomws_*` database). If `_shared.ts` went back to
 *     honouring `state.databaseName`, `listTableDetails` / `executeQuery` would be
 *     called with that name and the `toHaveBeenCalledTimes(0)` assertions fail.
 *   - positive control: an item with a provisioning receipt for `ownerdb` that is
 *     then PATCHed with a different `databaseName` still queries `ownerdb`. If the
 *     refusal were over-broad (refusing every item), the call-count assertion
 *     (>= 1 call, with `ownerdb`) fails.
 *   - the PATCH precondition (`status 200` and the stored name read back) fails if
 *     the write path starts refusing the name, which would make the refusal tests
 *     vacuous (they would be testing an item that never carried the name).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

const WS = 'ws-1';
const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
const session = vi.hoisted(() => ({ current: null as any }));
vi.mock('@/lib/auth/session', () => ({ getSession: () => session.current }));

/** One in-memory Cosmos shared by the cosmos-items PATCH and the adx routes. */
const store = vi.hoisted(() => ({ items: new Map<string, any>() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    item: (id: string) => ({
      replace: async (next: any) => { store.items.set(id, next); return { resource: next }; },
    }),
    items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
  }),
}));
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: async (_s: any, id: string, type: string) => {
    const item = store.items.get(id);
    return item && item.itemType === type ? { item, canWrite: true, via: 'workspace' } : null;
  },
}));
vi.mock('@/lib/versions/item-version-store', () => ({ recordItemVersion: async () => {} }));
vi.mock('@/lib/auth/workspace-guard', () => ({ authorizeItemWorkspace: vi.fn(async () => null) }));
vi.mock('@/lib/api/gate-envelope', () => ({ apiHonestGateError: () => new Response('{}', { status: 503 }) }));

const kusto = vi.hoisted(() => ({
  listTableDetails: vi.fn(async (_db: string) => [{ name: 'Events', totalRowCount: 1 }]),
  executeQuery: vi.fn(async (_db: string, _kql: string) => ({ columns: [], rows: [], rowCount: 0 })),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  KustoError: class extends Error { status = 502; },
  kustoConfigGate: () => null,
  defaultDatabase: () => 'loomdb-default',
  resolvedClusterUri: async () => 'https://adx.example.net',
  loadKustoItemUnscoped: async (id: string, itemType: string) => {
    const i = store.items.get(id);
    return i && i.itemType === itemType ? i : null;
  },
  listTableDetails: kusto.listTableDetails,
  executeQuery: kusto.executeQuery,
}));

import { PATCH } from '../../cosmos-items/[type]/[id]/route';
import { GET as tablesGET } from '../tables/route';
import { POST as anomalyPOST } from '../anomaly/route';

const req = (url: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://console.test${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });

const seed = (itemType: 'kql-database' | 'kql-dashboard', state: Record<string, unknown> = {}) => {
  const item = { id: 'it-1', itemType, workspaceId: WS, displayName: 'Telemetry', state, createdAt: 'x', updatedAt: 'x' };
  store.items.set(item.id, item);
  return item;
};

/** The writer: the real cosmos-items PATCH, replacing `state` wholesale. */
async function patchState(itemType: string, state: Record<string, unknown>) {
  return PATCH(
    req(`/api/cosmos-items/${itemType}/it-1`, 'PATCH', { state }),
    { params: { type: itemType, id: 'it-1' } } as any,
  );
}

const ANOMALY_BODY = { table: 'Events', timeColumn: 'ts', mode: 'anomaly', aggregation: 'count' };
const callTables = () => tablesGET(req('/api/adx/tables?id=it-1'));
const callAnomaly = () => anomalyPOST(req('/api/adx/anomaly?id=it-1', 'POST', ANOMALY_BODY), { params: {} } as any);

/** A name no record on the item backs: a dedicated database no record on the item backs. */
const UNENTITLED = 'kql_unrecorded_db';
/** Another workspace's shared database, built by the real naming function (not transcribed). */
const FOREIGN_WS_DB = workspaceDatabaseName('ws-someone-else');

beforeEach(() => {
  vi.clearAllMocks();
  store.items.clear();
  session.current = SESSION;
});

describe.each(['kql-database', 'kql-dashboard'] as const)('%s: a stored database name the item has no record of', (itemType) => {
  describe.each([
    ['an unrecorded dedicated database', UNENTITLED],
    ["another workspace's shared database", FOREIGN_WS_DB],
  ])('%s', (_label, stored) => {
    // kql-database: a foreign workspace database is a 403; an unrecorded name is 409.
    // kql-dashboard: both are the guided 409 re-pick state (`resolveDashboardFallback`).
    const expectedStatus = itemType === 'kql-database' && stored === FOREIGN_WS_DB ? 403 : 409;

    beforeEach(async () => {
      seed(itemType);
      const patched = await patchState(itemType, { databaseName: stored });
      // Precondition: the write really lands, so the refusal below is about the
      // READER, not about an item that never carried the name.
      expect(patched.status).toBe(200);
      expect(store.items.get('it-1').state.databaseName).toBe(stored);
    });

    it('GET /api/adx/tables is refused and issues ZERO Kusto calls', async () => {
      const res = await callTables();
      expect(res.status).toBe(expectedStatus);
      const json = await res.json();
      expect(json.ok).toBe(false);
      if (expectedStatus === 409) expect(json.needsRepick).toBe(true);
      expect(kusto.listTableDetails).toHaveBeenCalledTimes(0);
      expect(kusto.executeQuery).toHaveBeenCalledTimes(0);
    });

    it('POST /api/adx/anomaly is refused and issues ZERO Kusto calls', async () => {
      const res = await callAnomaly();
      expect(res.status).toBe(expectedStatus);
      expect((await res.json()).ok).toBe(false);
      expect(kusto.executeQuery).toHaveBeenCalledTimes(0);
    });
  });

  describe('positive control: the item with a recorded database', () => {
    const RECEIPT = { status: 'created', secondaryIds: { database: 'ownerdb' } };

    it('still queries ITS OWN database on /api/adx/tables, even after a different name is PATCHed in', async () => {
      seed(itemType, { provisioning: RECEIPT });
      expect((await patchState(itemType, { provisioning: RECEIPT, databaseName: UNENTITLED })).status).toBe(200);
      const res = await callTables();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, database: 'ownerdb' });
      expect(kusto.listTableDetails).toHaveBeenCalledTimes(1);
      expect(kusto.listTableDetails.mock.calls[0][0]).toBe('ownerdb');
    });

    it('still queries ITS OWN database on /api/adx/anomaly', async () => {
      seed(itemType, { provisioning: RECEIPT });
      expect((await patchState(itemType, { provisioning: RECEIPT, databaseName: UNENTITLED })).status).toBe(200);
      const res = await callAnomaly();
      expect(res.status).toBe(200);
      expect(kusto.executeQuery).toHaveBeenCalledTimes(1);
      expect(kusto.executeQuery.mock.calls[0][0]).toBe('ownerdb');
    });
  });
});

/**
 * `POST /api/adx/anomaly` with `?id=` AND a DIFFERENT `body.itemId`.
 *
 * The describe blocks above carry the stored name on the `?id=` item, so the guard
 * (`guardAdxRequest`) refuses before the route's own `body.itemId` branch is reached:
 * that branch was never exercised. Here `?id=` names an item the caller is entitled
 * to (receipt for `ownerdb`) and ONLY `body.itemId` names the item with a name no
 * record backs.
 *
 * Value that breaks it: removing the `resolveAdxItemDatabase(session, itemId, ...)`
 * call on the `body.itemId` branch (so the route runs on `?id=`'s database, or on
 * the stored name) makes `executeQuery` get called, so `toHaveBeenCalledTimes(0)` fails.
 */
describe('POST /api/adx/anomaly: a body.itemId that differs from ?id=', () => {
  const RECEIPT = { status: 'created', secondaryIds: { database: 'ownerdb' } };
  const OTHER_RECEIPT = { status: 'created', secondaryIds: { database: 'otherdb' } };
  const put = (id: string, state: Record<string, unknown>) =>
    store.items.set(id, { id, itemType: 'kql-database', workspaceId: WS, displayName: id, state, createdAt: 'x', updatedAt: 'x' });
  const call = (itemId: string) =>
    anomalyPOST(req('/api/adx/anomaly?id=it-own', 'POST', { ...ANOMALY_BODY, itemId }), { params: {} } as any);

  it.each([
    ['an unrecorded dedicated database', UNENTITLED, 409],
    ["another workspace's shared database", FOREIGN_WS_DB, 403],
  ])('refuses body.itemId whose stored name is %s, with ZERO Kusto calls', async (_l, stored, status) => {
    put('it-own', { provisioning: RECEIPT });
    put('it-bad', {});
    const patched = await PATCH(
      req('/api/cosmos-items/kql-database/it-bad', 'PATCH', { state: { databaseName: stored } }),
      { params: { type: 'kql-database', id: 'it-bad' } } as any,
    );
    expect(patched.status).toBe(200);
    expect(store.items.get('it-bad').state.databaseName).toBe(stored);
    const res = await call('it-bad');
    expect(res.status).toBe(status);
    if (status === 409) expect((await res.json()).needsRepick).toBe(true);
    expect(kusto.executeQuery).toHaveBeenCalledTimes(0);
  });

  it("positive control: a body.itemId with a recorded database runs on THAT item's database, not ?id='s", async () => {
    put('it-own', { provisioning: RECEIPT });
    put('it-other', { provisioning: OTHER_RECEIPT });
    const res = await call('it-other');
    expect(res.status).toBe(200);
    expect(kusto.executeQuery).toHaveBeenCalledTimes(1);
    expect(kusto.executeQuery.mock.calls[0][0]).toBe('otherdb');
  });
});
