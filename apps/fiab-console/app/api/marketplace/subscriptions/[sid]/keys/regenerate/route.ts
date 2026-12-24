/**
 * POST /api/marketplace/subscriptions/[sid]/keys/regenerate?which=primary|secondary
 *   Regenerates a subscription key, then returns the fresh key pair so the
 *   consumer can copy the new value immediately. For the subscriber or a tenant
 *   admin.
 *
 * Real Azure REST:
 *   POST .../subscriptions/{sid}/regeneratePrimaryKey | regenerateSecondaryKey
 *   POST .../subscriptions/{sid}/listSecrets          (re-read after regen)
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denySubscriptionAccess } from '@/lib/api/marketplace-access';
import { regenerateSubscriptionKey, getSubscriptionKeys, ApimError } from '@/lib/azure/apim-client';
import { apimGate, gateResponse } from '../../../../_gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ sid: string }>(async (req: NextRequest, { session, params }) => {
  const gated = gateResponse(apimGate());
  if (gated) return gated;
  const sid = params.sid;
  if (!sid) return NextResponse.json({ ok: false, error: 'sid is required' }, { status: 400 });
  const which = req.nextUrl.searchParams.get('which') === 'secondary' ? 'secondary' : 'primary';
  try {
    const denied = denySubscriptionAccess(session, sid); if (denied) return denied;
    await regenerateSubscriptionKey(sid, which);
    const keys = await getSubscriptionKeys(sid);
    return NextResponse.json({ ok: true, which, ...keys });
  } catch (e: any) {
    const status = e instanceof ApimError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
