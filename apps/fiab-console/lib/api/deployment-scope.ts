/**
 * Which Azure resources a request may name: the deployment's own for any user,
 * any other for a tenant admin. A refusal is decided from the cached inventory,
 * so nothing is sent to the named resource.
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyUnlessDeploymentResource } from '@/lib/api/deployment-resource';
import { parseArmResourceId } from '@/lib/azure/arm-scope-segment';
import { listResources } from '@/lib/azure/monitor-client';

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Null for a tenant admin, for `configured` (the resource this deployment is
 * set up with) and its children, and for a resource in the inventory.
 */
export async function denyForeignResource(
  session: SessionPayload, resourceId: string, configured?: string,
): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  try {
    const { id } = parseArmResourceId(resourceId, 'resource id');
    if (configured && (sameId(id, configured) || id.toLowerCase().startsWith(`${configured.toLowerCase()}/`))) return null;
    return await denyUnlessDeploymentResource(id);
  } catch (e: any) {
    if (e?.status !== 400) throw e;
    return NextResponse.json({ ok: false, error: e.message }, { status: 400 });
  }
}

/** The id of the deployment's resource of `type` named `name`, or null. */
export async function deploymentResourceId(type: string, name: string): Promise<string | null> {
  return (await listResources()).find((r) => sameId(r.type, type) && sameId(r.name, name))?.id ?? null;
}

/** Null when `resourceGroup` is one of `own` or the caller is a tenant admin. */
export function denyForeignResourceGroup(
  session: SessionPayload, resourceGroup: string, own: readonly string[],
): NextResponse | null {
  if (own.some((rg) => sameId(rg, resourceGroup))) return null;
  return requireTenantAdmin(session, {
    reason: 'This resource group is not part of this deployment, so only a tenant admin can read it.',
    remediation: 'Pick a resource group of this deployment, or ask a tenant admin.',
  });
}
