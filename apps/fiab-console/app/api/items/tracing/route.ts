/**
 * GET /api/items/tracing?hours=24&operation=<name> — App Insights traces
 * bound to the Foundry hub workspace.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denyWithoutScaleRole } from '@/lib/api/scale-role';
import { queryTraces, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async (req: NextRequest, { session }) => {
  const denied = await denyWithoutScaleRole(session, 'Traces cover every agent and model call of this deployment, with the text of prompts and answers, so reading them needs the Scale role.');
  if (denied) return denied;
  const hours = Number(req.nextUrl.searchParams.get('hours')) || 24;
  const operation = req.nextUrl.searchParams.get('operation') || undefined;
  try {
    const traces = await queryTraces({ hours, operation });
    return NextResponse.json({ ok: true, traces, hours, operation });
  } catch (e: any) {
    if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
