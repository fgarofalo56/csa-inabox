/**
 * GET /api/items/warehouse/[id]/schema
 *
 * Mirrors the Dedicated SQL pool schema endpoint: a warehouse has the same compute. Returns 409 with state info when the pool is not Online.
 *
 * ?table=<schema.table> → { ok, columns } (INFORMATION_SCHEMA.COLUMNS) for
 * editor IntelliSense. Otherwise returns { schemas, databases, views, procedures,
 * functions }, and `namesNote` when only a part is listed.
 *
 * ACCESS. The caller can open the item. All warehouse items share the pool, so a
 * caller without the Scale role sees the tables and views that an item they can
 * open created (`openPoolTables`). `databases` are those that `[id]/query` admits
 * (`workspaceSynapseScope`).
 */

import { NextRequest, NextResponse } from 'next/server';
import { dedicatedTarget, executeQuery } from '@/lib/azure/synapse-sql-client';
import { getPoolState } from '@/lib/azure/synapse-pool-arm';
import { enumerateSqlObjects } from '@/lib/azure/sql-object-scripting';
import { escapeSqlLiteral } from '@/lib/sql/quoting';
import { guardSynapseItemRequest, workspaceSynapseScope } from '../../../_lib/synapse-item-scope';
import { denyPoolTable, openPoolTables, POOL_LIST_NOTE } from '@/lib/api/shared-pool-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WAREHOUSE_NOT_FOUND = 'warehouse not found';

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: 'warehouse',
    notFound: WAREHOUSE_NOT_FOUND,
    allowReadRoles: true,
  });
  if (guard.res) return guard.res;
  const { item, session } = guard.ctx;

  // Distinguish a genuine non-Online pool (Paused/Resuming → 409, honest gate)
  // from a probe failure (ARM unreachable / scope wrong → 502, surfaced as an
  // error, NOT a false "paused" banner that discourages running queries).
  let state: Awaited<ReturnType<typeof getPoolState>> | null = null;
  let probeError: string | null = null;
  try {
    state = await getPoolState();
  } catch (e: any) {
    probeError = e?.message || String(e);
  }

  if (probeError) {
    return NextResponse.json(
      {
        ok: false,
        state: 'Unknown',
        sku: 'unknown',
        warehouse: process.env.LOOM_SYNAPSE_DEDICATED_POOL,
        error: `Could not read the Synapse Dedicated SQL pool state from ARM: ${probeError}`,
        message: 'Warehouse compute status is unavailable — the pool-state probe failed. Verify the Console identity has Reader on the Synapse workspace and that LOOM_SYNAPSE_WORKSPACE / LOOM_SYNAPSE_DEDICATED_POOL are correct.',
      },
      { status: 502 },
    );
  }

  if (!state || state.state !== 'Online') {
    return NextResponse.json(
      {
        ok: false,
        state: state?.state || 'Unknown',
        sku: state?.sku || 'unknown',
        warehouse: process.env.LOOM_SYNAPSE_DEDICATED_POOL,
        message: 'Warehouse compute not Online — resume on the Dedicated SQL pool editor.',
      },
      { status: 409 },
    );
  }

  const tableParam = req.nextUrl.searchParams.get('table') || '';

  try {
    if (tableParam) {
      const [schemaName, tableName] = tableParam.includes('.')
        ? tableParam.split('.', 2)
        : ['dbo', tableParam];
      const denied = await denyPoolTable(session, dedicatedTarget().database, schemaName, tableName, 'read');
      if (denied) return denied;
      const cols = await executeQuery(
        dedicatedTarget(),
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = '${escapeSqlLiteral(schemaName)}'
           AND TABLE_NAME = '${escapeSqlLiteral(tableName)}'
         ORDER BY ORDINAL_POSITION`,
      );
      return NextResponse.json({ ok: true, state: 'Online', columns: cols.rows.map((r) => String(r[0])) });
    }

    const tablesP = executeQuery(
      dedicatedTarget(),
      `SELECT TOP 2000 s.name + '.' + t.name AS qualified, t.name AS table_name, s.name AS schema_name,
              CAST(p.rows AS bigint) AS row_count
       FROM sys.tables t
       JOIN sys.schemas s ON s.schema_id = t.schema_id
       LEFT JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0,1)
       ORDER BY s.name, t.name`,
    );
    const objectsP = enumerateSqlObjects(dedicatedTarget());
    const [tables, objects] = await Promise.all([tablesP, objectsP]);

    const { views, procedures, functions } = objects;
    const open = await openPoolTables(session, dedicatedTarget().database, [
      ...tables.rows.map((r) => ({ schema: String(r[2]), name: String(r[1]) })), ...views, ...procedures, ...functions,
    ]);
    const listed = (o: { schema: string; name: string }) => open.has(o.schema, o.name);

    const schemas: Record<string, { table: string; rows: number }[]> = {};
    for (const row of tables.rows.filter((r) => open.has(String(r[2]), String(r[1]))).slice(0, 200)) {
      const [, tableName, schemaName, rowCount] = row as [string, string, string, number];
      (schemas[schemaName] ||= []).push({ table: tableName, rows: Number(rowCount || 0) });
    }

    let databases: string[] = [];
    try {
      const scope = await workspaceSynapseScope(item);
      const dbs = await executeQuery(dedicatedTarget(), `SELECT name FROM sys.databases WHERE state = 0 ORDER BY name`);
      // LAYER 2 — the picker offers exactly what `[id]/query` will admit.
      databases = dbs.rows.map((r) => String(r[0])).filter((n) => scope.has(n));
    } catch { databases = []; }

    return NextResponse.json({
      ok: true,
      state: 'Online',
      sku: state.sku,
      warehouse: process.env.LOOM_SYNAPSE_DEDICATED_POOL,
      schemas,
      databases,
      views: views.filter(listed),
      procedures: procedures.filter(listed),
      functions: functions.filter(listed),
      ...(open.all ? {} : { namesNote: POOL_LIST_NOTE }),
      ...(objects.warnings.length ? { warnings: objects.warnings } : {}),
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, state: 'Online', error: e?.message || String(e) }, { status: 502 });
  }
}
