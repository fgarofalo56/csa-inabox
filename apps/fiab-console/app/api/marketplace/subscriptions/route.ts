/**
 * GET  /api/marketplace/subscriptions   — the caller's own subscriptions; all of
 *     them for a tenant admin
 * POST /api/marketplace/subscriptions   — subscribe / request access
 *     body: { displayName?, product?, api?, allApis?, sid?, state? }
 *     exactly one of { product, api, allApis } is required. `sid`, `allApis`
 *     and `state` are for tenant admins: everyone else's id and state are
 *     decided here.
 *
 * Mirrors the APIM developer-portal "Subscribe" button. A target that needs
 * approval, or on which someone else suspended or ended the caller's
 * subscription, yields a subscription in 'submitted' (pending) state until an
 * administrator approves it, whatever state the request asks for; the route
 * surfaces that state verbatim. See lib/api/marketplace-access.
 *
 * Real Azure REST:
 *   GET .../subscriptions                 (listSubscriptions)
 *   PUT .../subscriptions/{sid}           (createSubscription)
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { ALL_APIS_ADMIN_ONLY, isOwnSubscription, mayActivate, ownSubscriptionId } from '@/lib/api/marketplace-access';
import {
  listSubscriptions, createSubscription, getSubscription, ApimError,
} from '@/lib/azure/apim-client';
import { apimGate, gateResponse } from '../_gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function handleErr(e: any) {
  const status = e instanceof ApimError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession(async (_req: NextRequest, { session }) => {
  const gated = gateResponse(apimGate());
  if (gated) return gated;
  try {
    const all = await listSubscriptions();
    const subscriptions = isTenantAdmin(session) ? all : all.filter((s) => isOwnSubscription(session, s.name));
    return NextResponse.json({ ok: true, subscriptions });
  } catch (e: any) { return handleErr(e); }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const gated = gateResponse(apimGate());
  if (gated) return gated;

  const body = await req.json().catch(() => ({}));
  const product = body?.product ? String(body.product) : undefined;
  const api = body?.api ? String(body.api) : undefined;
  const allApis = body?.allApis === true;

  const targets = [product, api, allApis ? 'allApis' : undefined].filter(Boolean);
  if (targets.length === 0) {
    return NextResponse.json(
      { ok: false, error: 'one of product, api, or allApis is required' },
      { status: 400 },
    );
  }
  if (targets.length > 1) {
    return NextResponse.json(
      { ok: false, error: 'provide exactly one of product, api, or allApis' },
      { status: 400 },
    );
  }

  if (allApis) {
    const denied = requireTenantAdmin(session, ALL_APIS_ADMIN_ONLY);
    if (denied) return denied;
  }

  const displayName = String(
    body?.displayName || product || api || 'all-apis',
  ).slice(0, 100);

  try {
    const admin = isTenantAdmin(session);
    const chosen = admin && body?.sid ? String(body.sid) : '';
    const sid = chosen || ownSubscriptionId(session, displayName);
    // The APIM call also updates an existing subscription, so a taken name is refused.
    if (!chosen && (await getSubscription(sid))) {
      return NextResponse.json({
        ok: false,
        code: 'already_exists',
        error: `You already have a subscription named "${displayName}". Manage it under My subscriptions, or choose another name.`,
      }, { status: 409 });
    }
    // Default → submitted.
    const active = admin ? body?.state === 'active' : await mayActivate(sid, { product, api });
    const state = active ? 'active' : undefined;
    const subscription = await createSubscription({
      sid,
      displayName,
      product,
      api,
      allApis,
      state,
    });
    return NextResponse.json({ ok: true, subscription }, { status: 201 });
  } catch (e: any) { return handleErr(e); }
});
