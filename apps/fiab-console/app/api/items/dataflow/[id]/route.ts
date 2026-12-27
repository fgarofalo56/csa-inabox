/**
 * Dataflow Gen2 detail. Cosmos-backed in v3.25.
 */
import { NextResponse } from 'next/server';
import { apiError, apiServerError } from '@/lib/api/respond';
import { recordQuerySave } from '@/lib/api/project-saver';
import { withSession } from '@/lib/api/route-toolkit';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { healthTenantDeleteGateById } from '@/app/api/items/_lib/health-tenant-delete';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';



export const GET = withSession<{ id: string }>(async (req, { session: s, params }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, read-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: params.id, itemType: 'dataflow',
      allowReadRoles: true,
      notFound: 'dataflow not found',
    });
    if (denied) return denied;
  }
  try {
    const items = await itemsContainer();
    const { resource } = await items.item(params.id, workspaceId).read<WorkspaceItem>();
    if (!resource || resource.itemType !== 'dataflow') return apiError('dataflow not found', 404);
    return NextResponse.json({
      ok: true,
      dataflow: { id: resource.id, displayName: resource.displayName, description: resource.description },
      definition: (resource.state as any)?.definition || null,
      sink: (resource.state as any)?.sink || null,
      lastRunId: (resource.state as any)?.lastRunId || null,
    });
  } catch (e: any) {
    if (e?.code === 404) return apiError('dataflow not found', 404);
    return apiServerError(e);
  }
});

export const PUT = withSession<{ id: string }>(async (req, { session: s, params }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: params.id, itemType: 'dataflow',
      notFound: 'dataflow not found',
    });
    if (denied) return denied;
  }
  const body = await req.json().catch(() => ({}));
  try {
    const items = await itemsContainer();
    const { resource: existing } = await items.item(params.id, workspaceId).read<WorkspaceItem>();
    if (!existing || existing.itemType !== 'dataflow') return apiError('dataflow not found', 404);
    const next: WorkspaceItem = {
      ...existing,
      displayName: body?.displayName?.trim() || existing.displayName,
      description: 'description' in body ? body.description : existing.description,
      state: {
        ...(existing.state || {}),
        ...(body?.definition !== undefined ? { definition: body.definition } : {}),
        // The Output destination (ADLS / Azure SQL) the Run route compiles into
        // an ADF WranglingDataFlow sink. Persisted alongside the M definition.
        ...(body?.sink !== undefined ? { sink: body.sink } : {}),
      },
      updatedAt: new Date().toISOString(),
    };
    const { resource } = await items.item(existing.id, workspaceId).replace(next);
    // The person who last saved the script answers for what it reads.
    if (resource && body?.definition !== undefined) await recordQuerySave(s, resource, existing);
    return NextResponse.json({ ok: true, dataflow: resource });
  } catch (e: any) { return apiServerError(e); }
});

export const DELETE = withSession<{ id: string }>(async (req, { session: s, params }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: params.id, itemType: 'dataflow',
      notFound: 'dataflow not found',
    });
    if (denied) return denied;
  }
  try {
    const items = await itemsContainer();
    const health = await healthTenantDeleteGateById(items, params.id, workspaceId, s);
    if (health.refusal) return health.refusal;
    await items.item(params.id, workspaceId).delete();
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    if (e?.code === 404) return NextResponse.json({ ok: true });
    return apiServerError(e);
  }
});
