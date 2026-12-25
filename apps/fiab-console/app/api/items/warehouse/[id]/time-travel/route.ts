/**
 * GET  /api/items/warehouse/[id]/time-travel?container=&tablePath=
 *   Lists committed Delta versions for a table by reading its `_delta_log`
 *   directly from ADLS Gen2 — no engine required, zero Fabric dependency.
 *
 * POST /api/items/warehouse/[id]/time-travel
 *   { container, tablePath, mode: 'version'|'timestamp', version?, timestamp? }
 *   Runs the REAL Delta time-travel read and returns the rows as they existed
 *   at that point:
 *     version   → SELECT * FROM delta.`<abfss>` VERSION AS OF <n> LIMIT 100
 *     timestamp → SELECT * FROM delta.`<abfss>` TIMESTAMP AS OF '<ts>' LIMIT 100
 *   Executes on a Databricks SQL Warehouse — the Azure-native engine that
 *   speaks Delta time-travel SQL (Synapse Serverless does not). Honest-gates
 *   when Databricks is not configured; the version LIST above still works.
 *
 * Fabric parity: this is the Azure-native equivalent of the Warehouse
 * `OPTION (FOR TIMESTAMP AS OF …)` statement-level time travel.
 *   https://learn.microsoft.com/fabric/data-warehouse/time-travel
 *   https://learn.microsoft.com/azure/databricks/delta/history
 */

import { NextRequest } from 'next/server';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { usableWarehouse } from '@/lib/api/databricks-access';
import { databricksConfigGate, executeStatement } from '@/lib/azure/databricks-client';
import { admitLakePath } from '@/lib/api/dq-access';
import { listDeltaVersions, cleanTablePath, isKnownContainer } from '@/lib/azure/delta-history';
import { escapeSparkSqlLiteral } from '@/lib/sql/quoting';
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
    const versions = await listDeltaVersions(container, table.at.path);
    return apiOk({ container, table: table.at.path, versions });
  } catch (e: any) {
    if (e?.statusCode === 404) {
      return apiError(
        `No _delta_log under ${tablePath}/_delta_log — not a Delta table, or not materialized yet.`,
        404, { code: 'not_delta' },
      );
    }
    return apiServerError(e, 'Failed to read Delta history', 'history_failed');
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {

  const body = await req.json().catch(() => ({}));
  const container = String(body?.container || '');
  const tablePath = cleanTablePath(String(body?.tablePath || ''));
  const mode = body?.mode === 'timestamp' ? 'timestamp' : body?.mode === 'version' ? 'version' : null;
  const version = body?.version === undefined || body?.version === null ? undefined : Number(body.version);
  const timestamp = String(body?.timestamp || '').trim();

  if (!isKnownContainer(container)) return apiError(`unknown container: ${container}`, 404);
  if (!tablePath) return apiError('invalid tablePath', 400);
  if (!mode) return apiError("mode must be 'version' or 'timestamp'", 400);
  if (mode === 'version' && (version === undefined || !Number.isInteger(version) || version < 0)) {
    return apiError('version must be a non-negative integer', 400);
  }
  // Accept ISO8601 / 'YYYY-MM-DD[THH:MM:SS]' only. The value is also escaped by
  // the Spark SQL literal rule below; this allow-list rejects malformed input
  // with a clear 400 before any warehouse call.
  if (mode === 'timestamp' && !/^[0-9T:\- .+Z]{4,40}$/.test(timestamp)) {
    return apiError('timestamp must be an ISO8601 date/datetime', 400);
  }
  const table = await admitLakePath(session, container, tablePath);
  if (table.denied) return table.denied;

  // Honest infra-gate: Delta time-travel SQL requires Databricks.
  const gate = databricksConfigGate();
  if (gate) {
    return apiError(
      `Set ${gate.missing} to run point-in-time reads. Delta time-travel SQL (VERSION AS OF / TIMESTAMP AS OF) runs on a Databricks SQL Warehouse — Synapse Serverless does not support it. The version list (GET) still works without Databricks.`,
      503, { gated: true, code: 'no_databricks' },
    );
  }

  let warehouseId: string;
  try {
    const wh = await usableWarehouse(session);
    if (!wh) return apiError('Databricks has no SQL Warehouse to run the time-travel query. Create one (Compute → SQL Warehouses).', 503, { gated: true, code: 'no_warehouse' });
    if (wh.denied) return wh.denied;
    warehouseId = wh.id;
  } catch (e) {
    return apiServerError(e, 'Failed to resolve a Databricks warehouse', 'setup_failed');
  }

  const asOf = mode === 'version'
    ? `VERSION AS OF ${version}`
    : `TIMESTAMP AS OF '${escapeSparkSqlLiteral(timestamp)}'`;
  const sql = `SELECT * FROM delta.\`${table.at.abfss}\` ${asOf} LIMIT 100`;
  try {
    const result = await executeStatement(warehouseId, sql);
    return apiOk({
      mode, version: version ?? null, timestamp: mode === 'timestamp' ? timestamp : null, sql,
      columns: result.columns, rows: result.rows, rowCount: result.rowCount,
      executionMs: result.executionMs, truncated: result.truncated,
    });
  } catch (e) {
    return apiServerError(e, 'Delta time-travel query failed', 'timetravel_failed');
  }
});
