/**
 * GET /api/aml/runs/[runId]/traces            → { ok, traces[] }   (list)
 * GET /api/aml/runs/[runId]/traces?traceId=<id> → { ok, spans[] }  (span tree)
 *
 * DBX-10: the run_id-joined GenAI Traces tab on the ML Experiment editor.
 * MLflow 3.x exports GenAI traces as OpenTelemetry spans into the SAME App
 * Insights resource the Foundry `tracing` (AIF-13) surface already reads — we
 * reuse that shared trace store (no new resource, no duplicate store), joined by
 * the MLflow run id stamped on the span customDimensions.
 *
 * Real backend:
 *   POST <appInsights>/api/query   (KQL over dependencies/requests/customEvents)
 * via lib/azure/foundry-client.ts (queryTracesByRunId / queryTraceDetail).
 *
 * Honest gate: 503 { ok:false, notDeployed:true, hint } when the Foundry hub has
 * no Application Insights bound (the OTel trace target).
 *
 * Needs read access to the item that recorded the run, or the Scale role, like
 * the other routes of a run. A trace opens only under the run it belongs to.
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denyMlRead } from '@/lib/api/ml-object-access';
import { queryTracesByRunId, queryTraceDetail, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ runId: string }>(async (req, { session, params }) => {
  const runId = decodeURIComponent(params.runId);
  const traceId = new URL(req.url).searchParams.get('traceId') || undefined;

  const denied = await denyMlRead(session, 'aml-job', runId);
  if (denied) return denied;
  try {
    if (traceId) {
      const [own] = await queryTracesByRunId(runId, 24 * 30, traceId);
      if (!own) return NextResponse.json({ ok: false, error: 'This run has no trace with that id in the last 30 days.' }, { status: 404 });
      const { spans } = await queryTraceDetail(own.traceId);
      return NextResponse.json({ ok: true, traceId: own.traceId, spans });
    }
    const traces = await queryTracesByRunId(runId);
    return NextResponse.json({ ok: true, runId, traces });
  } catch (e: any) {
    if (e instanceof NotDeployedError) {
      return NextResponse.json({ ok: false, notDeployed: true, error: e.message, hint: e.hint }, { status: 503 });
    }
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
