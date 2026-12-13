/**
 * GET /api/items/kql-database/[id]/tables
 * Lists tables in the resolved database. Optional ?table=<name> appends
 * the JSON schema for that table.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  listTables, getTableSchema, KustoError,
} from '@/lib/azure/kusto-client';
import { kqlTableScope } from '@/lib/azure/kql-workspace-db';
import { scopeTablesToItem } from '@/lib/editors/kql/table-scope';
import { withSession } from '@/lib/api/route-toolkit';
import { adxDatabaseOfLoadedItem, loadKqlDatabaseForRead, refuseLoadedItemDatabase } from '@/app/api/items/_lib/adx-loaded-item-db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {

  try {
    // Authorized through the workspace ladder (read roles); no such item is a 404,
    // never the platform default database.
    const loaded = await loadKqlDatabaseForRead(session, params.id);
    if (loaded.res) return loaded.res;
    const item = loaded.item;
    const resolvedDb = adxDatabaseOfLoadedItem(item);
    if (!resolvedDb.ok) return refuseLoadedItemDatabase(resolvedDb);
    const database = resolvedDb.database;
    // #5614: on the shared workspace database, THIS item's tables (friendly `displayName`, real `name`).
    const all = await listTables(database);
    const tables = item ? scopeTablesToItem(all, kqlTableScope(item, database)) : all;
    const which = req.nextUrl.searchParams.get('table');
    let schema: unknown = null;
    if (which) {
      schema = await getTableSchema(database, which).catch(() => null);
    }
    return NextResponse.json({ ok: true, database, tables, schema });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
