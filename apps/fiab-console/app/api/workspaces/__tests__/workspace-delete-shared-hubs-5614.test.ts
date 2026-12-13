/**
 * #5614 - BOTH workspace-delete routes call teardownWorkspaceSharedHubs(workspaceId)
 * AFTER the items' teardown, merge its rows into the receipt, and surface a failed
 * hub removal as orphans + warning. Each test names the input that breaks it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'owner-oid', tid: 't1', upn: 'o@x' } }),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
vi.mock('@/lib/azure/cosmos-client', () => ({
  workspacesContainer: async () => ({ item: () => ({ delete: async () => {} }) }),
  itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
}));
vi.mock('@/lib/azure/loom-search', () => ({ upsertLoomDoc: vi.fn(), deleteLoomDoc: vi.fn(), docForWorkspace: (w: any) => w }));
vi.mock('@/lib/azure/lineage-gc', () => ({ cleanupWorkspaceMetadata: vi.fn() }));
const order: string[] = [];
const hubs = vi.hoisted(() => vi.fn());
const backends = vi.hoisted(() => vi.fn());
vi.mock('@/lib/azure/shared-kql-db-teardown', () => ({ teardownWorkspaceSharedKqlDb: vi.fn(async () => []) }));
vi.mock('@/lib/azure/resource-teardown', () => ({ teardownWorkspaceBackends: backends, teardownWorkspaceSharedHubs: hubs }));
vi.mock('@/lib/azure/workspace-identity-client', () => ({
  cascadeDeleteWorkspaceIdentity: vi.fn(),
  workspaceIdentityProvisioningEnabled: () => false,
}));
vi.mock('@/lib/auth/workspace-denial', () => ({ workspaceDenialResponse: () => null }));
vi.mock('@/lib/azure/workspace-bindings', () => ({ teardownWorkspaceBindings: vi.fn(async () => []) }));

let access: any;
const WSES: Record<string, any> = {
  'ws-1': { id: 'ws-1', tenantId: 'owner-oid', name: 'A' },
  'ws-2': { id: 'ws-2', tenantId: 'owner-oid', name: 'B' },
};
vi.mock('@/lib/auth/workspace-access', () => ({
  resolveWorkspaceAccessByOid: async (_oid: string, id: string) => (access ? { ...access, workspace: WSES[id] } : null),
}));

import { DELETE } from '../[id]/route';
import { POST as BULK } from '../bulk-delete/route';

const ROW = { kind: 'event-hub', ref: 'ns/loom-ws-1', result: 'deleted' };
const BAD = { kind: 'event-hub', ref: 'ns/loom-ws-1', result: 'error', error: 'eh 403' };

const single = (id: string, cascade = true) =>
  (DELETE as any)(
    { nextUrl: { searchParams: new URLSearchParams(cascade ? 'cascade=true' : ''), pathname: '/x' } },
    { params: Promise.resolve({ id }) },
  );
const bulk = (ids: string[], cascade = true) => (BULK as any)({ json: async () => ({ ids, cascade }), nextUrl: { pathname: '/x' } });

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  access = { role: 'Admin', via: 'owner', canWrite: true };
  backends.mockImplementation(async () => { order.push('items'); return []; });
  hubs.mockImplementation(async () => { order.push('hubs'); return [ROW]; });
});

describe('single DELETE (#5614)', () => {
  it('calls the hub cascade with the workspace id AFTER item teardown; rows are in the response', async () => {
    // Breaks if the call is removed (hubs never called), uses another id, or runs before items.
    const j = await (await single('ws-1')).json();
    expect(hubs).toHaveBeenCalledTimes(1);
    expect(hubs.mock.calls[0][0]).toBe('ws-1');
    expect(order).toEqual(['items', 'hubs']);
    expect(j.bindingsTeardown).toEqual([{ workspaceId: 'ws-1', ...ROW }]);
  });
  it('a failed hub removal is reported as orphans + warning and the delete still completes', async () => {
    // Breaks if the route swallows an 'error' row (try/catch or filter) or fails the delete.
    hubs.mockResolvedValue([BAD]);
    const res = await single('ws-1');
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(j.ok).toBe(true);
    expect(j.orphans).toEqual([{ workspaceId: 'ws-1', ...BAD }]);
    expect(typeof j.warning).toBe('string');
  });
  it('catalog-only delete (no cascade) does not touch Azure hubs', async () => {
    // Breaks if the hub cascade runs without the explicit cascade flag.
    await single('ws-1', false);
    expect(hubs).not.toHaveBeenCalled();
  });
});

describe('bulk-delete (#5614)', () => {
  it('calls the hub cascade once per deleted workspace id, with that id', async () => {
    // Breaks if called once total (length 1), or with the wrong id (ids differ from the request).
    hubs.mockImplementation(async (id: string) => [{ ...ROW, ref: `ns/${id}` }]);
    const j = await (await bulk(['ws-1', 'ws-2'])).json();
    expect(hubs.mock.calls.map((c) => c[0])).toEqual(['ws-1', 'ws-2']);
    expect(j.bindingsTeardown.map((r: any) => [r.workspaceId, r.ref])).toEqual([['ws-1', 'ns/ws-1'], ['ws-2', 'ns/ws-2']]);
  });
  it('runs item teardown BEFORE the hub cascade for each workspace', async () => {
    // Breaking input: swapping the two calls in the bulk route yields ['hubs','items','hubs','items'] -> RED.
    await bulk(['ws-1', 'ws-2']);
    expect(order).toEqual(['items', 'hubs', 'items', 'hubs']);
  });
  it('a failed hub removal is reported as orphans + warning', async () => {
    // Breaks if the 'error' row is dropped from the receipt.
    hubs.mockResolvedValue([BAD]);
    const j = await (await bulk(['ws-1'])).json();
    expect(j.deleted).toEqual(['ws-1']);
    expect(j.orphans).toEqual([{ workspaceId: 'ws-1', ...BAD }]);
    expect(typeof j.warning).toBe('string');
  });
});
