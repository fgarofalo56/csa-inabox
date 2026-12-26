/**
 * GET /api/aml/runs/[runId]/metrics?metricKey=<key>
 *
 * Per-run metric data from the AML MLflow tracking server. Backs the ML
 * Experiment editor's run-detail metric step charts and the compare-runs
 * overlaid chart (each run's full step/value series).
 *
 * Query:
 *   ?metricKey=<key>   → full step/value/timestamp history for that metric
 *   (omitted)          → the run + its available metric keys only
 *
 * Real backend:
 *   GET <mlflow-base>/api/2.0/mlflow/runs/get
 *   GET <mlflow-base>/api/2.0/mlflow/metrics/get-history
 * (see lib/azure/mlflow-client.ts).
 *
 * Needs read access to the item that recorded the run, or the Scale role.
 *
 * Honest gate: 200 with { ok: true, configured: false, missing, hint } when the
 * AML env / LOOM_MLFLOW_TRACKING_URI isn't set.
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denyMlRead } from '@/lib/api/ml-object-access';
import {
  getRun,
  getMetricHistory,
  MlflowNotConfiguredError,
  MlflowError,
} from '@/lib/azure/mlflow-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ runId: string }>(async (req, { session, params }) => {
  const runId = decodeURIComponent(params.runId);
  const metricKey = new URL(req.url).searchParams.get('metricKey') || undefined;

  const denied = await denyMlRead(session, 'aml-job', runId);
  if (denied) return denied;
  try {
    if (metricKey) {
      const history = await getMetricHistory(runId, metricKey);
      return NextResponse.json({ ok: true, configured: true, runId, metricKey, history });
    }
    const run = await getRun(runId);
    if (!run) {
      return NextResponse.json({ ok: false, error: `Run "${runId}" not found` }, { status: 404 });
    }
    const metricKeys = Array.from(new Set(run.metrics.map((m) => m.key))).sort();
    return NextResponse.json({ ok: true, configured: true, runId, run, metricKeys });
  } catch (e: any) {
    if (e instanceof MlflowNotConfiguredError) {
      return NextResponse.json({
        ok: true,
        configured: false,
        runId,
        run: null,
        metricKeys: [],
        history: [],
        missing: e.missing,
        hint: e.hint,
      });
    }
    const status = e instanceof MlflowError ? e.status : 502;
    return NextResponse.json(
      { ok: false, error: e?.message || String(e), body: e?.body },
      { status },
    );
  }
});
