/**
 * API Gateway Plane - one model pool (W7-1).
 *
 *   GET    /api/admin/api-gateway/pools/[id] -> { ok, data: { pool } }
 *   DELETE /api/admin/api-gateway/pools/[id] -> { ok, data: { id } }  (409 published while it has objects on the gateway)
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { getPool, removePool } from '@/lib/api-gateway/pools/service';
import { poolDeps } from '../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const pool = await getPool(poolDeps(), actorFromSession(session).tenantId, params.id);
  if (!pool) return NextResponse.json({ ok: false, error: `Pool ${params.id} does not exist.`, code: 'not_found' }, { status: 404 });
  return NextResponse.json({ ok: true, data: { pool } });
}));

export const DELETE = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const r = await removePool(poolDeps(), actorFromSession(session), params.id);
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code }, { status: r.status });
  return NextResponse.json({ ok: true, data: r.data });
}));
