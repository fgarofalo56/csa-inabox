/**
 * API Gateway Plane - model pools (W7-1).
 *
 *   GET  /api/admin/api-gateway/pools -> { ok, data: { pools } }
 *   POST /api/admin/api-gateway/pools { displayName, gatewayId, routing, breakerPreset?, publicName, members[] }
 *        -> { ok, data: { pool, warnings } }. Validates and stores the pool; writes nothing to Azure. The gateway
 *        objects come from a reviewed plan (POST /pools/[id]/plan).
 *
 * Gated by the apiplane-admin capability (tenant admins a superset).
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { createPool, listPools } from '@/lib/api-gateway/pools/service';
import { poolDeps } from './_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session }) => {
  const pools = await listPools(poolDeps(), actorFromSession(session).tenantId);
  return NextResponse.json({ ok: true, data: { pools } });
}));

export const POST = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session }) => {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: 'Request body must be JSON.', code: 'invalid_json' }, { status: 400 });
  }
  const r = await createPool(poolDeps(), actorFromSession(session), body ?? {});
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code, data: r.data }, { status: r.status });
  return NextResponse.json({ ok: true, data: r.data }, { status: 201 });
}));
