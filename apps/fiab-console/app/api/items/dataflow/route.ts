/**
 * Dataflow Gen2 list + create.
 * GET  /api/items/dataflow?workspaceId=...   — list Loom dataflows
 * POST /api/items/dataflow?workspaceId=...   — create
 *
 * Cosmos-backed. Dataflow Gen2 maps to an ADF Mapping Data Flow inside the
 * loom-managed Data Factory. Create+save+list live here; Refresh dispatches
 * to the ADF Mapping Data Flow via POST /api/items/dataflow/[id]/refresh.
 */
import { NextResponse } from 'next/server';
import { apiError, apiServerError } from '@/lib/api/respond';
import { recordQuerySave } from '@/lib/api/project-saver';
import { withSession } from '@/lib/api/route-toolkit';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async (req, { session: s }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  try {
    const denied = await authorizeWorkspace(s, workspaceId, { allowReadRoles: true });
    if (denied) return denied;
    const items = await itemsContainer();
    const { resources } = await items.items.query<WorkspaceItem>({
      query: 'SELECT * FROM c WHERE c.workspaceId = @w AND c.itemType = @t ORDER BY c.updatedAt DESC',
      parameters: [{ name: '@w', value: workspaceId }, { name: '@t', value: 'dataflow' }],
    }, { partitionKey: workspaceId }).fetchAll();
    return NextResponse.json({
      ok: true, workspaceId,
      dataflows: resources.map(r => ({
        id: r.id, displayName: r.displayName, description: r.description,
        createdAt: r.createdAt, updatedAt: r.updatedAt,
      })),
    });
  } catch (e: any) { return apiServerError(e); }
});

export const POST = withSession(async (req, { session: s }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  const body = await req.json().catch(() => ({}));
  const displayName = String(body?.displayName || '').trim();
  if (!displayName) return apiError('displayName required', 400);
  try {
    const denied = await authorizeWorkspace(s, workspaceId);
    if (denied) return denied;
    const items = await itemsContainer();
    const now = new Date().toISOString();
    const item: WorkspaceItem = {
      id: crypto.randomUUID(), workspaceId, itemType: 'dataflow',
      displayName, description: body?.description,
      state: { definition: body?.definition || {} },
      createdBy: s.claims.upn || s.claims.email || s.claims.oid,
      createdAt: now, updatedAt: now,
    };
    const { resource } = await items.items.create(item);
    if (resource) await recordQuerySave(s, resource, null);
    return NextResponse.json({ ok: true, dataflow: resource });
  } catch (e: any) { return apiServerError(e); }
});
