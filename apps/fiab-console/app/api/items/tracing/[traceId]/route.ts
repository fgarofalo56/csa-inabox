/**
 * GET /api/items/tracing/[traceId] — the full span tree for one trace
 * (operation_Id), reconstructed from App Insights dependencies + requests.
 *
 * Returns the flat span list ordered by timestamp; the editor builds the
 * parent→child tree client-side via each span's parentId.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denyWithoutScaleRole } from '@/lib/api/scale-role';
import { queryTraceDetail, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ traceId: string }>(async (_req: NextRequest, { session, params }) => {
  const denied = await denyWithoutScaleRole(session, 'Traces cover every agent and model call of this deployment, with the text of prompts and answers, so reading them needs the Scale role.');
  if (denied) return denied;
  const traceId = decodeURIComponent(params.traceId || '');
  if (!traceId) return NextResponse.json({ ok: false, error: 'traceId required' }, { status: 400 });
  try {
    const { spans } = await queryTraceDetail(traceId);
    return NextResponse.json({ ok: true, traceId, spans });
  } catch (e: any) {
    if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
