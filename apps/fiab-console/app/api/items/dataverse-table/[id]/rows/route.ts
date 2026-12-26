/**
 * GET /api/items/dataverse-table/[id]/rows?envId=<env>&entitySet=<set>&top=25
 *   id = table LogicalName (kept for symmetry). entitySet is the OData
 *   EntitySetName (e.g. "accounts"). Returns real business-data rows.
 *   (Named "rows" not "data" — the repo .gitignore excludes any `data/` dir.)
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTable, getTableData, PowerPlatformError } from '@/lib/azure/powerplatform-client';
import { withSession } from '@/lib/api/route-toolkit';
import { asCaller } from '@/lib/auth/own-account';
import { ppGranted } from '@/lib/api/power-platform-access';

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
  const top = Math.max(1, Math.min(200, Number(req.nextUrl.searchParams.get('top') || '25')));
  try {
    const logicalName = params.id;
    const granted = await ppGranted(session, 'pp-table', envId, logicalName, 'read');
    return await asCaller(session, async () => {
      // With Loom's identity, only the entity set of the table that was checked is read.
      let entitySet = (!granted && req.nextUrl.searchParams.get('entitySet')) || '';
      if (!entitySet) {
        const table = await getTable(envId, logicalName);
        entitySet = table.EntitySetName || `${logicalName}s`;
      }
      const data = await getTableData(envId, entitySet, top);
      return NextResponse.json({ ok: true, envId, entitySet, ...data });
    }, granted);
  } catch (e: any) { return err(e); }
});
