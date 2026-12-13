/**
 * #5614 (item 6e-a) - `POST /api/data-products/[id]/preview` resolves the product's
 * database from the item's own records.
 *
 * THE SEAM UNDER TEST. The real `PATCH /api/cosmos-items/[type]/[id]` writes
 * `state.databaseName` onto a data-product item; the real preview route then reads
 * that SAME in-memory store. Only the edges are faked: Cosmos, the workspace ladder,
 * the data-access gate (admits the caller) and Kusto (a call spy).
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - refusal rows: a stored `kql_unrecorded_db` (409 + needsRepick) or another
 *     workspace's `loomws_*` database (403). If the route honoured the stored name
 *     again (`adxDatabaseOfLoadedItem` / `refuseLoadedItemDatabase` removed at THIS
 *     call site) `executeQuery` is called with that name and
 *     `toHaveBeenCalledTimes(0)` fails.
 *   - positive control: an item with a receipt for `ownerdb`, after a different
 *     `databaseName` is PATCHed in, still queries `ownerdb`. A refusal that is over-broad
 *     fails the call-count / database-name assertions.
 *   - the PATCH precondition (status 200 + the name read back) fails if the write
 *     path starts refusing the name, which would make the refusal rows vacuous.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

const WS = 'ws-1';
const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
const session = vi.hoisted(() => ({ current: null as any }));
vi.mock('@/lib/auth/session', () => ({ getSession: () => session.current }));

const store = vi.hoisted(() => ({ items: new Map<string, any>() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    item: (id: string) => ({
      replace: async (next: any) => { store.items.set(id, next); return { resource: next }; },
    }),
    items: {
      query: (q: { parameters?: Array<{ name: string; value: any }> }) => ({
        fetchAll: async () => {
          const p = Object.fromEntries((q.parameters ?? []).map((x) => [x.name, x.value]));
          const hit = [...store.items.values()].filter((i) =>
            (p['@id'] === undefined || i.id === p['@id']) && (p['@t'] === undefined || i.itemType === p['@t']));
          return { resources: p['@id'] === undefined ? [] : hit };
        },
      }),
    },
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
vi.mock('../../_lib/access-gate', () => ({ resolveDataProductDataAccess: async () => ({ allowed: true }) }));
vi.mock('@/lib/azure/data-quality-client', () => ({ adxConfigGate: () => null }));

const kusto = vi.hoisted(() => ({
  executeQuery: vi.fn(async (_db: string, _kql: string) => ({ columns: ['a'], columnTypes: ['string'], rows: [['x']], executionMs: 1 })),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  KustoError: class extends Error { status = 502; },
  defaultDatabase: () => 'loomdb-default',
  executeQuery: kusto.executeQuery,
}));

import { PATCH } from '../../../cosmos-items/[type]/[id]/route';
import { POST as previewPOST } from '../preview/route';

const req = (url: string, method = 'POST', body?: unknown) =>
  new NextRequest(`http://console.test${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
const UNENTITLED = 'kql_unrecorded_db';
const FOREIGN_WS_DB = workspaceDatabaseName('ws-someone-else');
const RECEIPT = { status: 'created', secondaryIds: { database: 'ownerdb' } };

const seed = (state: Record<string, unknown>) =>
  store.items.set('dp-1', { id: 'dp-1', itemType: 'data-product', workspaceId: WS, displayName: 'Orders', state, createdAt: 'x', updatedAt: 'x' });
const patchState = (state: Record<string, unknown>) =>
  PATCH(req('/api/cosmos-items/data-product/dp-1', 'PATCH', { state }), { params: { type: 'data-product', id: 'dp-1' } } as any);
const preview = () => previewPOST(req('/api/data-products/dp-1/preview'), { params: Promise.resolve({ id: 'dp-1' }) } as any);

beforeEach(() => {
  vi.clearAllMocks();
  store.items.clear();
  session.current = SESSION;
});

describe('data-products/[id]/preview', () => {
  it.each([
    ['an unrecorded dedicated database', UNENTITLED, 409],
    ["another workspace's shared database", FOREIGN_WS_DB, 403],
  ])('refuses a stored name that is %s, with ZERO Kusto calls', async (_l, stored, status) => {
    seed({ databaseTable: 'Events' });
    expect((await patchState({ databaseTable: 'Events', databaseName: stored })).status).toBe(200);
    expect(store.items.get('dp-1').state.databaseName).toBe(stored);
    const res = await preview();
    expect(res.status).toBe(status);
    const json = await res.json();
    expect(json.ok).toBe(false);
    if (status === 409) expect(json.needsRepick).toBe(true);
    expect(kusto.executeQuery).toHaveBeenCalledTimes(0);
  });

  it('positive control: the recorded database is queried, even after another name is PATCHed in', async () => {
    seed({ databaseTable: 'Events', provisioning: RECEIPT });
    expect((await patchState({ databaseTable: 'Events', provisioning: RECEIPT, databaseName: UNENTITLED })).status).toBe(200);
    const res = await preview();
    expect(res.status).toBe(200);
    expect((await res.json()).database).toBe('ownerdb');
    expect(kusto.executeQuery).toHaveBeenCalledTimes(1);
    expect(kusto.executeQuery.mock.calls[0][0]).toBe('ownerdb');
  });
});
