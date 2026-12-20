/**
 * The seam `applyWorkspaceBindings` calls (W4-1): resolve the workspace's tenant and admins,
 * then ensure its cost center. Never throws (the workspace create must not fail on it).
 * The backfill uses the same two helpers, so create and backfill cannot disagree.
 */
import { getCostCenterDeps } from './deps';
import { ensureWorkspaceCostCenter } from './auto-bind';
import type { CcPrincipal } from './types';

export interface HookWorkspace {
  id: string;
  name?: string;
  domain?: string;
  /** Owner oid and Cosmos partition (see lib/types/workspace.ts). */
  tenantId: string;
  tid?: string;
  ownerOid?: string;
}

/** The plane partitions by the Entra tenant id (tenantScopeId); legacy workspaces without `tid` use the deployment tenant. */
export function planeTenantFor(ws: Pick<HookWorkspace, 'tid' | 'tenantId'>, env: Record<string, string | undefined> = process.env): string {
  return ws.tid || env.AZURE_TENANT_ID || ws.tenantId;
}

/** Owners = the creator plus every workspace-roles Admin. */
export async function workspaceAdminOwners(ws: HookWorkspace): Promise<CcPrincipal[]> {
  const owners = new Map<string, CcPrincipal>();
  const creator = ws.ownerOid || ws.tenantId;
  owners.set(creator, { id: creator, type: 'user' });
  try {
    const { listWorkspaceRoles } = await import('@/lib/azure/workspace-roles-client');
    for (const r of await listWorkspaceRoles(ws.id)) {
      if (r.role === 'Admin') owners.set(r.principalId, { id: r.principalId, type: r.principalType === 'Group' ? 'group' : 'user', displayName: r.displayName });
    }
  } catch { /* the creator alone is still a valid owner set; backfill re-reads roles later */ }
  return [...owners.values()];
}

export type WorkspaceCostCenterStatus =
  | { status: 'created' | 'exists'; id: string; code: string; at: string }
  | { status: 'skipped' | 'failed'; error: string; at: string };

export async function applyWorkspaceCostCenter(ws: HookWorkspace): Promise<WorkspaceCostCenterStatus> {
  const at = new Date().toISOString();
  // Same default as the registry: only the literal "false" turns the plane off.
  if ((process.env.LOOM_APIPLANE_ENABLED ?? 'true').toLowerCase() === 'false') {
    return { status: 'skipped', error: 'LOOM_APIPLANE_ENABLED is false; the backfill creates the center once the plane is enabled.', at };
  }
  try {
    const r = await ensureWorkspaceCostCenter(getCostCenterDeps(), planeTenantFor(ws), ws, await workspaceAdminOwners(ws), ws.ownerOid || ws.tenantId);
    return { status: r.status, id: r.id, code: r.code, at };
  } catch (e) {
    return { status: 'failed', error: (e instanceof Error ? e.message : String(e)).slice(0, 300), at };
  }
}
