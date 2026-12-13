/**
 * #5614 item 6c - graph-model GET maps LEGACY saved `sourceDatabase` names to
 * item ids at read time (the editor persists the id on its next save).
 *
 *   unique authorized same-workspace owner -> sourceItemId set, name gone
 *   the model's own database               -> name dropped (own database)
 *   zero / ambiguous / unauthorized owner  -> needsRepick (200, guided), name kept
 *                                             only as display (legacySourceDatabase)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({ getSession: () => SESSION }));
const guard = vi.hoisted(() => ({ authorizeItemWorkspace: vi.fn(async () => null as any) }));
vi.mock('@/lib/auth/workspace-guard', () => guard);

const cosmos = vi.hoisted(() => ({ items: [] as any[], model: null as any }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: () => ({ fetchAll: async () => ({ resources: cosmos.items }) }),
    },
  }),
}));
vi.mock('../../../_lib/item-crud', async (orig) => {
  const real = await orig<typeof import('../../../_lib/item-crud')>();
  return { ...real, loadOwnedItem: vi.fn(async () => cosmos.model) };
});

import { NextResponse } from 'next/server';
import { GET } from '../route';

const kql = (id: string, db: string) => ({
  id, itemType: 'kql-database', workspaceId: 'ws-1', displayName: `KQL ${id}`,
  state: { databaseName: db, provisioning: { status: 'created', secondaryIds: { database: db } } },
});
const OWN = 'graphdb';
const model = (nodes: any[]) => ({
  id: 'gm-1', itemType: 'graph-model', workspaceId: 'ws-1', displayName: 'G',
  state: { database: OWN, provisioning: { status: 'created', secondaryIds: { database: OWN } }, nodes, edges: [] },
});
const get = async () => {
  const res = await GET({} as any, { params: Promise.resolve({ id: 'gm-1' }) });
  return { res, j: await res.json() };
};

beforeEach(() => {
  vi.clearAllMocks();
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  cosmos.items = [kql('k1', 'db_one')];
});

describe('graph-model GET - legacy sourceDatabase mapping', () => {
  it('a name with a unique authorized owner becomes sourceItemId and the name is gone', async () => {
    cosmos.model = model([{ name: 'N', properties: [], sourceDatabase: 'db_one', sourceTable: 'T' }]);
    const { j } = await get();
    expect(j.state.nodes[0].sourceItemId).toBe('k1');
    // Breaks if the raw name is returned to the client (it would be re-posted).
    expect(j.state.nodes[0].sourceDatabase).toBeUndefined();
    expect(j.state.nodes[0].sourceTable).toBe('T');
  });

  it('the model\'s own database name is simply dropped (the source is its own database)', async () => {
    cosmos.model = model([{ name: 'N', properties: [], sourceDatabase: OWN, sourceTable: 'T' }]);
    const { j } = await get();
    expect(j.state.nodes[0].sourceDatabase).toBeUndefined();
    expect(j.state.nodes[0].sourceItemId).toBeUndefined();
    expect(j.state.nodes[0].needsRepick).toBeUndefined();
  });

  it('zero owners -> needsRepick, 200, the legacy name kept only for display', async () => {
    cosmos.model = model([{ name: 'N', properties: [], sourceDatabase: 'db_gone', sourceTable: 'T' }]);
    const { res, j } = await get();
    expect(res.status).toBe(200);
    expect(j.state.nodes[0]).toMatchObject({ needsRepick: true, legacySourceDatabase: 'db_gone' });
    expect(j.state.nodes[0].sourceItemId).toBeUndefined();
    expect(j.state.nodes[0].sourceDatabase).toBeUndefined();
  });

  it('ambiguous owners -> needsRepick (never an arbitrary pick)', async () => {
    cosmos.items = [kql('k1', 'db_one'), kql('k2', 'db_one')];
    cosmos.model = model([{ name: 'N', properties: [], sourceDatabase: 'db_one', sourceTable: 'T' }]);
    const { j } = await get();
    expect(j.state.nodes[0].needsRepick).toBe(true);
    expect(j.state.nodes[0].sourceItemId).toBeUndefined();
  });

  it('an owner the caller is NOT authorized on -> needsRepick', async () => {
    guard.authorizeItemWorkspace.mockImplementation((async (_s: any, o: any) =>
      (o.itemType === 'kql-database' ? NextResponse.json({ ok: false }, { status: 404 }) : null)) as any);
    cosmos.model = model([{ name: 'N', properties: [], sourceDatabase: 'db_one', sourceTable: 'T' }]);
    const { j } = await get();
    expect(j.state.nodes[0].needsRepick).toBe(true);
    expect(j.state.nodes[0].sourceItemId).toBeUndefined();
  });

  it('a migration that THROWS still never returns the stored name: needsRepick (200), not a raw name', async () => {
    guard.authorizeItemWorkspace.mockRejectedValue(new Error('authorizer down'));
    cosmos.model = model([{ name: 'N', properties: [], sourceDatabase: 'db_one', sourceTable: 'T' }]);
    const { res, j } = await get();
    expect(res.status).toBe(200);
    // Breaks if the catch leaves the stored decl as-is: sourceDatabase would be returned
    // and materialize would then answer 400.
    expect(j.state.nodes[0].sourceDatabase).toBeUndefined();
    expect(j.state.nodes[0]).toMatchObject({ needsRepick: true, legacySourceDatabase: 'db_one' });
  });

  it('an already-migrated declaration is untouched', async () => {
    cosmos.model = model([{ name: 'N', properties: [], sourceItemId: 'k9', sourceTable: 'T' }]);
    const { j } = await get();
    expect(j.state.nodes[0]).toMatchObject({ sourceItemId: 'k9', sourceTable: 'T' });
  });
});
