/**
 * GET /api/marketplace/sharing/catalogs
 *   The Unity Catalog catalogs on the bound workspace that were created by
 *   SUBSCRIBING to an inbound Delta Share (i.e. mounted via
 *   createCatalog({ provider_name, share_name })). These are the read-only
 *   catalogs the Marketplace "Explore / Query" experience operates on.
 *
 *   ?all=true → return ALL catalogs (not just Delta-Sharing ones), used when a
 *               caller wants the full namespace; default filters to share-mounted.
 *
 * Session-guarded. Returns { ok, host, catalogs: [{ name, provider_name?,
 * share_name?, comment?, catalog_type? }] }. Honest gate via sharingErrorResponse
 * when no workspace is bound or Delta Sharing is unavailable.
 */
import { NextRequest, NextResponse } from 'next/server';
import { listCatalogs, deleteCatalog } from '@/lib/azure/unity-catalog-client';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { SHARE_SUBSCRIPTIONS_ADMIN_ONLY } from '@/lib/api/databricks-access';
import { isShareCatalog, resolveShareHost, sharingErrorResponse } from '../_lib';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async (req: NextRequest, { session: s }) => {
  try {
    const host = await resolveShareHost(req.nextUrl.searchParams.get('host'));
    const all = req.nextUrl.searchParams.get('all') === 'true';
    const cats = await listCatalogs(host);
    const filtered = all ? cats : cats.filter(isShareCatalog);
    const catalogs = filtered.map((c: any) => ({
      name: c.name,
      provider_name: c.provider_name,
      share_name: c.share_name,
      comment: c.comment,
      catalog_type: c.catalog_type,
      owner: c.owner,
    }));
    return NextResponse.json({ ok: true, host, catalogs });
  } catch (e) {
    return sharingErrorResponse(e);
  }
});

/**
 * DELETE /api/marketplace/sharing/catalogs?name=<catalog>
 *   Unmount a subscribed share — drops the read-only Delta-Sharing catalog from
 *   the workspace. No source data is touched (the share is a live pointer); this
 *   only removes the local mount so it stops appearing under "Subscribed shares".
 */
export const DELETE = withSession(async (req: NextRequest, { session: s }) => {
  const denied = requireTenantAdmin(s, SHARE_SUBSCRIPTIONS_ADMIN_ONLY);
  if (denied) return denied;
  const name = req.nextUrl.searchParams.get('name');
  if (!name) return NextResponse.json({ ok: false, error: 'name (catalog) is required' }, { status: 400 });
  try {
    const host = await resolveShareHost(req.nextUrl.searchParams.get('host'));
    await deleteCatalog(host, name, /* force */ true);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return sharingErrorResponse(e);
  }
});
