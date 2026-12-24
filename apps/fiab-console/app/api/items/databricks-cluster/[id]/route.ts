/**
 * GET    /api/items/databricks-cluster/[id]?clusterId=abc  → { ok, cluster }
 * PATCH  /api/items/databricks-cluster/[id]?clusterId=abc  body { spec }
 *   → { ok }   (POST /api/2.0/clusters/edit — change name/node type/runtime/
 *                workers/autoscale/autotermination on an existing cluster)
 * DELETE /api/items/databricks-cluster/[id]?clusterId=abc&permanent=true
 *   → { ok }
 */
import { NextRequest, NextResponse } from 'next/server';
import { withDlzAccess, withSession } from '@/lib/api/route-toolkit';
import {
  getCluster,
  editCluster,
  terminateCluster,
  permanentDeleteCluster,
} from '@/lib/azure/databricks-client';
import { clampAutotermination } from '@/lib/databricks/autotermination';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function clusterIdFrom(req: NextRequest): string | null {
  return req.nextUrl.searchParams.get('clusterId');
}

export const GET = withSession(async (req: NextRequest) => {
  const cid = clusterIdFrom(req);
  if (!cid) return NextResponse.json({ ok: false, error: 'clusterId is required' }, { status: 400 });
  try {
    const cluster = await getCluster(cid);
    return NextResponse.json({ ok: true, cluster });
  } catch (e: any) {
    const status = e?.status === 404 ? 404 : e?.status === 403 ? 403 : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

export const PATCH = withDlzAccess('scaling', async (req: NextRequest) => {
  const cid = clusterIdFrom(req);
  if (!cid) return NextResponse.json({ ok: false, error: 'clusterId is required' }, { status: 400 });
  const body = await req.json().catch(() => ({}));
  const spec = body?.spec ?? body;
  if (!spec?.cluster_name || !spec?.node_type_id || !spec?.spark_version) {
    return NextResponse.json(
      { ok: false, error: 'spec.cluster_name, node_type_id, spark_version are required' },
      { status: 400 },
    );
  }
  // An edit must not be able to remove auto-termination either (#5613).
  // A PATCH that sends NO usable value leaves the cluster's EXISTING setting
  // alone (clusters/edit replaces the whole spec, so we carry it over); a value
  // that is sent is clamped, and `autoterminationApplied` reports what was used (#5621).
  const sent = spec.autotermination_minutes;
  const sentUsable = sent !== undefined && sent !== null && sent !== '';
  try {
    if (sentUsable) {
      spec.autotermination_minutes = clampAutotermination(sent);
    } else {
      const existing = await getCluster(cid);
      if (existing?.autotermination_minutes !== undefined) {
        spec.autotermination_minutes = existing.autotermination_minutes;
      } else {
        delete spec.autotermination_minutes;
      }
    }
    // Databricks /clusters/edit only succeeds when the cluster is RUNNING or
    // TERMINATED; any other state returns 400 INVALID_STATE. We let the real
    // API surface that error verbatim rather than guessing client-side.
    await editCluster(cid, spec);
    return NextResponse.json({
      ok: true,
      autoterminationApplied: spec.autotermination_minutes ?? null,
      autoterminationClamped: sentUsable && spec.autotermination_minutes !== Number(sent),
    });
  } catch (e: any) {
    const status = e?.status === 404 ? 404 : e?.status === 403 ? 403 : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

export const DELETE = withDlzAccess('scaling', async (req: NextRequest) => {
  const cid = clusterIdFrom(req);
  if (!cid) return NextResponse.json({ ok: false, error: 'clusterId is required' }, { status: 400 });
  const permanent = req.nextUrl.searchParams.get('permanent') === 'true';
  try {
    if (permanent) await permanentDeleteCluster(cid);
    else await terminateCluster(cid);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    const status = e?.status === 403 ? 403 : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
