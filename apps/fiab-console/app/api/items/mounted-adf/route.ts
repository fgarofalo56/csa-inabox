/**
 * Mounted ADF list + create.
 *
 * A Loom "Mounted Data Factory" item stores a reference (subscriptionId,
 * resourceGroup, factoryName) so Loom can drive an existing ADF's pipelines
 * without copying them into Fabric. Detail routes call ARM REST against the
 * referenced factory.
 */
import { NextRequest, NextResponse } from 'next/server';
import { apiError, apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { ADF_FACTORY_BINDING_KEY, factoryKey, isDeploymentFactory } from '@/lib/azure/adf-factory-context';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async (req: NextRequest, { session: s }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  try {
    const denied = await authorizeWorkspace(s, workspaceId, { allowReadRoles: true });
    if (denied) return denied;
    const items = await itemsContainer();
    const { resources } = await items.items.query<WorkspaceItem>({
      query: 'SELECT * FROM c WHERE c.workspaceId = @w AND c.itemType = @t ORDER BY c.updatedAt DESC',
      parameters: [{ name: '@w', value: workspaceId }, { name: '@t', value: 'mounted-adf' }],
    }, { partitionKey: workspaceId }).fetchAll();
    return NextResponse.json({
      ok: true, workspaceId,
      mounts: resources.map(r => ({
        id: r.id, displayName: r.displayName, description: r.description,
        subscriptionId: (r.state as any)?.subscriptionId,
        resourceGroup: (r.state as any)?.resourceGroup,
        factoryName: (r.state as any)?.factoryName,
        createdAt: r.createdAt, updatedAt: r.updatedAt,
      })),
    });
  } catch (e: any) { return apiServerError(e); }
});

export const POST = withSession(async (req: NextRequest, { session: s }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  const body = await req.json().catch(() => ({}));
  const displayName = String(body?.displayName || '').trim();
  const subscriptionId = String(body?.subscriptionId || '').trim();
  const resourceGroup = String(body?.resourceGroup || '').trim();
  const factoryName = String(body?.factoryName || '').trim();
  if (!displayName) return apiError('displayName required', 400);
  if (!subscriptionId) return apiError('subscriptionId required', 400);
  if (!resourceGroup) return apiError('resourceGroup required', 400);
  if (!factoryName) return apiError('factoryName required', 400);
  const ref = { subscriptionId, resourceGroup, factoryName };
  const ownFactory = isDeploymentFactory(ref);
  if (!ownFactory) {
    const denied = requireTenantAdmin(s, {
      reason: 'Mounting a Data Factory other than the one this deployment uses is restricted to tenant admins.',
    });
    if (denied) return denied;
  }
  try {
    const denied = await authorizeWorkspace(s, workspaceId);
    if (denied) return denied;
    const items = await itemsContainer();
    const now = new Date().toISOString();
    const item: WorkspaceItem = {
      id: crypto.randomUUID(), workspaceId, itemType: 'mounted-adf',
      displayName, description: body?.description,
      state: { ...ref, ...(ownFactory ? {} : { [ADF_FACTORY_BINDING_KEY]: factoryKey(ref) }) },
      createdBy: s.claims.upn || s.claims.email || s.claims.oid,
      createdAt: now, updatedAt: now,
    };
    const { resource } = await items.items.create(item);
    return NextResponse.json({ ok: true, mount: resource });
  } catch (e: any) { return apiServerError(e); }
});
