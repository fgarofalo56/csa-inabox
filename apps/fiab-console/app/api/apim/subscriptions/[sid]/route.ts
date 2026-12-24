/**
 * A single consumer subscription in the deployment-default APIM service.
 *
 *   PATCH  /api/apim/subscriptions/{sid}   body { state?: 'active'|'suspended'|'cancelled', displayName? }
 *          → approve / suspend / cancel / rename. Returns the updated subscription.
 *   DELETE /api/apim/subscriptions/{sid}   → delete the subscription.
 *
 * Backs the admin Subscriptions pane's approve / reject / suspend actions
 * (apim-subscriptions-pane.tsx). Real ARM REST (updateSubscription /
 * deleteSubscription). Honest 503 gate when APIM is unconfigured. No mocks.
 */
import { NextResponse } from 'next/server';
import {
  apimConfigGate, updateSubscription, deleteSubscription, ApimError,
} from '@/lib/azure/apim-client';
import { apiHonestGateError } from '@/lib/api/gate-envelope';
import { GATEWAY_ADMIN_ONLY } from '@/lib/api/apim-access';
import { stateCommentFor } from '@/lib/api/marketplace-access';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { scopeRoute } from '@/lib/api-gateway/registry/resolve-gateway';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALLOWED_STATES = ['active', 'suspended', 'cancelled'] as const;
type SubState = (typeof ALLOWED_STATES)[number];

// WS-D2: APIM config gate normalized onto the shared svc-apim gate envelope.
function gate() {
  const g = apimConfigGate();
  if (g) {
    return apiHonestGateError('svc-apim', {
      missing: [g.missing],
      message: `APIM service not configured: set ${g.missing}.`,
    });
  }
  return null;
}

function fail(e: any) {
  const status = e instanceof ApimError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

// WS-D1: session-only routes adopted onto `withSession` (params resolved by the wrapper).
const PATCH_h = withTenantAdmin<{ sid: string }>(async (req, { session, params }) => {
  const g = gate(); if (g) return g;
  const sid = params.sid;
  const body = await req.json().catch(() => ({}));
  const state = body?.state ? String(body.state) : undefined;
  const displayName = body?.displayName ? String(body.displayName) : undefined;
  if (state && !ALLOWED_STATES.includes(state as SubState)) {
    return NextResponse.json(
      { ok: false, error: `Invalid state "${state}". Allowed: ${ALLOWED_STATES.join(', ')}.` },
      { status: 400 },
    );
  }
  if (!state && !displayName) {
    return NextResponse.json({ ok: false, error: 'state or displayName is required' }, { status: 400 });
  }
  try {
    const subscription = await updateSubscription(sid, {
      state: state as SubState | undefined, displayName, ...(state ? { stateComment: stateCommentFor(session, sid, state) } : {}),
    });
    return NextResponse.json({ ok: true, subscription });
  } catch (e: any) { return fail(e); }
}, GATEWAY_ADMIN_ONLY);

const DELETE_h = withTenantAdmin<{ sid: string }>(async (_req, { params }) => {
  const g = gate(); if (g) return g;
  try {
    await deleteSubscription(params.sid);
    return NextResponse.json({ ok: true });
  } catch (e: any) { return fail(e); }
}, GATEWAY_ADMIN_ONLY);

// `?gateway=<id>` retargets the handler at a registered gateway; absent = unchanged.
export const PATCH = scopeRoute(PATCH_h);
export const DELETE = scopeRoute(DELETE_h);
