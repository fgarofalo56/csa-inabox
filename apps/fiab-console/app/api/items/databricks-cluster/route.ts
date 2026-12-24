/**
 * GET  /api/items/databricks-cluster                 → { ok, clusters }
 * POST /api/items/databricks-cluster body { spec }   → { ok, cluster_id }
 */
import { NextRequest, NextResponse } from 'next/server';
import { withDlzAccess, withSession } from '@/lib/api/route-toolkit';
import { listClusters, createCluster, isAllPurposeCluster } from '@/lib/azure/databricks-client';
import { clampAutotermination } from '@/lib/databricks/autotermination';
import { databricksClusterLogConf } from '@/lib/spark/config-presets';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async () => {
  try {
    const clusters = (await listClusters()).filter(isAllPurposeCluster);
    return NextResponse.json({ ok: true, clusters });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: e?.message || String(e) },
      { status: e?.status === 403 ? 403 : 502 },
    );
  }
});

export const POST = withDlzAccess('scaling', async (req: NextRequest) => {
  const body = await req.json().catch(() => ({}));
  const spec = body?.spec ?? body;
  if (!spec?.cluster_name || !spec?.node_type_id || !spec?.spark_version) {
    return NextResponse.json(
      { ok: false, error: 'spec.cluster_name, node_type_id, spark_version are required' },
      { status: 400 },
    );
  }
  // Stamp the Loom hygiene/cost tags (preserve any the client already set) and
  // inject honest log delivery when LOOM_DATABRICKS_CLUSTER_LOG_PATH is set —
  // so every editor-created cluster is Loom-managed + auditable, matching the
  // compute-targets create path.
  // Never an immortal cluster: missing/0 -> 30, else clamped to 10..120 (#5613).
  const requestedAutoterm = spec.autotermination_minutes;
  spec.autotermination_minutes = clampAutotermination(requestedAutoterm);
  spec.custom_tags = { 'loom-managed': 'true', ...(spec.custom_tags || {}) };
  if (!spec.cluster_log_conf) {
    const logConf = databricksClusterLogConf();
    if (logConf) spec.cluster_log_conf = logConf;
  }
  try {
    const r = await createCluster(spec);
    return NextResponse.json({
      ok: true,
      ...r,
      autoterminationApplied: spec.autotermination_minutes,
      autoterminationClamped: spec.autotermination_minutes !== Number(requestedAutoterm),
    });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: e?.message || String(e) },
      { status: e?.status === 403 ? 403 : 502 },
    );
  }
});
