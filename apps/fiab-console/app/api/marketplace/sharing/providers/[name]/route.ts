/**
 * GET    /api/marketplace/sharing/providers/[name]   → provider + the shares it exposes to us
 * POST   /api/marketplace/sharing/providers/[name]   → mount a share as a read-only catalog
 *          body { action:'mount', share_name, catalog_name }
 * DELETE /api/marketplace/sharing/providers/[name]   → remove the inbound provider
 *
 * Mounting calls UC createCatalog({ provider_name, share_name }) — the inbound
 * consumer side of Delta Sharing: the recipient subscribes to a provider's
 * share and it appears as a live, read-only catalog (no data copy).
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  getProvider, listProviderShares, deleteProvider, createCatalog,
} from '@/lib/azure/unity-catalog-client';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { SHARE_SUBSCRIPTIONS_ADMIN_ONLY } from '@/lib/api/databricks-access';
import { resolveShareHost, sharingErrorResponse } from '../../_lib';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ name: string }>(async (req: NextRequest, { session: s, params }) => {
  try {
    const name = decodeURIComponent(params.name);
    const host = await resolveShareHost(req.nextUrl.searchParams.get('host'));
    const [provider, shares] = await Promise.all([
      getProvider(host, name),
      listProviderShares(host, name).catch(() => []),
    ]);
    return NextResponse.json({ ok: true, host, provider, shares });
  } catch (e) {
    return sharingErrorResponse(e);
  }
});

export const POST = withSession<{ name: string }>(async (req: NextRequest, { session: s, params }) => {
  const denied = requireTenantAdmin(s, SHARE_SUBSCRIPTIONS_ADMIN_ONLY);
  if (denied) return denied;
  try {
    const providerName = decodeURIComponent(params.name);
    const body = await req.json().catch(() => ({}));
    const host = await resolveShareHost(body?.host);
    if (body?.action !== 'mount') {
      return NextResponse.json({ ok: false, error: "unsupported action (expected 'mount')" }, { status: 400 });
    }
    const shareName = String(body?.share_name || '').trim();
    const catalogName = String(body?.catalog_name || '').trim();
    if (!shareName || !catalogName) {
      return NextResponse.json({ ok: false, error: 'share_name and catalog_name are required' }, { status: 400 });
    }
    const catalog = await createCatalog(host, {
      name: catalogName,
      provider_name: providerName,
      share_name: shareName,
      comment: `Subscribed via Loom Marketplace from share ${providerName}.${shareName}`,
    });
    return NextResponse.json({ ok: true, host, catalog });
  } catch (e) {
    return sharingErrorResponse(e);
  }
});

export const DELETE = withSession<{ name: string }>(async (req: NextRequest, { session: s, params }) => {
  const denied = requireTenantAdmin(s, SHARE_SUBSCRIPTIONS_ADMIN_ONLY);
  if (denied) return denied;
  try {
    const name = decodeURIComponent(params.name);
    const host = await resolveShareHost(req.nextUrl.searchParams.get('host'));
    await deleteProvider(host, name);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return sharingErrorResponse(e);
  }
});
