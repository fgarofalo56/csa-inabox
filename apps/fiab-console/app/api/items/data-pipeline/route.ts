/**
 * Data pipeline list + create.
 *
 * GET  /api/items/data-pipeline?workspaceId=...   — list pipelines in this Loom workspace
 * POST /api/items/data-pipeline?workspaceId=...   — create
 *   body: { displayName, description?, definition?: { activities: [...] } }
 *
 * v3.25: In Loom's Azure-native model, "data pipeline" maps to an ADF
 * pipeline in the loom-managed Data Factory. The Cosmos workspace-item
 * tracks the Loom-side reference + Loom workspace association; the
 * underlying execution surface is ADF. This preserves the Fabric-parity
 * UX (workspace dropdown, create+save+run inside Loom) while running
 * on the customer's deployed ADF.
 */
import { NextRequest, NextResponse } from 'next/server';
import { apiError, apiServerError } from '@/lib/api/respond';
import { adfRecord, saveAdfObject } from '@/lib/api/adf-definition-access';
import { withSession } from '@/lib/api/route-toolkit';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { adfConfigGate, upsertPipeline } from '@/lib/azure/adf-client';
import { itemAdfPipelineName } from '@/lib/azure/backing-name';
import { toAdfWireShape } from '@/lib/azure/pipeline-binding';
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
      query: 'SELECT * FROM c WHERE c.workspaceId = @w AND c.itemType = @t AND (NOT IS_DEFINED(c.state._recycled) OR c.state._recycled = null) ORDER BY c.updatedAt DESC',
      parameters: [{ name: '@w', value: workspaceId }, { name: '@t', value: 'data-pipeline' }],
    }, { partitionKey: workspaceId }).fetchAll();
    return NextResponse.json({
      ok: true, workspaceId,
      pipelines: resources.map(r => ({
        id: r.id,
        displayName: r.displayName,
        description: r.description,
        adfPipelineName: (r.state as any)?.adfPipelineName,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (e: any) { return apiServerError(e); }
});

export const POST = withSession(async (req: NextRequest, { session: s }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  const body = await req.json().catch(() => ({}));
  const displayName = String(body?.displayName || '').trim();
  if (!displayName) return apiError('displayName required', 400);
  try {
    const denied = await authorizeWorkspace(s, workspaceId);
    if (denied) return denied;

    // 1. Create the ADF pipeline (real Azure resource)
    const itemId = crypto.randomUUID();
    const adfName = itemAdfPipelineName(displayName, itemId);
    const gate = adfConfigGate();
    if (!gate) {
      const properties = body?.definition?.properties ? toAdfWireShape(body.definition.properties) : { activities: [] };
      try {
        const r = await saveAdfObject(s, { id: itemId, workspaceId }, 'pipeline', adfName, properties, () => upsertPipeline(adfName, { name: adfName, properties }), { unsaved: true }); if ('denied' in r) return r.denied;
      } catch (e: any) { return apiError(`ADF write failed: ${e?.message || e}`, 502); }
    }

    // 2. Create the Loom-side Cosmos item
    const items = await itemsContainer();
    const now = new Date().toISOString();
    const item: WorkspaceItem = {
      id: itemId,
      workspaceId,
      itemType: 'data-pipeline',
      displayName,
      description: body?.description,
      state: { ...(gate ? {} : { adfPipelineName: adfName, ...adfRecord(adfName) }), definition: body?.definition },
      createdBy: s.claims.upn || s.claims.email || s.claims.oid,
      createdAt: now,
      updatedAt: now,
    };
    const { resource } = await items.items.create(item);
    return NextResponse.json({
      ok: true, pipeline: resource, adfPublished: !gate,
      ...(gate ? {
        gate: {
          reason: `ADF not configured (missing ${gate.missing}): pipeline saved to Loom only.`,
          remediation: 'Set LOOM_ADF_NAME, LOOM_DLZ_RG, LOOM_SUBSCRIPTION_ID and grant the Console UAMI Data Factory Contributor to publish.',
        },
      } : {}),
    });
  } catch (e: any) { return apiServerError(e); }
});
