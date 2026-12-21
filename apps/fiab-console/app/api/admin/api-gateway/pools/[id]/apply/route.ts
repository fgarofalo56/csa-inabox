/**
 * API Gateway Plane - apply a reviewed pool plan (W7-1).
 *
 *   POST /api/admin/api-gateway/pools/[id]/apply { planId, reviewedDigest } -> { ok, data: { pool, run } }
 *
 * Runs the shared plan engine: write lock, digest re-check (409 stalePlan writes nothing), create-only writes,
 * read-back, rollback of this run's creations on failure. Gated by the apiplane-admin capability.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { applyPool } from '@/lib/api-gateway/pools/service';
import { poolDeps, poolEngineDeps } from '../../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export const POST = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  let body: { planId?: unknown; reviewedDigest?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, error: 'Request body must be JSON.', code: 'invalid_json' }, { status: 400 });
  }
  const r = await applyPool(poolDeps(), poolEngineDeps(), actorFromSession(session), params.id, {
    planId: typeof body?.planId === 'string' ? body.planId : undefined,
    reviewedDigest: typeof body?.reviewedDigest === 'string' ? body.reviewedDigest : undefined,
  });
  if (!r.ok) {
    return NextResponse.json({ ok: false, error: r.error, code: r.code, interrupted: r.interrupted, data: r.run ? { run: r.run } : undefined }, { status: r.status });
  }
  return NextResponse.json({ ok: true, data: r.data });
}));
