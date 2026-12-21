/**
 * The auto-bind seam: creating a workspace through applyWorkspaceBindings creates its cost center.
 * Breaking values: no cost-center document after the call, a code other than the slug, owners missing the
 * workspace admins, a throw that escapes applyWorkspaceBindings, or the plane-off flag still creating.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/azure/fabric-client', () => ({ assignWorkspaceToCapacity: vi.fn(), FabricError: class FabricError extends Error {} }));
vi.mock('@/lib/azure/purview-client', () => ({
  registerAtlasEntity: vi.fn(), deleteAtlasEntityByQualifiedName: vi.fn(),
  PurviewError: class PurviewError extends Error {}, PurviewNotConfiguredError: class PurviewNotConfiguredError extends Error {},
}));
vi.mock('@/lib/azure/cosmos-client', () => ({ marketplaceListingsContainer: vi.fn() }));
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { async getToken() { return null; } } }));
vi.mock('@azure/identity', () => ({
  ChainedTokenCredential: class { async getToken() { return null; } },
  DefaultAzureCredential: class { async getToken() { return null; } },
  ManagedIdentityCredential: class { async getToken() { return null; } },
}));
vi.mock('@/lib/azure/workspace-identity-client', () => ({
  createWorkspaceUami: vi.fn(), workspaceIdentityConfigGate: vi.fn(() => null), workspaceIdentityMode: vi.fn(() => 'off'),
  workspaceIdentityProvisioningEnabled: vi.fn(() => false), workspaceUamiName: (id: string) => `uami-ws-${id}`,
}));
vi.mock('@/lib/azure/workspace-grants', () => ({ ensureWorkspaceGrants: vi.fn() }));
vi.mock('@/lib/azure/workspace-roles-client', () => ({
  listWorkspaceRoles: vi.fn(async () => [
    { principalId: 'grp-admins', principalType: 'Group', displayName: 'WS Admins', role: 'Admin' },
    { principalId: 'u-viewer', principalType: 'User', displayName: 'Viewer', role: 'Viewer' },
  ]),
}));

const world = vi.hoisted(() => ({ deps: null as unknown }));
vi.mock('../deps', () => ({ getCostCenterDeps: () => world.deps }));

import { applyWorkspaceBindings } from '@/lib/azure/workspace-bindings';
import { listCostCenters } from '../service';
import { makeDeps } from './fixtures';
import type { Workspace } from '@/lib/types/workspace';

const WS = { id: 'ws-77aa88bb', name: 'Finance Ops', tenantId: 'oid-owner', tid: 'tenant-9', ownerOid: 'oid-owner', createdBy: 'o@x.com' } as unknown as Workspace;

beforeEach(() => { world.deps = makeDeps(); delete process.env.LOOM_APIPLANE_ENABLED; });
afterEach(() => { delete process.env.LOOM_APIPLANE_ENABLED; });

describe('applyWorkspaceBindings -> cost center', () => {
  it('creates the center with code = slug in the tenant partition, owners = creator + workspace admins', async () => {
    const out = await applyWorkspaceBindings(WS);
    expect(out.costCenter).toMatchObject({ status: 'created', code: 'finance-ops', id: 'cc-ws-ws-77aa88bb' });
    const centers = await listCostCenters(world.deps as ReturnType<typeof makeDeps>, 'tenant-9');
    const c = centers.find((x) => x.workspaceId === WS.id);
    expect(c?.code).toBe('finance-ops');
    expect(c?.owners.map((o) => o.id).sort()).toEqual(['grp-admins', 'oid-owner']);
    expect(c?.owners.find((o) => o.id === 'grp-admins')?.type).toBe('group');
  });
  it('a second call reports exists and adds nothing', async () => {
    await applyWorkspaceBindings(WS);
    const again = await applyWorkspaceBindings(WS);
    expect(again.costCenter?.status).toBe('exists');
    const centers = await listCostCenters(world.deps as ReturnType<typeof makeDeps>, 'tenant-9');
    expect(centers.filter((c) => c.workspaceId === WS.id)).toHaveLength(1);
  });
  it('a store failure is captured as failed and applyWorkspaceBindings still returns', async () => {
    world.deps = { ...(world.deps as object), store: { list: async () => { throw new Error('cosmos down'); } } };
    const out = await applyWorkspaceBindings(WS);
    expect(out.costCenter).toMatchObject({ status: 'failed', error: 'cosmos down' });
    expect(out.workspaceIdentity?.status).toBe('skipped'); // the rest of the bindings still ran
  });
  it('LOOM_APIPLANE_ENABLED=false skips creation', async () => {
    process.env.LOOM_APIPLANE_ENABLED = 'FALSE';
    const out = await applyWorkspaceBindings(WS);
    expect(out.costCenter?.status).toBe('skipped');
    expect(await listCostCenters(world.deps as ReturnType<typeof makeDeps>, 'tenant-9')).toEqual([]);
  });
});
