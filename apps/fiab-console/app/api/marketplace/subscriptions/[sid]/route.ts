/**
 * PATCH  /api/marketplace/subscriptions/[sid]  — rename / change state
 *     body: { displayName?, state?: 'active'|'suspended'|'cancelled' }
 * DELETE /api/marketplace/subscriptions/[sid]  — cancel + remove the subscription
 *
 * For the subscriber or a tenant admin (lib/api/marketplace-access). A
 * subscriber sets one active only when its product needs no approval and nobody
 * else suspended it.
 *
 * Real Azure REST against Microsoft.ApiManagement/service/subscriptions:
 *   PATCH  .../subscriptions/{sid}      (updateSubscription)
 *   DELETE .../subscriptions/{sid}      (deleteSubscription)
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { APPROVAL_ADMIN_ONLY, denySubscriptionAccess, stateCommentFor, subscriberMaySet } from '@/lib/api/marketplace-access';
import { updateSubscription, deleteSubscription, ApimError } from '@/lib/azure/apim-client';
import { apimGate, gateResponse } from '../../_gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function handleErr(e: any) {
  const status = e instanceof ApimError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
}

const STATES = new Set(['active', 'suspended', 'cancelled']);

export const PATCH = withSession<{ sid: string }>(async (req: NextRequest, { session, params }) => {
  const gated = gateResponse(apimGate());
  if (gated) return gated;
  const sid = params.sid;
  if (!sid) return NextResponse.json({ ok: false, error: 'sid is required' }, { status: 400 });
  const body = await req.json().catch(() => ({}));
  const displayName = body?.displayName ? String(body.displayName).slice(0, 100) : undefined;
  const state = body?.state && STATES.has(String(body.state)) ? (String(body.state) as 'active' | 'suspended' | 'cancelled') : undefined;
  if (!displayName && !state) {
    return NextResponse.json({ ok: false, error: 'provide displayName and/or a valid state (active|suspended|cancelled)' }, { status: 400 });
  }
  try {
    const denied = denySubscriptionAccess(session, sid); if (denied) return denied;
    if (state && !(await subscriberMaySet(sid, state))) {
      const adminNeeded = requireTenantAdmin(session, APPROVAL_ADMIN_ONLY);
      if (adminNeeded) return adminNeeded;
    }
    const subscription = await updateSubscription(sid, { displayName, state, ...(state ? { stateComment: stateCommentFor(session, sid, state) } : {}) });
    return NextResponse.json({ ok: true, subscription });
  } catch (e: any) { return handleErr(e); }
});

export const DELETE = withSession<{ sid: string }>(async (_req: NextRequest, { session, params }) => {
  const gated = gateResponse(apimGate());
  if (gated) return gated;
  const sid = params.sid;
  if (!sid) return NextResponse.json({ ok: false, error: 'sid is required' }, { status: 400 });
  try {
    const denied = denySubscriptionAccess(session, sid); if (denied) return denied;
    if (!(await subscriberMaySet(sid, 'deleted'))) {
      const adminNeeded = requireTenantAdmin(session, APPROVAL_ADMIN_ONLY);
      if (adminNeeded) return adminNeeded;
    }
    await deleteSubscription(sid);
    return NextResponse.json({ ok: true });
  } catch (e: any) { return handleErr(e); }
});
