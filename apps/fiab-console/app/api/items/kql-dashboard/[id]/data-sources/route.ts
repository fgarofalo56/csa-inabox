/**
 * GET /api/items/kql-dashboard/[id]/data-sources
 *   -> { ok, items: [{ id, displayName, itemType }] }
 *
 * The data-source picker for the Real-Time Dashboard editor (#5614 item 6c): the
 * KQL database / eventhouse ITEMS in the dashboard's own workspace that the
 * caller may use. The picker stores the item id; the server authorizes and
 * resolves the database from it (`adx-data-source.ts`), so no database name is
 * listed here or accepted back.
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { loadKustoItem } from '@/lib/azure/kusto-client';
import { listDataSourceItems } from '../../../_lib/adx-data-source';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (_req, { session, params }) => {
  const { id } = params;
  // An unsaved dashboard has no workspace to list items from; the editor shows
  // a guided "save first" state.
  if (!id || id === 'new') return NextResponse.json({ ok: true, items: [], needsSave: true });
  const dash = await loadKustoItem(id, 'kql-dashboard', session.claims.oid);
  if (!dash) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
  const items = await listDataSourceItems(session, dash.workspaceId);
  return NextResponse.json({ ok: true, items });
});
