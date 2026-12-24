/**
 * POST /api/marketplace/subscriptions/[sid]/keys
 *   Reveals the subscription's primary/secondary keys. APIM never returns keys
 *   on GET — they must be fetched via POST .../listSecrets. The key is resolved
 *   server-side and returned to the subscriber or a tenant admin
 *   (lib/api/marketplace-access), who can then call the gateway with
 *   Ocp-Apim-Subscription-Key.
 *
 * Real Azure REST:
 *   POST .../subscriptions/{sid}/listSecrets   (getSubscriptionKeys)
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denySubscriptionAccess } from '@/lib/api/marketplace-access';
import { getSubscriptionKeys, ApimError } from '@/lib/azure/apim-client';
import { apimGate, gateResponse } from '../../../_gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ sid: string }>(async (_req: NextRequest, { session, params }) => {
  const gated = gateResponse(apimGate());
  if (gated) return gated;
  const sid = params.sid;
  if (!sid) return NextResponse.json({ ok: false, error: 'sid is required' }, { status: 400 });
  try {
    const denied = denySubscriptionAccess(session, sid); if (denied) return denied;
    const keys = await getSubscriptionKeys(sid);
    return NextResponse.json({ ok: true, ...keys });
  } catch (e: any) {
    const status = e instanceof ApimError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
