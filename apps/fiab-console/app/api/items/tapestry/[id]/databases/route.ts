/**
 * GET /api/items/tapestry/[id]/databases
 *   → { ok, items: [{ id, displayName, itemType }] }
 *
 * The data-source picker for the Tapestry editor's Link / Geo / Timeline panes.
 *
 * #5614 item 6c: a pane's data source is a KQL database / eventhouse ITEM of
 * this workspace, referenced by id (`dataSourceItemId`). The panes authorize the
 * caller on that item and resolve its database server-side, so this list is the
 * workspace's data-source items the caller may use - names and ids only. A
 * database name is neither listed here nor accepted by the panes. The route name
 * is kept for the editor's existing fetch.
 */
import { NextRequest, NextResponse } from 'next/server';
import { kustoConfigGate } from '@/lib/azure/kusto-client';
import { apiServerError } from '@/lib/api/respond';
import { guardAdxItemRequest } from '../../../_lib/adx-item-scope';
import { listDataSourceItems } from '../../../_lib/adx-data-source';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    // A picker over data the caller is already authorized to query, so shared
    // read roles are admitted - matching the three panes it feeds.
    const guard = await guardAdxItemRequest({
      itemId: id,
      itemType: 'tapestry',
      notFound: 'tapestry not found',
      allowReadRoles: true,
    });
    if (guard.res) return guard.res;

    const gate = kustoConfigGate();
    if (gate) {
      return NextResponse.json({
        ok: false,
        code: 'not_configured',
        error: `Tapestry needs Azure Data Explorer. Set ${gate.missing} (the ADX cluster that backs Loom graphs) and grant the Console UAMI Database Viewer. No Microsoft Fabric required.`,
      }, { status: 503 });
    }

    const items = await listDataSourceItems(guard.ctx.session, guard.ctx.item.workspaceId);
    return NextResponse.json({ ok: true, items });
  } catch (e) {
    return apiServerError(e);
  }
}
