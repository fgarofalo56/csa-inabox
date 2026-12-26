/**
 * GET /api/items/dataverse-table?envId=<env> — list tables (EntityDefinitions)
 */
import { NextRequest, NextResponse } from 'next/server';
import { visibleTables } from '@/lib/api/power-platform-access';
import { getTable, listTables, PowerPlatformError } from '@/lib/azure/powerplatform-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function err(e: any) {
  const status = e instanceof PowerPlatformError ? e.status : 502;
  return NextResponse.json(
    { ok: false, error: e?.message || String(e), hint: e?.hint, endpoint: e?.endpoint, body: e?.body },
    { status },
  );
}

export const GET = withSession(async (req: NextRequest, { session }) => {
  const envId = req.nextUrl.searchParams.get('envId');
  if (!envId) return NextResponse.json({ ok: false, error: 'envId query param required' }, { status: 400 });
  try {
    const tables = await visibleTables(session, envId, () => listTables(envId), (table) => getTable(envId, table));
    return NextResponse.json({ ok: true, envId, tables });
  } catch (e: any) { return err(e); }
});
