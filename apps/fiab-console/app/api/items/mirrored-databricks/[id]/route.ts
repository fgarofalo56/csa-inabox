/**
 * Mirrored Databricks detail / delete.
 */
import { NextRequest, NextResponse } from 'next/server';
import { apiError, apiServerError } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { healthTenantDeleteGateById } from '@/app/api/items/_lib/health-tenant-delete';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';



export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, read-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'mirrored-databricks',
      allowReadRoles: true,
      notFound: 'mirrored databricks catalog not found',
    });
    if (denied) return denied;
  }
  try {
    const items = await itemsContainer();
    const { resource } = await items.item((await ctx.params).id, workspaceId).read<WorkspaceItem>();
    if (!resource || resource.itemType !== 'mirrored-databricks') return apiError('mirrored databricks catalog not found', 404);
    return NextResponse.json({
      ok: true,
      mirror: {
        id: resource.id,
        displayName: resource.displayName,
        description: resource.description,
        catalogName: (resource.state as any)?.catalogName,
        hostname: (resource.state as any)?.hostname,
        mirrorMode: (resource.state as any)?.mirrorMode || 'AllTables',
      },
    });
  } catch (e: any) {
    if (e?.code === 404) return apiError('mirrored databricks catalog not found', 404);
    return apiServerError(e);
  }
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'mirrored-databricks',
      notFound: 'mirrored databricks catalog not found',
    });
    if (denied) return denied;
  }
  try {
    const items = await itemsContainer();
    const health = await healthTenantDeleteGateById(items, (await ctx.params).id, workspaceId, s);
    if (health.refusal) return health.refusal;
    await items.item((await ctx.params).id, workspaceId).delete();
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    if (e?.code === 404) return NextResponse.json({ ok: true });
    return apiServerError(e);
  }
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'mirrored-databricks',
      notFound: 'mirrored databricks catalog not found',
    });
    if (denied) return denied;
  }
  const body = await req.json().catch(() => ({}));
  try {
    const items = await itemsContainer();
    const { resource: existing } = await items.item((await ctx.params).id, workspaceId).read<WorkspaceItem>();
    if (!existing || existing.itemType !== 'mirrored-databricks') return apiError('mirrored databricks catalog not found', 404);
    const next: WorkspaceItem = {
      ...existing,
      displayName: body?.displayName ?? existing.displayName,
      description: body?.description ?? existing.description,
      state: {
        ...(existing.state || {}),
        ...(body?.catalogName !== undefined && { catalogName: body.catalogName }),
        ...(body?.hostname !== undefined && { hostname: body.hostname }),
        ...(body?.mirrorMode !== undefined && { mirrorMode: body.mirrorMode }),
      },
      updatedAt: new Date().toISOString(),
    };
    const { resource } = await items.item(existing.id, workspaceId).replace(next);
    return NextResponse.json({ ok: true, mirror: resource });
  } catch (e: any) { return apiServerError(e); }
}
