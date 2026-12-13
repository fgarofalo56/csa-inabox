/**
 * #5612 - BOTH delete routes (single + bulk) invoke the binding teardown with the
 * right cascade flag and surface a failed removal as `orphans` + `warning`
 * instead of a clean ok. Each assertion names its breaking value inline.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'owner-oid', tid: 't1', upn: 'o@x' } }),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
const wsDocsDeleted: string[] = [];
vi.mock('@/lib/azure/cosmos-client', () => ({
  workspacesContainer: async () => ({ item: (id: string) => ({ delete: async () => { wsDocsDeleted.push(id); } }) }),
  itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
}));
vi.mock('@/lib/azure/loom-search', () => ({ upsertLoomDoc: vi.fn(), deleteLoomDoc: vi.fn(), docForWorkspace: (w: any) => w }));
vi.mock('@/lib/azure/lineage-gc', () => ({ cleanupWorkspaceMetadata: vi.fn() }));
vi.mock('@/lib/azure/shared-kql-db-teardown', () => ({ teardownWorkspaceSharedKqlDb: vi.fn(async () => []) }));
vi.mock('@/lib/azure/resource-teardown', () => ({ teardownWorkspaceBackends: vi.fn(async () => []), teardownWorkspaceSharedHubs: vi.fn(async () => []) }));
vi.mock('@/lib/azure/workspace-identity-client', () => ({
  cascadeDeleteWorkspaceIdentity: vi.fn(),
  workspaceIdentityProvisioningEnabled: () => false,
}));
vi.mock('@/lib/auth/workspace-denial', () => ({ workspaceDenialResponse: () => null }));
const teardownBindings = vi.hoisted(() => vi.fn());
vi.mock('@/lib/azure/workspace-bindings', () => ({ teardownWorkspaceBindings: teardownBindings }));

let access: any;
vi.mock('@/lib/auth/workspace-access', () => ({ resolveWorkspaceAccessByOid: async () => access }));

import { DELETE } from '../[id]/route';
import { POST as BULK } from '../bulk-delete/route';

const WS = { id: 'ws-1', tenantId: 'owner-oid', name: 'Sales' };
const ok = [
  { kind: 'purview-atlas-entity', ref: 'q', result: 'deleted' },
  { kind: 'marketplace-listing', ref: 'ws-ws-1', result: 'deleted' },
];
const bad = [
  { kind: 'purview-atlas-entity', ref: 'q', result: 'error', error: 'purview 500' },
  { kind: 'marketplace-listing', ref: 'ws-ws-1', result: 'deleted' },
];

function single(cascade: boolean) {
  return DELETE(
    { nextUrl: { searchParams: new URLSearchParams(cascade ? 'cascade=true' : '') } } as any,
    { params: Promise.resolve({ id: 'ws-1' }) },
  );
}
function bulk(cascade: boolean) {
  return BULK({ json: async () => ({ ids: ['ws-1'], cascade }) } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  wsDocsDeleted.length = 0;
  access = { workspace: WS, role: 'Admin', via: 'owner', canWrite: true };
  teardownBindings.mockResolvedValue(ok);
});

describe('bulk-delete keyed receipts survive hostile workspace ids (js/remote-property-injection)', () => {
  it.each([['__proto__'], ['constructor']])('id %s is neither dropped nor pollutes the prototype', async (hostile) => {
    // Breaks if the id is used as an object KEY (a plain `{}` drops `__proto__`
    // from JSON) or an entry loses its workspaceId: the hostile id must come
    // back as a VALUE on every entry. `teardown` (safeRecord, unchanged from
    // main) must still keep it as an own key.
    teardownBindings.mockResolvedValue(bad);
    const res = await BULK({ json: async () => ({ ids: [hostile], cascade: true }) } as any);
    const j = JSON.parse(JSON.stringify(await res.json()));
    expect(Object.keys(j.teardown)).toEqual([hostile]);
    expect(Object.getPrototypeOf(j.teardown)).toBe(Object.prototype);
    expect(j.bindingsTeardown).toHaveLength(2); // both results of `bad`
    expect(j.orphans).toHaveLength(1); // only the error result
    for (const e of [...j.bindingsTeardown, ...j.orphans]) expect(e.workspaceId).toBe(hostile);
    expect(j.orphans[0].error).toBe('purview 500');
    expect(({} as any).kind).toBeUndefined(); // global prototype untouched
    expect(j.deleted).toEqual([hostile]);
  });
});

describe.each([
  ['single DELETE', single],
  ['bulk-delete', bulk],
])('%s (#5612)', (_name, run) => {
  it.each([true, false])('calls the binding teardown with cascade=%s', async (cascade) => {
    // Breaks if the route drops the call (never called) or hard-codes cascade.
    const res = await run(cascade);
    const j = await res.json();
    expect(teardownBindings).toHaveBeenCalledTimes(1);
    expect(teardownBindings.mock.calls[0][0]).toMatchObject({ id: 'ws-1' });
    expect(teardownBindings.mock.calls[0][1]).toEqual({ cascade });
    expect(j.bindingsTeardown).toBeDefined();
    expect(j.orphans).toBeUndefined();
    expect(j.warning).toBeUndefined();
  });

  it('a failed removal is reported as orphans + warning, never a silent pass', async () => {
    // Breaks if the route reported a clean result when a result was 'error'.
    teardownBindings.mockResolvedValue(bad);
    const res = await run(true);
    const j = await res.json();
    expect(JSON.stringify(j.orphans)).toContain('purview 500');
    expect(JSON.stringify(j.orphans)).not.toContain('marketplace-listing');
    expect(typeof j.warning).toBe('string');
    expect(wsDocsDeleted).toEqual(['ws-1']); // delete itself still completes
  });
});
