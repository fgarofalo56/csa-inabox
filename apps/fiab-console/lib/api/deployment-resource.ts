/** Which Azure resources a request may name: the ones in the deployment's own inventory. */
import { NextResponse } from 'next/server';
import { parseArmResourceId } from '@/lib/azure/arm-scope-segment';
import { readResourceInventory } from '@/lib/azure/monitor-client';

/**
 * A 403 when `resourceId` is not a resource of this deployment (or a child of
 * one), a 503 when the inventory is too incomplete to tell, else null. A malformed id throws a 400-status error. Reads the cached
 * inventory; sends nothing to the named resource.
 */
export async function denyUnlessDeploymentResource(resourceId: string): Promise<NextResponse | null> {
  const id = parseArmResourceId(resourceId, 'resource id').id.toLowerCase();
  const { resources, complete } = await readResourceInventory();
  const owned = resources.some((r) => {
    const own = r.id.toLowerCase();
    return id === own || id.startsWith(`${own}/`);
  });
  if (owned) return null;
  if (!complete) {
    return NextResponse.json({
      ok: false,
      code: 'inventory_incomplete',
      error: 'The list of resources in this deployment is incomplete, so Loom could not check whether this resource is part of it. Try again in a few minutes.',
    }, { status: 503 });
  }
  return NextResponse.json({
    ok: false,
    code: 'not_deployment_resource',
    error: 'This resource is not part of this deployment. Pick a resource from the inventory; one that was just created appears after the next refresh.',
  }, { status: 403 });
}
