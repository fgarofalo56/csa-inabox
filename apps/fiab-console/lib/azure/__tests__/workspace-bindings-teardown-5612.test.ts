/**
 * #5612 - teardownWorkspaceBindings removes what applyWorkspaceBindings created.
 *
 * Each load-bearing assertion names the value that breaks it. The create-side
 * calls are captured in the same test and the delete is asserted against THOSE
 * values (positive control: the read-back can find what create wrote, so a
 * teardown aimed at a different id/qualifiedName goes red).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/azure/fabric-client', () => ({
  assignWorkspaceToCapacity: vi.fn(),
  FabricError: class FabricError extends Error {},
}));

const purview = vi.hoisted(() => {
  class PurviewError extends Error { status?: number; constructor(s?: number, _b?: unknown, m?: string) { super(m); this.status = s; } }
  class PurviewNotConfiguredError extends Error {}
  return { PurviewError, PurviewNotConfiguredError, register: vi.fn(), del: vi.fn() };
});
vi.mock('@/lib/azure/purview-client', () => ({
  registerAtlasEntity: purview.register,
  deleteAtlasEntityByQualifiedName: purview.del,
  PurviewError: purview.PurviewError,
  PurviewNotConfiguredError: purview.PurviewNotConfiguredError,
}));

const listings = vi.hoisted(() => ({ upsert: vi.fn(), del: vi.fn(), item: vi.fn() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  marketplaceListingsContainer: async () => ({
    items: { upsert: listings.upsert },
    item: (id: string, pk: string) => { listings.item(id, pk); return { delete: listings.del }; },
  }),
}));

const arm = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/azure/arm-counted-fetch', () => ({ armCountedFetch: arm.fetch }));
vi.mock('@/lib/azure/workspace-credential-factory', () => ({
  workspaceScopedCredential: () => ({ getToken: async () => ({ token: 'tk', expiresOnTimestamp: Date.now() + 3600_000 }) }),
}));
vi.mock('@/lib/azure/workspace-identity-client', () => ({
  createWorkspaceUami: vi.fn(),
  workspaceIdentityConfigGate: vi.fn(() => null),
  workspaceIdentityMode: vi.fn(() => 'off'),
  workspaceIdentityProvisioningEnabled: vi.fn(() => false),
  workspaceUamiName: (id: string) => `uami-ws-${id}`,
}));
vi.mock('@/lib/azure/workspace-grants', () => ({ ensureWorkspaceGrants: vi.fn() }));

import { applyWorkspaceBindings, teardownWorkspaceBindings, backingRgName } from '../workspace-bindings';
import type { Workspace } from '@/lib/types/workspace';

const WS_ID = '11111111-2222-3333-4444-555555555555';
function ws(extra: Partial<Workspace> = {}): Workspace {
  return { id: WS_ID, tenantId: 'tenant-1', name: 'Sales', domain: 'finance', createdBy: 'oid-1', ...extra } as Workspace;
}
function res(status: number, body: unknown = {}) {
  return { status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) } as any;
}
const kinds = (r: { kind: string; result: string }[]) => Object.fromEntries(r.map((x) => [x.kind, x.result]));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-1';
  process.env.LOOM_LOCATION = 'eastus';
  purview.register.mockResolvedValue({ primaryGuid: 'guid-1' });
  purview.del.mockResolvedValue(true);
  listings.upsert.mockImplementation(async (l: any) => ({ resource: l }));
  listings.del.mockResolvedValue({});
});

describe('teardownWorkspaceBindings (#5612)', () => {
  it('deletes exactly the Atlas entity and listing that create registered (positive control)', async () => {
    // Breaks if delete used a different qualifiedName/typeName/listing id/partition than create.
    await applyWorkspaceBindings(ws());
    const created = purview.register.mock.calls[0][0];
    const listing = listings.upsert.mock.calls[0][0];

    const out = await teardownWorkspaceBindings(ws());
    expect(purview.del).toHaveBeenCalledWith(created.typeName, created.qualifiedName);
    expect(listings.item).toHaveBeenCalledWith(listing.id, listing.tenantId);
    expect(kinds(out)).toEqual({ 'purview-atlas-entity': 'deleted', 'marketplace-listing': 'deleted' });
  });

  it('removal is idempotent: already-gone Atlas entity and listing count as not_found, not error', async () => {
    // Breaks if a 404 were reported as 'error' (false orphan) or thrown.
    purview.del.mockResolvedValue(false);
    listings.del.mockRejectedValue(Object.assign(new Error('nf'), { code: 404 }));
    const out = await teardownWorkspaceBindings(ws());
    expect(kinds(out)).toEqual({ 'purview-atlas-entity': 'not_found', 'marketplace-listing': 'not_found' });
  });

  it('a failed Purview delete is an error result and does not stop the listing delete', async () => {
    // Breaks if the failure were swallowed as success, or aborted the rest.
    purview.del.mockRejectedValue(new purview.PurviewError(500, null, 'boom'));
    const out = await teardownWorkspaceBindings(ws());
    expect(kinds(out)).toEqual({ 'purview-atlas-entity': 'error', 'marketplace-listing': 'deleted' });
    expect(out.find((r) => r.result === 'error')?.error).toContain('boom');
  });

  it('a failed listing delete is an error result', async () => {
    // Breaks if a non-404 Cosmos failure were reported as removed.
    listings.del.mockRejectedValue(Object.assign(new Error('cosmos 503'), { code: 503 }));
    const out = await teardownWorkspaceBindings(ws());
    expect(kinds(out)['marketplace-listing']).toBe('error');
  });

  it('Purview not configured and nothing recorded is skipped; with a recorded guid it is an error', async () => {
    // Breaks if an unreachable-but-registered entity were reported as clean.
    purview.del.mockRejectedValue(new purview.PurviewNotConfiguredError('no acct'));
    expect(kinds(await teardownWorkspaceBindings(ws()))['purview-atlas-entity']).toBe('skipped');
    const recorded = ws({ domainRegistration: { status: 'registered', purviewAssetGuid: 'guid-1' } });
    expect(kinds(await teardownWorkspaceBindings(recorded))['purview-atlas-entity']).toBe('error');
  });

  it('a workspace that never registered anything touches nothing', async () => {
    // Breaks if teardown fired Purview/Cosmos calls for a domain-less workspace.
    const out = await teardownWorkspaceBindings(ws({ domain: undefined }), { cascade: true });
    expect(out).toEqual([]);
    expect(purview.del).not.toHaveBeenCalled();
    expect(arm.fetch).not.toHaveBeenCalled();
  });
});

describe('teardownWorkspaceBindings backing RG (#5612)', () => {
  const provisioned = () => ws({ domain: undefined, backingRgProvision: { status: 'provisioned', createdByLoom: true, rgName: backingRgName({ id: WS_ID }) } });
  const loomTags = { loomWorkspaceId: WS_ID, managedBy: 'csa-loom' };

  it('cascade deletes a Loom-tagged RG (ARM DELETE issued on the derived name)', async () => {
    arm.fetch.mockResolvedValueOnce(res(200, { tags: loomTags })).mockResolvedValueOnce(res(202));
    const out = await teardownWorkspaceBindings(provisioned(), { cascade: true });
    expect(kinds(out)).toEqual({ 'backing-resource-group': 'deleted' });
    const methods = arm.fetch.mock.calls.map((c) => c[1].method);
    expect(methods).toEqual(['GET', 'DELETE']);
    expect(arm.fetch.mock.calls[1][0]).toContain(`/resourceGroups/${backingRgName({ id: WS_ID })}?`);
  });

  it('does NOT delete the RG without cascade', async () => {
    // Breaks if the RG were removed on a catalog-only delete.
    const out = await teardownWorkspaceBindings(provisioned(), { cascade: false });
    expect(out).toEqual([]);
    expect(arm.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['no Loom tags (user-supplied RG)', {}],
    ['tagged for a different workspace', { loomWorkspaceId: 'other', managedBy: 'csa-loom' }],
    ['tagged by another manager', { loomWorkspaceId: WS_ID, managedBy: 'terraform' }],
  ])('skips and never sends DELETE for an RG with %s', async (_l, tags) => {
    // Breaks if the RG delete were applied without the tag check.
    arm.fetch.mockResolvedValueOnce(res(200, { tags }));
    const out = await teardownWorkspaceBindings(provisioned(), { cascade: true });
    expect(kinds(out)).toEqual({ 'backing-resource-group': 'skipped' });
    expect(arm.fetch.mock.calls.map((c) => c[1].method)).toEqual(['GET']);
  });

  it('skips a recorded RG name that is not the Loom-derived one, without any ARM call', async () => {
    // Breaks if a user-supplied RG name stored in state were deleted.
    const w = ws({ domain: undefined, backingRgProvision: { status: 'provisioned', createdByLoom: true, rgName: 'rg-customer-prod' } });
    const out = await teardownWorkspaceBindings(w, { cascade: true });
    expect(kinds(out)).toEqual({ 'backing-resource-group': 'skipped' });
    expect(arm.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['no createdByLoom flag (workspace created before ownership was recorded)', undefined],
    ['createdByLoom=false (adopted RG)', false],
  ])('skips with NO ARM call when %s, even if the RG carries Loom tags', async (_l, flag) => {
    // Breaks if a missing/false flag fell through to delete: tags would match
    // here, so only the flag check stands between this RG and a DELETE.
    const w = ws({ domain: undefined, backingRgProvision: { status: 'provisioned', rgName: backingRgName({ id: WS_ID }), createdByLoom: flag as any } });
    arm.fetch.mockResolvedValue(res(200, { tags: loomTags }));
    const out = await teardownWorkspaceBindings(w, { cascade: true });
    expect(kinds(out)).toEqual({ 'backing-resource-group': 'skipped' });
    expect(arm.fetch.mock.calls.map((c) => c[1].method)).not.toContain('DELETE');
  });

  it('an RG that is already gone is not_found; a failed DELETE is an error', async () => {
    arm.fetch.mockResolvedValueOnce(res(404));
    expect(kinds(await teardownWorkspaceBindings(provisioned(), { cascade: true }))['backing-resource-group']).toBe('not_found');
    arm.fetch.mockResolvedValueOnce(res(200, { tags: loomTags })).mockResolvedValueOnce(res(403, {}));
    expect(kinds(await teardownWorkspaceBindings(provisioned(), { cascade: true }))['backing-resource-group']).toBe('error');
  });
});

describe('applyWorkspaceBindings backing-RG provision ownership (#5612)', () => {
  const methods = () => arm.fetch.mock.calls.map((c) => c[1].method);
  const base = () => ws({ domain: undefined });

  it('creates an absent RG (GET 404 then PUT) and records createdByLoom=true with evidence', async () => {
    // Breaks if the create path stopped recording ownership: delete would then never fire.
    arm.fetch.mockResolvedValueOnce(res(404)).mockResolvedValueOnce(res(201));
    const out = await applyWorkspaceBindings(base(), { provisionBackingRg: true });
    expect(methods()).toEqual(['GET', 'PUT']);
    expect(out.backingRgProvision).toMatchObject({ status: 'provisioned', createdByLoom: true });
    expect(out.backingRgProvision?.creationEvidence).toContain('PUT 201');
  });

  it('a pre-existing UNTAGGED RG is adopted: never PUT (not retagged), createdByLoom=false', async () => {
    // Breaks if the PUT ran unconditionally: it would retag the customer's RG as Loom's.
    arm.fetch.mockResolvedValueOnce(res(200, { tags: { team: 'x' } }));
    const out = await applyWorkspaceBindings(base(), { provisionBackingRg: true });
    expect(methods()).toEqual(['GET']);
    expect(out.backingRgProvision).toMatchObject({ status: 'provisioned', createdByLoom: false, adopted: true });
  });

  it('an RG already tagged for this workspace self-heals without PUT and keeps the recorded flag', async () => {
    const tags = { loomWorkspaceId: WS_ID, managedBy: 'csa-loom' };
    arm.fetch.mockResolvedValue(res(200, { tags }));
    const owned = ws({ domain: undefined, backingRgProvision: { status: 'provisioned', createdByLoom: true } });
    expect((await applyWorkspaceBindings(owned, { provisionBackingRg: true })).backingRgProvision?.createdByLoom).toBe(true);
    // Legacy (no flag) must not be upgraded to owned just because the tags match.
    expect((await applyWorkspaceBindings(base(), { provisionBackingRg: true })).backingRgProvision?.createdByLoom).toBe(false);
    expect(methods()).not.toContain('PUT');
  });

  it('a failed probe (403) creates nothing', async () => {
    arm.fetch.mockResolvedValueOnce(res(403));
    const out = await applyWorkspaceBindings(base(), { provisionBackingRg: true });
    expect(out.backingRgProvision?.status).toBe('failed');
    expect(methods()).toEqual(['GET']);
  });
});
