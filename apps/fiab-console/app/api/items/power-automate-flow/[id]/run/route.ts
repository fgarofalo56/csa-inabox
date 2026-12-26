/**
 * POST /api/items/power-automate-flow/[id]/run?envId=<env> — trigger manual run.
 * Body: { inputs?: {...} } — passed as triggerOutputs to the manual trigger.
 */
import { NextRequest, NextResponse } from 'next/server';
import { runFlow, PowerPlatformError } from '@/lib/azure/powerplatform-client';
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

export const POST = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { params }) => {
  const envId = req.nextUrl.searchParams.get('envId');
  if (!envId) return NextResponse.json({ ok: false, error: 'envId query param required' }, { status: 400 });
  try {
    let body: any = {};
    try { body = await req.json(); } catch { /* empty body ok */ }
    const out = await runFlow(envId, params.id, body?.inputs);
    return NextResponse.json({ ok: true, runName: out.runName });
  } catch (e: any) { return err(e); }
}));
