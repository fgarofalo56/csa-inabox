/**
 * API Gateway Plane - pool health from `loom-attempt` traces (W7-2).
 *
 *   GET /api/admin/api-gateway/pools/[id]/health?hours=24 -> { ok, data: { health, skipped, truncated } }
 *
 * Reads the gateway's Log Analytics with the Console identity. A failed read answers an error with the remediation
 * (never `noData`): "no traffic" and "could not look" are different facts.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { computePoolHealth } from '@/lib/api-gateway/pools/health';
import { hostAttemptPorts, readAttempts } from '@/lib/api-gateway/pools/log-source';
import { getPool } from '@/lib/api-gateway/pools/service';
import { poolApiId } from '@/lib/api-gateway/plan/pool';
import { poolDeps } from '../../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  const tenantId = actorFromSession(session).tenantId;
  const deps = poolDeps();
  const pool = await getPool(deps, tenantId, params.id);
  if (!pool) return NextResponse.json({ ok: false, error: `Pool ${params.id} does not exist.`, code: 'not_found' }, { status: 404 });
  const hoursRaw = req.nextUrl.searchParams.get('hours');
  const hours = hoursRaw === null ? 24 : Number(hoursRaw);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
    return NextResponse.json({ ok: false, error: 'hours must be a whole number from 1 to 168.', code: 'invalid_hours' }, { status: 400 });
  }
  const gw = await deps.gateways.get(tenantId, pool.gatewayId);
  if (!gw || gw.docType !== 'gateway') {
    return NextResponse.json({ ok: false, error: `The gateway of pool ${pool.displayName} is no longer registered.`, code: 'gateway_missing' }, { status: 409 });
  }
  if (!pool.publishedAt && pool.ownership.length === 0) {
    return NextResponse.json({ ok: true, data: { health: { state: 'noData', windowHours: hours, reason: 'This pool has not been applied to the gateway yet, so it cannot have served a request.' }, skipped: 0, truncated: false } });
  }
  const read = await readAttempts(hostAttemptPorts(), gw.resourceId, [poolApiId(pool.slug)], hours);
  if (!read.ok) return NextResponse.json({ ok: false, error: read.reason, code: read.code }, { status: read.status });
  return NextResponse.json({ ok: true, data: { health: computePoolHealth(read.parsed.records, hours), skipped: read.parsed.skipped, truncated: read.parsed.truncated } });
}));
