/**
 * POST /api/items/warehouse/[id]/clone
 *
 * Fabric Warehouse "table clone" parity (rel-T82). Two REAL Azure-native paths,
 * no Fabric dependency:
 *
 *  - mode 'ctas'  (DEFAULT — the warehouse's canonical Synapse Dedicated SQL
 *    pool backend): runs a real `CREATE TABLE [tgt] WITH (DISTRIBUTION=…) AS
 *    SELECT * FROM [src]` on the live pool. Dedicated pools have no zero-copy
 *    CLONE statement, so CTAS-as-clone is the Azure-native equivalent — an
 *    independent copy, exactly the outcome Fabric's clone gives.
 *  - mode 'delta-shallow' (for a Delta lakehouse table): runs a real Databricks
 *    `CREATE TABLE delta.`<tgt>` SHALLOW CLONE delta.`<src>` [VERSION AS OF n]`
 *    on a Databricks SQL Warehouse — a genuine zero-copy metadata clone.
 *    Honest-gates when Databricks is not configured.
 *
 * Grounded in:
 *   https://learn.microsoft.com/fabric/data-warehouse/clone-table
 *   https://learn.microsoft.com/azure/databricks/delta/clone
 *
 * Access: write access to the warehouse item. All warehouses share the pool, so
 * mode 'ctas' copies a table that an item the caller can open recorded cloning
 * here, or any table for the Scale role. The copy is a new table (CREATE TABLE
 * fails on a name in use) and is recorded on this item. `delta-shallow` needs both
 * folders to be in a lakehouse the caller can open, and edit for the target.
 */

import { NextRequest } from 'next/server';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { dedicatedTarget, executeQuery } from '@/lib/azure/synapse-sql-client';
import { getPoolState } from '@/lib/azure/synapse-pool-arm';
import { usableWarehouse } from '@/lib/api/databricks-access';
import { databricksConfigGate, executeStatement } from '@/lib/azure/databricks-client';
import { admitLakePath } from '@/lib/api/dq-access';
import { cleanTablePath, isKnownContainer } from '@/lib/azure/delta-history';
import { bracket, plainSqlName } from '@/lib/sql/quoting';
import { denyPoolTable, poolTableRef } from '@/lib/api/shared-pool-access';
import { recordCreatedObject } from '@/lib/azure/created-objects';
import { guardSynapseItemRequest } from '../../../_lib/synapse-item-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WAREHOUSE_NOT_FOUND = 'warehouse not found';

const DISTRIBUTIONS = new Set(['ROUND_ROBIN', 'HEAP']);

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  // Cloning a table is a WRITE (CTAS / SHALLOW CLONE both create an object), so
  // this must NOT pass `allowReadRoles` — a Viewer never mutates through it.
  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: 'warehouse',
    notFound: WAREHOUSE_NOT_FOUND,
  });
  if (guard.res) return guard.res;
  const { session, item } = guard.ctx;

  const body = await req.json().catch(() => ({}));
  const mode = body?.mode === 'delta-shallow' ? 'delta-shallow' : 'ctas';

  // ── Delta shallow clone (zero-copy) via Databricks ───────────────────────
  if (mode === 'delta-shallow') {
    const container = String(body?.container || '');
    const sourcePath = cleanTablePath(String(body?.sourceTablePath || ''));
    const targetPath = cleanTablePath(String(body?.targetTablePath || ''));
    const version = body?.version === undefined || body?.version === null ? undefined : Number(body.version);
    if (!isKnownContainer(container)) return apiError(`unknown container: ${container}`, 404);
    if (!sourcePath || !targetPath) return apiError('sourceTablePath and targetTablePath are required', 400);
    if (version !== undefined && (!Number.isInteger(version) || version < 0)) {
      return apiError('version must be a non-negative integer', 400);
    }
    const source = await admitLakePath(session, container, sourcePath);
    if (source.denied) return source.denied;
    const target = await admitLakePath(session, container, targetPath, true);
    if (target.denied) return target.denied;

    const gate = databricksConfigGate();
    if (gate) {
      return apiError(
        `Set ${gate.missing} to enable Delta SHALLOW CLONE. Zero-copy Delta clones run on a Databricks SQL Warehouse — Synapse Serverless cannot. Use CTAS-as-clone (mode 'ctas') for a Synapse Dedicated pool table instead.`,
        503, { gated: true, code: 'no_databricks' },
      );
    }
    let warehouseId: string;
    try {
      const wh = await usableWarehouse(session);
      if (!wh) return apiError('Databricks has no SQL Warehouse to run the clone. Create one (Compute → SQL Warehouses).', 503, { gated: true, code: 'no_warehouse' });
      if (wh.denied) return wh.denied;
      warehouseId = wh.id;
    } catch (e) {
      return apiServerError(e, 'Failed to resolve a Databricks warehouse', 'clone_setup_failed');
    }
    const asOf = version !== undefined ? ` VERSION AS OF ${version}` : '';
    const sql = `CREATE TABLE delta.\`${target.at.abfss}\` SHALLOW CLONE delta.\`${source.at.abfss}\`${asOf}`;
    try {
      const result = await executeStatement(warehouseId, sql);
      return apiOk({ mode, engine: 'databricks-delta', sql, version: version ?? null, result });
    } catch (e) {
      return apiServerError(e, 'Delta SHALLOW CLONE failed', 'clone_failed');
    }
  }

  // ── CTAS-as-clone (default) on the Synapse Dedicated SQL pool ─────────────
  const srcSchema = plainSqlName(body?.sourceSchema ?? 'dbo');
  const srcTable = plainSqlName(body?.sourceTable);
  const tgtSchema = plainSqlName(body?.targetSchema ?? 'dbo');
  const tgtTable = plainSqlName(body?.targetTable);
  const distribution = DISTRIBUTIONS.has(String(body?.distribution || '').toUpperCase())
    ? String(body.distribution).toUpperCase()
    : 'ROUND_ROBIN';
  if (!srcSchema || !srcTable) return apiError('sourceSchema and sourceTable are required', 400);
  if (!tgtSchema || !tgtTable) return apiError('targetSchema and targetTable are required', 400);

  let pool: ReturnType<typeof dedicatedTarget>;
  try { pool = dedicatedTarget(); } catch (e) { return apiServerError(e, 'The Synapse Dedicated SQL pool is not configured', 'pool_not_configured'); }
  const denied = await denyPoolTable(session, pool.database, srcSchema, srcTable, 'read'); if (denied) return denied;

  const state = await getPoolState().catch(() => null);
  if (state && state.state !== 'Online') {
    return apiError(`Warehouse compute is ${state.state}. Resume the Synapse Dedicated SQL pool, then clone.`, 409, { code: 'pool_offline', state: state.state });
  }

  // Identifiers are validated + bracket-quoted (bracket() doubles `]`). The
  // CTAS distribution is from a fixed whitelist. No user value is concatenated
  // raw — this is DDL, which cannot be parameterized.
  const src = `${bracket(srcSchema)}.${bracket(srcTable)}`;
  const tgt = `${bracket(tgtSchema)}.${bracket(tgtTable)}`;
  const withClause = distribution === 'HEAP' ? 'HEAP' : 'DISTRIBUTION = ROUND_ROBIN';
  const sql = `CREATE TABLE ${tgt} WITH ( ${withClause} ) AS SELECT * FROM ${src};`;
  try {
    const result = await executeQuery(pool, sql, 120_000);
    const recorded = await recordCreatedObject(item, poolTableRef(pool.database, tgtSchema, tgtTable)).then(() => true, () => false);
    return apiOk({
      mode, engine: 'synapse-dedicated', sql,
      source: `${srcSchema}.${srcTable}`, target: `${tgtSchema}.${tgtTable}`,
      recordsAffected: result.recordsAffected, executionMs: result.executionMs,
      executedBy: session.claims.upn,
      ...(recorded ? {} : { ownerRecorded: false, message: 'The table was cloned, but Loom did not record that this item owns it.' }),
    });
  } catch (e) {
    return apiServerError(e, 'CTAS clone failed', 'clone_failed');
  }
}
