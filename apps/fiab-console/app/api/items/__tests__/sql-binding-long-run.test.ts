/**
 * A mirror or CDC run holds its item for minutes. What changed on the item
 * meanwhile, such as a disconnected database, is kept when the run is recorded.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ doc: null as any, during: null as null | (() => void), n: 0, conflicts: 0, writes: 0 }));

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'o', upn: 'o@loom.test', tid: 't', groups: [] }, exp: 9_999_999_999 }),
  tenantScopeId: () => 't',
}));
vi.mock('@/app/api/items/_lib/item-crud', async () => ({
  ...(await vi.importActual<any>('@/app/api/items/_lib/item-crud')),
  loadOwnedItem: async (_id: string, type: string) => (h.doc.itemType === type ? structuredClone(h.doc) : null),
}));
vi.mock('@/lib/auth/workspace-guard', async () => ({
  ...(await vi.importActual<any>('@/lib/auth/workspace-guard')),
  authorizeItemWorkspace: async () => null,
}));
vi.mock('@/lib/azure/cosmos-client', async () => ({
  ...(await vi.importActual<any>('@/lib/azure/cosmos-client')),
  auditLogContainer: async () => ({ items: { create: async () => ({}) } }),
  itemsContainer: async () => ({
    item: () => ({
      read: async () => ({ resource: structuredClone(h.doc) ?? undefined }),
      replace: async (d: any, o?: any) => {
        h.writes += 1;
        if (h.conflicts > 0) { h.conflicts -= 1; h.doc = { ...h.doc, _etag: `c${++h.n}` }; }
        const want = o?.accessCondition?.condition;
        if (want !== undefined && want !== h.doc._etag) throw Object.assign(new Error('etag'), { code: 412 });
        h.doc = { ...d, _etag: `e${++h.n}` };
        return { resource: h.doc };
      },
    }),
  }),
}));
const run = async () => { h.during?.(); return { ok: true, status: 'Running', tables: [{ schema: 'dbo', table: 't' }], engine: 'e' }; };
vi.mock('@/lib/azure/mirror-engine', async () => ({
  ...(await vi.importActual<any>('@/lib/azure/mirror-engine')), runMirrorSnapshot: run, restartMirrorSnapshot: run,
}));
vi.mock('@/lib/cdc/schema-capture', () => ({ captureSourceSchema: async () => ({}) }));

import { updateItemState } from '@/lib/azure/item-state-update';

const RECORD = { connected: [{ host: 'mine.database.windows.net', database: 'app' }] };
const ROUTES: Array<[string, string, () => Promise<any>]> = [
  ['cdc state', 'cdc-connector', () => import('@/app/api/cdc/connectors/[id]/state/route')],
  ['mirror state', 'mirrored-database', () => import('@/app/api/items/mirrored-database/[id]/state/route')],
  ['mirror lifecycle', 'mirrored-database', () => import('@/app/api/items/mirrored-database/[id]/lifecycle/route')],
];

beforeEach(() => { h.during = null; h.conflicts = 0; h.writes = 0; });

describe.each(ROUTES)('%s', (_n, itemType, mod) => {
  const start = async () => (await mod()).POST(new NextRequest('http://localhost/x?workspaceId=w1', {
    method: 'POST', body: JSON.stringify({ action: 'start' }), headers: { 'content-type': 'application/json' },
  }), { params: Promise.resolve({ id: 'i1' }) });

  // Breaks if the run writes back the state it read before it started.
  it('does not restore a database that was disconnected during the run', async () => {
    h.doc = { id: 'i1', itemType, displayName: 'm', workspaceId: 'w1', _etag: 'e0', state: { sourceType: 'AzureSqlDatabase', server: 's', database: 'app', note: 'old', sqlBinding: RECORD } };
    h.during = () => { h.doc = { ...h.doc, _etag: 'e-new', state: { ...h.doc.state, note: 'new', sqlBinding: { connected: [] } } }; };
    expect((await start()).status).toBe(200);
    expect(h.doc.state).toMatchObject({ mirroringStatus: 'Running', note: 'new', sqlBinding: { connected: [] }, tablesStatus: [{ table: 't' }] });
  });
});

describe('updateItemState', () => {
  const item = { id: 'i1', workspaceId: 'w1' };
  beforeEach(() => { h.doc = { ...item, _etag: 'e0', state: { a: 1 } }; });

  it('reads again after a lost race, and gives up after five', async () => {
    h.conflicts = 2;
    await updateItemState(item, (s) => ({ ...s, b: 2 }));
    expect(h.doc.state).toEqual({ a: 1, b: 2 });
    expect(h.writes).toBe(3);
    h.conflicts = 99; h.writes = 0;
    await expect(updateItemState(item, (s) => s)).rejects.toMatchObject({ code: 412 });
    expect(h.writes).toBe(5);
  });

  it('does not bring back an item that was deleted', async () => {
    h.doc = null;
    await expect(updateItemState(item, (s) => s)).rejects.toMatchObject({ status: 404 });
    expect(h.writes).toBe(0);
  });
});
