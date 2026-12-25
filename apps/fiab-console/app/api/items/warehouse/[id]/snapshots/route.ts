/**
 * GET  /api/items/warehouse/[id]/snapshots?container=&tablePath=
 *   Lists a Delta table's recoverable SNAPSHOTS — its committed versions and
 *   the `*.checkpoint.parquet` consistency snapshots — read directly from
 *   `_delta_log` on ADLS Gen2. No engine required, zero Fabric dependency.
 *
 * POST /api/items/warehouse/[id]/snapshots
 *   { container, tablePath, targetPath?, version? }
 *   Creates a point-in-time SNAPSHOT of the table as a zero-copy Delta SHALLOW
 *   CLONE (a read-only point-in-time copy — Fabric "warehouse snapshot"
 *   semantics) on a Databricks SQL Warehouse. Honest-gates when Databricks is
 *   not configured; the snapshot LIST above still works.
 *
 * Fabric parity: Azure-native equivalent of Fabric Warehouse snapshots.
 *   https://learn.microsoft.com/fabric/data-warehouse/warehouse-snapshot
 *   https://learn.microsoft.com/azure/databricks/delta/clone
 */

import { NextRequest } from 'next/server';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { usableWarehouse } from '@/lib/api/databricks-access';
import { databricksConfigGate, executeStatement } from '@/lib/azure/databricks-client';
import { admitLakePath } from '@/lib/api/dq-access';
import { listDeltaVersions, listDeltaCheckpoints, cleanTablePath, isKnownContainer } from '@/lib/azure/delta-history';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async (req: NextRequest, { session }) => {

  const container = req.nextUrl.searchParams.get('container') || '';
  const tablePath = cleanTablePath(req.nextUrl.searchParams.get('tablePath') || '');
  if (!container || !tablePath) return apiError('container and tablePath are required', 400);
  if (!isKnownContainer(container)) return apiError(`unknown container: ${container}`, 404);

  try {
    const table = await admitLakePath(session, container, tablePath);
    if (table.denied) return table.denied;
    const [versions, checkpoints] = await Promise.all([
      listDeltaVersions(container, table.at.path),
      listDeltaCheckpoints(container, table.at.path).catch(() => []),
    ]);
    return apiOk({ container, table: table.at.path, versions, checkpoints });
  } catch (e: any) {
    if (e?.statusCode === 404) {
      return apiError(
        `No _delta_log under ${tablePath}/_delta_log — not a Delta table, or not materialized yet.`,
        404, { code: 'not_delta' },
      );
    }
    return apiServerError(e, 'Failed to list snapshots', 'list_failed');
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {

  const body = await req.json().catch(() => ({}));
  const container = String(body?.container || '');
  const tablePath = cleanTablePath(String(body?.tablePath || ''));
  const version = body?.version === undefined || body?.version === null ? undefined : Number(body.version);
  if (!isKnownContainer(container)) return apiError(`unknown container: ${container}`, 404);
  if (!tablePath) return apiError('invalid tablePath', 400);
  if (version !== undefined && (!Number.isInteger(version) || version < 0)) {
    return apiError('version must be a non-negative integer', 400);
  }
  // Default snapshot target: <table>_snapshot_<utc>; a caller-supplied path is
  // validated + traversal-checked just like the source.
  const targetPath = body?.targetPath
    ? cleanTablePath(String(body.targetPath))
    : `${tablePath}_snapshot_${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
  if (!targetPath) return apiError('invalid targetPath', 400);
  const source = await admitLakePath(session, container, tablePath);
  if (source.denied) return source.denied;
  const target = await admitLakePath(session, container, targetPath, true);
  if (target.denied) return target.denied;

  const gate = databricksConfigGate();
  if (gate) {
    return apiError(
      `Set ${gate.missing} to create snapshots. A zero-copy Delta snapshot (SHALLOW CLONE) runs on a Databricks SQL Warehouse — Synapse Serverless cannot. The snapshot list (GET) still works without Databricks.`,
      503, { gated: true, code: 'no_databricks' },
    );
  }
  let warehouseId: string;
  try {
    const wh = await usableWarehouse(session);
    if (!wh) return apiError('Databricks has no SQL Warehouse to create the snapshot. Create one (Compute → SQL Warehouses).', 503, { gated: true, code: 'no_warehouse' });
    if (wh.denied) return wh.denied;
    warehouseId = wh.id;
  } catch (e) {
    return apiServerError(e, 'Failed to resolve a Databricks warehouse', 'setup_failed');
  }

  const asOf = version !== undefined ? ` VERSION AS OF ${version}` : '';
  const sql = `CREATE TABLE delta.\`${target.at.abfss}\` SHALLOW CLONE delta.\`${source.at.abfss}\`${asOf}`;
  try {
    const result = await executeStatement(warehouseId, sql);
    return apiOk({
      container, source: source.at.path, snapshot: target.at.path, version: version ?? null, sql, result,
    });
  } catch (e) {
    return apiServerError(e, 'Snapshot creation failed', 'snapshot_failed');
  }
});
