/**
 * GET /api/items/power-automate-flow/[id]/runs?envId=<env>&top=<n> — run history.
 */
import { NextRequest, NextResponse } from 'next/server';
import { listFlowRuns, PowerPlatformError } from '@/lib/azure/powerplatform-client';
import { withSession } from '@/lib/api/route-toolkit';
import { ownAccount } from '@/lib/auth/own-account';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function err(e: any) {
  const status = e instanceof PowerPlatformError ? e.status : 502;
  return NextResponse.json(
    { ok: false, error: e?.message || String(e), hint: e?.hint, endpoint: e?.endpoint, body: e?.body },
    { status },
  );
}

export const GET = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { params }) => {
  const envId = req.nextUrl.searchParams.get('envId');
  if (!envId) return NextResponse.json({ ok: false, error: 'envId query param required' }, { status: 400 });
  const top = Number(req.nextUrl.searchParams.get('top') || '50');
  try {
    const runs = await listFlowRuns(envId, params.id, top);
    return NextResponse.json({ ok: true, envId, flowName: params.id, runs });
  } catch (e: any) { return err(e); }
}));
