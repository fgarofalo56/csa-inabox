/**
 * GET  /api/admin/scaling/databricks-cluster — list clusters + their current node spec.
 * POST /api/admin/scaling/databricks-cluster — { cluster_id, node_type_id?, num_workers?, autoscale? }
 *
 * Real Databricks REST POST /api/2.0/clusters/edit.
 *
 * Edits require the cluster to be RUNNING or TERMINATED; the route surfaces
 * Databricks' precise INVALID_STATE messages verbatim if hit.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  listClusters, listNodeTypes, editCluster, getCluster, isAllPurposeCluster,
} from '@/lib/azure/databricks-client';
import { withDlzAccess } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withDlzAccess('scaling', async (_req: NextRequest, { session: s }) => {
  if (!process.env.LOOM_DATABRICKS_HOSTNAME) {
    return NextResponse.json({ ok: false, error: 'Databricks not configured' }, { status: 503 });
  }
  try {
    const [all, nodeTypes] = await Promise.all([listClusters(), listNodeTypes()]);
    // #5691: clusters/list also returns every recently-run JOB cluster (terminated, not
    // editable). Only all-purpose clusters can be resized here; say how many were left out.
    const clusters = all.filter(isAllPurposeCluster);
    return NextResponse.json({
      ok: true,
      clusters,
      jobClustersHidden: all.length - clusters.length,
      nodeTypes: nodeTypes.map(n => ({
        id: n.node_type_id,
        memoryMb: n.memory_mb,
        cores: n.num_cores,
        category: n.category,
      })),
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withDlzAccess('scaling', async (req: NextRequest) => {
  const body = await req.json().catch(() => ({})) as {
    cluster_id?: string;
    node_type_id?: string;
    num_workers?: number;
    autoscale?: { min_workers: number; max_workers: number };
    autotermination_minutes?: number;
  };
  if (!body?.cluster_id) return NextResponse.json({ ok: false, error: 'cluster_id required' }, { status: 400 });
  try {
    const existing = await getCluster(body.cluster_id);
    if (!isAllPurposeCluster(existing)) {
      return NextResponse.json({
        ok: false,
        error: `Cluster ${body.cluster_id} is a ${existing.cluster_source} (job) cluster, not an all-purpose cluster. Job clusters are created per run and cannot be resized here; edit the job's cluster spec instead.`,
      }, { status: 400 });
    }
    await editCluster(body.cluster_id, {
      cluster_name: existing.cluster_name || 'loom-cluster',
      spark_version: existing.spark_version || '14.3.x-scala2.12',
      node_type_id: body.node_type_id || existing.node_type_id || 'Standard_DS3_v2',
      num_workers: body.num_workers ?? existing.num_workers,
      autoscale: body.autoscale ?? existing.autoscale as any,
      autotermination_minutes: body.autotermination_minutes ?? existing.autotermination_minutes,
      driver_node_type_id: existing.driver_node_type_id,
      data_security_mode: existing.data_security_mode,
    });
    return NextResponse.json({
      ok: true,
      cluster_id: body.cluster_id,
      node_type_id: body.node_type_id || existing.node_type_id,
      num_workers: body.num_workers ?? existing.num_workers,
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
