/**
 * GET /api/thread/warehouse-tables?fromType=&fromId=
 *
 * Shared discovery route for Loom Thread edges that act on a warehouse table
 * (e.g. "Build a Power BI model", "Publish as an API"). Lists the tables of the
 * Azure-native warehouse backend (Synapse dedicated SQL pool, per
 * no-fabric-dependency) so the wizard's table picker is a real dropdown — never
 * a typed name (loom-no-freeform-config).
 *
 * The caller can open the warehouse. Without the Scale role the list has the tables
 * that an item they can open created, because all warehouse items share the pool.
 *
 * Each option's value encodes `objectId|schema|name` so the executor route can
 * read the column schema by object_id and build a bracketed FROM clause from
 * catalog-verified identifiers (no string injection).
 *
 * Returns { ok, options:[{value,label}] } or an honest { ok:false, gate, error }.
 */
import { NextRequest, NextResponse } from 'next/server';
import { guardSynapseItemRequest } from '@/app/api/items/_lib/synapse-item-scope';
import { dedicatedTarget } from '@/lib/azure/synapse-sql-client';
import { openPoolTables } from '@/lib/api/shared-pool-access';
import { listTables } from '@/lib/azure/sql-objects-client';
import { GET as listDeltaTables } from '../lakehouse-delta-tables/route';
import { isSqlLoginFailure, sqlLoginGateBody } from '@/lib/azure/sql-login-gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Source slugs whose Azure-native warehouse backend is the Synapse dedicated pool. */
const WAREHOUSE_TYPES = new Set(['warehouse', 'synapse-dedicated-sql-pool']);

export async function GET(req: NextRequest) {
  const fromType = req.nextUrl.searchParams.get('fromType') || '';
  // A step that also takes a lakehouse lists the Delta tables in its files.
  if (fromType === 'lakehouse' && req.nextUrl.searchParams.get('delta')) return listDeltaTables(req, { params: Promise.resolve({}) });
  if (!WAREHOUSE_TYPES.has(fromType)) {
    return NextResponse.json(
      { ok: false, error: `This edge isn't wired for "${fromType}" yet — supported sources: warehouse.` },
      { status: 400 },
    );
  }

  const guard = await guardSynapseItemRequest({
    itemId: req.nextUrl.searchParams.get('fromId') || '', itemType: fromType, notFound: 'Open the warehouse first, then start from there.', allowReadRoles: true,
  });
  if (guard.res) return guard.res;

  let target;
  try {
    target = dedicatedTarget();
  } catch {
    return NextResponse.json(
      {
        ok: false,
        gate: { missing: 'LOOM_SYNAPSE_WORKSPACE / LOOM_SYNAPSE_DEDICATED_POOL' },
        error:
          'The Azure-native warehouse (Synapse dedicated SQL pool) is not configured. Set ' +
          'LOOM_SYNAPSE_WORKSPACE and LOOM_SYNAPSE_DEDICATED_POOL to list its tables.',
      },
      { status: 503 },
    );
  }

  try {
    const tables = await listTables(target.server, target.database);
    const open = await openPoolTables(guard.ctx.session, target.database, tables);
    const options = tables.filter((t) => open.has(t.schema, t.name)).map((t) => ({
      value: `${t.objectId}|${t.schema}|${t.name}`,
      label: t.rowCount != null ? `${t.fullName} · ${t.rowCount.toLocaleString()} rows` : t.fullName,
    }));
    if (tables.length && !options.length) {
      return NextResponse.json({
        ok: false, code: 'admin_only',
        error: 'No table of the shared SQL pool was created by an item you can open. Someone with the Scale role can pick from all of them.',
      }, { status: 403 });
    }
    return NextResponse.json({ ok: true, options });
  } catch (e: any) {
    // Honest SQL-login gate (audit B3): a "Login failed for user" / ELOGIN means
    // the Console UAMI has no SQL login on the dedicated pool — return a
    // structured 503 remediation AND point at the custom-SQL escape hatch.
    if (isSqlLoginFailure(e)) {
      const gate = sqlLoginGateBody({ target: `${target.server} / ${target.database}`, detail: e?.message });
      return NextResponse.json(
        { ...gate, fallback: 'Switch the source to "A custom SQL query" to build directly from a SELECT.' },
        { status: 503 },
      );
    }
    // The dedicated pool may be paused or have no catalog tables visible to the
    // Console identity. Surface that honestly AND point at the escape hatch:
    // both edges that use this route also accept a custom SQL query as source.
    return NextResponse.json(
      {
        ok: false,
        error:
          `${e?.message || String(e)} — the Azure-native warehouse (Synapse dedicated SQL pool) may be paused or have ` +
          `no tables visible to the Console identity. Tip: switch the source to "A custom SQL query" to build directly from a SELECT.`,
      },
      { status: 500 },
    );
  }
}
