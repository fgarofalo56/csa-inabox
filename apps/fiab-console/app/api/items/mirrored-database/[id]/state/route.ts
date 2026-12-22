/**
 * POST /api/items/mirrored-database/[id]/state?workspaceId=...
 *   body: { action: 'start' | 'stop' }
 *
 * Start runs the REAL Azure-native mirror (no Fabric): it reads the mirror's
 * stored source config, enables the source change feed, snapshots each table to
 * ADLS Bronze, and persists real per-table metrics. Stop marks the mirror
 * Stopped (the change feed + landed data remain). See lib/azure/mirror-engine.ts.
 */
import { NextResponse } from 'next/server';
import { apiError, apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { runMirrorSnapshot, type MirrorSource, type MirrorTableSpec, type MirrorTableResult } from '@/lib/azure/mirror-engine';
// This is the SECOND Start path for `mirrored-database` (the other is
// /[id]/lifecycle). Both must bind the operator's stored connection credential
// — fixing only one would leave the "collected but never consumed" bug alive on
// whichever path the UI happens to call.
import { withSourceAuth } from '@/lib/azure/connection-auth';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Snapshotting several tables (TDS read + ADLS write each) can take a while.
export const maxDuration = 300;



/** Resolve the mirror's source config from item.state (with definition fallback). */
function sourceFromState(state: Record<string, any>): MirrorSource {
  const def = state?.definition?.properties?.source?.typeProperties || {};
  const tables: MirrorTableSpec[] = Array.isArray(state?.tables)
    ? state.tables.filter((t: any) => t?.schema && t?.table).map((t: any) => ({ schema: String(t.schema), table: String(t.table) }))
    : [];
  return {
    sourceType: String(state?.sourceType || state?.definition?.properties?.source?.type || ''),
    server: String(state?.server || def.server || ''),
    database: String(state?.database || def.database || ''),
    tables,
  };
}

export const POST = withSession(async (req, { session: s, params }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: params.id, itemType: 'mirrored-database',
      notFound: 'mirrored database not found',
    });
    if (denied) return denied;
  }
  const body = await req.json().catch(() => ({}));
  const action = body?.action;
  if (action !== 'start' && action !== 'stop') return apiError("action must be 'start' or 'stop'", 400);

  try {
    const items = await itemsContainer();
    const { resource: existing } = await items.item(params.id, workspaceId).read<WorkspaceItem>();
    if (!existing || existing.itemType !== 'mirrored-database') return apiError('mirrored database not found', 404);
    const state = (existing.state || {}) as Record<string, any>;

    if (action === 'stop') {
      const next: WorkspaceItem = {
        ...existing,
        state: { ...state, mirroringStatus: 'Stopped', lastStateChange: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
      };
      await items.item(existing.id, workspaceId).replace(next);
      return NextResponse.json({ ok: true, action, status: { mirroringStatus: 'Stopped' }, note: 'Mirror stopped. The change feed and landed snapshots remain; Start to re-sync.' });
    }

    // ---- start: run the real Azure-native mirror ----
    // Bind the mirror's stored Loom Connection (Key Vault-backed) so the engine
    // reads the source as the identity the operator configured, not the UAMI.
    const { src, descriptor: sourceAuth } = await withSourceAuth(
      s.claims.oid, sourceFromState(state), state.connectionId ? String(state.connectionId) : undefined,
    );
    // Per-table watermarks from the prior run let the SQL family sync only the
    // changes since last Start (incremental); the first run has none → snapshot.
    const prevTableStatus = (Array.isArray(state.tablesStatus) ? state.tablesStatus : []) as MirrorTableResult[];
    // N6 — enforce the ODCS contracts bound to this mirror at ingestion.
    const run = await runMirrorSnapshot(existing.id, workspaceId, src, prevTableStatus, { tenantId: s.claims.oid });

    const mirroringStatus = run.status === 'Running' ? 'Running' : run.status === 'Gated' ? 'NotStarted' : 'Error';
    const next: WorkspaceItem = {
      ...existing,
      state: {
        ...state,
        mirroringStatus,
        lastStateChange: new Date().toISOString(),
        tablesStatus: run.tables,
        // `sourceAuth` is the NON-SECRET descriptor — no credential material here.
        lastRun: { at: new Date().toISOString(), status: run.status, engine: run.engine, cdcName: run.cdcName, basePath: run.basePath, note: run.note, error: run.error, gate: run.gate, changeFeed: run.changeFeed, sourceAuth },
      },
      updatedAt: new Date().toISOString(),
    };
    await items.item(existing.id, workspaceId).replace(next);

    if (run.status === 'Gated') {
      return NextResponse.json({ ok: false, action, status: { mirroringStatus }, gate: run.gate, note: run.note, sourceAuth }, { status: 200 });
    }
    return NextResponse.json({
      ok: run.ok,
      action,
      status: { mirroringStatus },
      tables: run.tables,
      engine: run.engine,
      cdcName: run.cdcName,
      changeFeed: run.changeFeed,
      basePath: run.basePath,
      note: run.note,
      error: run.error,
      // Which identity read the source. Non-secret by construction.
      sourceAuth,
    });
  } catch (e: any) { return ownStoreResponse(e) ?? apiServerError(e); }
});
