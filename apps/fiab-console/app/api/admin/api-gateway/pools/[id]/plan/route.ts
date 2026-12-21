/**
 * API Gateway Plane - plan a pool (W7-1).
 *
 *   POST /api/admin/api-gateway/pools/[id]/plan { mode?: 'present' | 'absent' } -> { ok, data: { plan } }
 *
 * Reads the gateway and stores a reviewable plan (`present` builds the pool's gateway objects, `absent` removes the
 * ones this plane created). Writes NOTHING to the gateway: the shared apply step does that against this plan id and
 * digest. Refused in observe mode.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { planPool } from '@/lib/api-gateway/pools/service';
import { poolDeps, poolPlanDeps } from '../../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  let body: { mode?: unknown } = {};
  try {
    body = ((await req.json()) as { mode?: unknown }) ?? {};
  } catch {
    body = {};
  }
  if (body.mode !== undefined && body.mode !== 'present' && body.mode !== 'absent') {
    return NextResponse.json({ ok: false, error: 'mode must be "present" or "absent".', code: 'invalid_mode' }, { status: 400 });
  }
  const r = await planPool(poolDeps(), poolPlanDeps(), actorFromSession(session), params.id, body.mode ?? 'present');
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code }, { status: r.status });
  return NextResponse.json({ ok: true, data: { plan: r.data } }, { status: 201 });
}));
