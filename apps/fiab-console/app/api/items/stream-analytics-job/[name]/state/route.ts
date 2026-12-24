/**
 * POST /api/items/stream-analytics-job/[name]/state
 *   Body: { action: 'start' | 'stop' }
 *   Real ARM POST against /streamingjobs/{name}/(start|stop). Returns 202
 *   from Azure; we surface as { ok: true } once accepted.
 */
import { NextRequest, NextResponse } from 'next/server';
import { startJob, stopJob, AsaNotConfiguredError } from '@/lib/azure/stream-analytics-client';
import { withSession } from '@/lib/api/route-toolkit';
import { denyAsaJob } from '@/lib/api/stream-analytics-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Applies to the NOT-CONFIGURED condition only — the one case where the env
 * vars really are the remediation.
 *
 * #3573 / `deploy-integrity.md` R7: this hint used to ride the generic 502 as
 * well, so a 403, a throttle or a DNS failure on a deployment where LOOM_ASA_RG
 * was set correctly told the operator to go set LOOM_ASA_RG — a cause the code
 * had established nothing about. The 502 below now carries the ARM error and
 * nothing else.
 */
const HINT =
  'Provision an ASA job (bicep: platform/fiab/bicep/modules/landing-zone/stream-analytics.bicep, ' +
  'flag enableStreamAnalytics=true) and set LOOM_ASA_RG (and LOOM_ASA_SUB if different).';

export const POST = withSession<{ name: string }>(async (req: NextRequest, { session, params }) => {
  const name = params?.name;
  if (!name) return NextResponse.json({ ok: false, error: 'name required' }, { status: 400 });
  const body = await req.json().catch(() => null) as { action?: string } | null;
  if (!body || (body.action !== 'start' && body.action !== 'stop')) {
    return NextResponse.json(
      { ok: false, error: "body must be { action: 'start' | 'stop' }" },
      { status: 400 },
    );
  }
  try {
    const denied = await denyAsaJob(session, name, 'run');
    if (denied) return denied;
    if (body.action === 'start') await startJob(name);
    else await stopJob(name);
    return NextResponse.json({ ok: true, action: body.action });
  } catch (e: any) {
    if (e instanceof AsaNotConfiguredError) {
      return NextResponse.json({ ok: false, error: e.message, hint: HINT }, { status: 501 });
    }
    return NextResponse.json(
      { ok: false, error: e?.message || String(e) },
      { status: 502 },
    );
  }
});
