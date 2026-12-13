/**
 * GET /api/items/digital-twin/[id]/source-schema  (FGC-12)
 *   Live ADX source-schema browser for the Digital Twin Builder's source-mapping
 *   wizard (entity/relationship → source-table + column pickers).
 *     (no params)                 → { ok, databases: [{name,prettyName}] }
 *     ?database=DB                 → { ok, database, tables: [{name,folder}] }
 *     ?database=DB&table=T         → { ok, database, table, columns: [{name,type}] }
 *
 *   Azure-native, NO Fabric: every list comes from the env-configured ADX
 *   cluster via `.show databases` / `.show tables` / `.show table … schema`.
 *   Owner-checked (the caller must own the twin item) so the guard is satisfied
 *   without allow-listing. When ADX isn't configured we return an honest gate
 *   naming the exact env var — never a Fabric prompt.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { scopeRequestedDatabase } from '../../../_lib/adx-item-db';
import { guardAdxItemRequest, workspaceAdxScope } from '../../../_lib/adx-item-scope';
import {
  listTables, getTableSchema, kustoConfigGate, KustoError,
} from '@/lib/azure/kusto-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Normalize `.show table … schema as json` into [{name, type}] column rows. */
function columnsFromSchema(schema: unknown): Array<{ name: string; type: string }> {
  const s = schema as any;
  const cols = Array.isArray(s?.OrderedColumns) ? s.OrderedColumns
    : Array.isArray(s?.Columns) ? s.Columns : [];
  return cols.map((c: any) => ({
    name: String(c?.Name ?? c?.name ?? ''),
    type: String(c?.CslType ?? c?.Type ?? c?.type ?? 'string').replace(/^System\./, '').toLowerCase(),
  })).filter((c: { name: string }) => c.name);
}

export const GET = withSession<{ id: string }>(async (req: NextRequest, { params }) => {
  const { id } = params;
  const database = req.nextUrl.searchParams.get('database') || '';
  // #5614: only databases bound to THIS workspace can be browsed (or listed).
  const scopedGuard = await guardAdxItemRequest({
    itemId: id, itemType: 'digital-twin', notFound: 'not found', allowReadRoles: true
  });
  if (scopedGuard.res) return scopedGuard.res;
  const scopedDb = await scopeRequestedDatabase(scopedGuard.ctx, database);
  if (scopedDb.res) return scopedDb.res;
  const scoped = { ctx: scopedGuard.ctx, database: scopedDb.database };
  const item = scoped.ctx.item;

  const gate = kustoConfigGate();
  if (gate) {
    return NextResponse.json({
      ok: false,
      gate: { remediation: `Azure Data Explorer is not configured. Set ${gate.missing} to bind source tables.` },
      error: `ADX not configured (${gate.missing})`,
    });
  }

  const table = req.nextUrl.searchParams.get('table') || '';

  try {
    if (database && table) {
      const schema = await getTableSchema(scoped.database, table).catch(() => null);
      return NextResponse.json({ ok: true, database, table, columns: columnsFromSchema(schema) });
    }
    if (database) {
      const tables = await listTables(scoped.database);
      return NextResponse.json({ ok: true, database, tables });
    }
    const names = [...(await workspaceAdxScope(item))].sort();
    return NextResponse.json({ ok: true, defaultDatabase: scoped.ctx.database, databases: names.map((name) => ({ name, prettyName: name })) });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
