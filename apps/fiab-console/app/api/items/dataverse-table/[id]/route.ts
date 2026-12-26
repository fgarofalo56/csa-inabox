/**
 * GET /api/items/dataverse-table/[id]?envId=<env> — table schema (attributes)
 *   id = table LogicalName (e.g. "account", "contact", "new_invoice").
 */
import { NextRequest, NextResponse } from 'next/server';
import { withTable } from '@/lib/api/power-platform-access';
import { getTable, getTableSchema, PowerPlatformError } from '@/lib/azure/powerplatform-client';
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

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const envId = req.nextUrl.searchParams.get('envId');
  if (!envId) return NextResponse.json({ ok: false, error: 'envId query param required' }, { status: 400 });
  const { id } = params;
  try {
    const [table, attributes] = await withTable(session, envId, id, () => Promise.all([getTable(envId, id), getTableSchema(envId, id)]));
    return NextResponse.json({ ok: true, envId, table, attributes });
  } catch (e: any) { return err(e); }
});
