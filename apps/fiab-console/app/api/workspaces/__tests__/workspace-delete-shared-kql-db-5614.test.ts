/**
 * #5614 6b-DB - BOTH workspace-delete routes drop the workspace's OWN shared ADX
 * database via the real teardown module (only the kusto clients are mocked).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'owner-oid', tid: 't1', upn: 'o@x' } }),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
const children = vi.hoisted(() => ({ list: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  workspacesContainer: async () => ({ item: () => ({ delete: async () => {} }) }),
  itemsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: children.list }) }) },
    item: () => ({ delete: async () => {} }),
  }),
}));
vi.mock('@/lib/azure/loom-search', () => ({ upsertLoomDoc: vi.fn(), deleteLoomDoc: vi.fn(), docForWorkspace: (w: any) => w }));
vi.mock('@/lib/azure/lineage-gc', () => ({ cleanupWorkspaceMetadata: vi.fn() }));
const backends = vi.hoisted(() => vi.fn());
vi.mock('@/lib/azure/resource-teardown', () => ({ teardownWorkspaceBackends: backends, teardownWorkspaceSharedHubs: vi.fn(async () => []) }));
const gate = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
vi.mock('@/lib/azure/kusto-client', () => ({ kustoConfigGate: gate, listDatabases: list }));
vi.mock('@/lib/azure/kusto-arm-client', () => ({ deleteKustoDatabase: del }));
vi.mock('@/lib/azure/workspace-identity-client', () => ({
  cascadeDeleteWorkspaceIdentity: vi.fn(),
  workspaceIdentityProvisioningEnabled: () => false,
}));
vi.mock('@/lib/auth/workspace-denial', () => ({ workspaceDenialResponse: () => null }));
vi.mock('@/lib/azure/workspace-bindings', () => ({ teardownWorkspaceBindings: vi.fn(async () => []) }));
const WSES: Record<string, any> = {
  'ws-1': { id: 'ws-1', tenantId: 'owner-oid', name: 'A' },
  'ws-2': { id: 'ws-2', tenantId: 'owner-oid', name: 'B' },
};
vi.mock('@/lib/auth/workspace-access', () => ({
  resolveWorkspaceAccessByOid: async (_oid: string, id: string) => ({ role: 'Admin', via: 'owner', canWrite: true, workspace: WSES[id] }),
}));

import { DELETE } from '../[id]/route';
import { POST as BULK } from '../bulk-delete/route';

const DB1 = workspaceDatabaseName('ws-1');
const DB2 = workspaceDatabaseName('ws-2');
const single = (id: string, cascade = true) =>
  (DELETE as any)({ nextUrl: { searchParams: new URLSearchParams(cascade ? 'cascade=true' : ''), pathname: '/x' } }, { params: Promise.resolve({ id }) });
const bulk = (ids: string[]) => (BULK as any)({ json: async () => ({ ids, cascade: true }), nextUrl: { pathname: '/x' } });

const cleanOutcomes = async (items: any[]) =>
  items.map((i) => ({ itemId: i.id, itemType: i.itemType, displayName: i.id, resources: [{ kind: 'adx-database', ref: 'x', result: 'skipped' }] }));

beforeEach(() => {
  vi.clearAllMocks();
  gate.mockReturnValue(null);
  list.mockResolvedValue([{ name: DB1 }, { name: DB2 }, { name: 'loomdb_x' }]);
  del.mockResolvedValue({ provisioningState: 'Succeeded' });
  // An item in ws-1 whose state names ANOTHER workspace's DB and a loomdb_ one.
  children.list = [{ id: 'k1', workspaceId: 'ws-1', itemType: 'kql-database', state: { database: DB2, provisioning: { secondaryIds: { database: 'loomdb_x' } } } }];
  backends.mockImplementation(cleanOutcomes);
});

describe('single DELETE', () => {
  it('drops exactly loomws_<ws-1>, not the DB named in item state, and reports it', async () => {
    // Breaks if the route passes another id / reads the name from item state (DB2 / loomdb_x would be deleted).
    const j = await (await single('ws-1')).json();
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(DB1);
    expect(j.bindingsTeardown).toEqual([{ workspaceId: 'ws-1', kind: 'adx-database', ref: DB1, result: 'deleted' }]);
  });
  it('a failed KQL item teardown retains the DB and still completes the delete', async () => {
    // Breaks if the survivor check is not wired with the teardown outcomes (delete would run).
    backends.mockResolvedValue([{ itemId: 'k1', itemType: 'kql-database', displayName: 'k', resources: [{ kind: 'adx-table', ref: 't', result: 'error', error: 'boom' }] }]);
    const res = await single('ws-1');
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(del).not.toHaveBeenCalled();
    expect(j.bindingsTeardown[0].result).toBe('skipped');
  });
  it('a failed list read is an orphan + warning, delete completes, nothing dropped', async () => {
    // Breaks if the error row is swallowed.
    list.mockRejectedValue(new Error('adx 503'));
    const j = await (await single('ws-1')).json();
    expect(j.ok).toBe(true);
    expect(del).not.toHaveBeenCalled();
    expect(j.orphans).toHaveLength(1);
    expect(typeof j.warning).toBe('string');
  });
  it('no ADX wired: skipped, workspace delete succeeds', async () => {
    gate.mockReturnValue({ missing: 'LOOM_KUSTO_CLUSTER_URI' });
    const res = await single('ws-1');
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(del).not.toHaveBeenCalled();
    expect(j.bindingsTeardown[0].result).toBe('skipped');
    expect(j.orphans).toBeUndefined();
  });
  it('catalog-only delete (no cascade) never touches ADX', async () => {
    // Breaks if the drop runs without the explicit cascade flag.
    const j = await (await single('ws-1', false)).json();
    expect(j.ok).toBe(true);
    expect(del).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });
});

describe('bulk-delete', () => {
  it("drops each workspace's own DB once, in request order, ignoring DB names in item state", async () => {
    // Breaks if bulk skips the cascade (0 calls), or uses one id for all (same name twice).
    children.list = [{ id: 'k1', workspaceId: 'x', itemType: 'eventhouse', state: { database: 'loomdb_x' } }];
    const j = await (await bulk(['ws-1', 'ws-2'])).json();
    expect(del.mock.calls.map((c) => c[0])).toEqual([DB1, DB2]);
    expect(j.bindingsTeardown.map((r: any) => [r.ref, r.result])).toEqual([[DB1, 'deleted'], [DB2, 'deleted']]);
  });
  it('a surviving KQL item (no teardown outcome) retains the DB in bulk too', async () => {
    // Breaks if bulk does not pass the item/outcome pair (delete would run).
    backends.mockResolvedValue([]);
    const j = await (await bulk(['ws-1'])).json();
    expect(del).not.toHaveBeenCalled();
    expect(j.deleted).toEqual(['ws-1']);
  });
});
