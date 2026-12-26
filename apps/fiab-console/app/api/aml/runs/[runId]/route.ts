/**
 * POST /api/aml/runs/[runId]   — run lifecycle actions (real MLflow REST):
 *   { action: 'delete' }   → runs/delete   (soft-delete, lifecycle DELETED)
 *   { action: 'restore' }  → runs/restore  (un-archive)
 *   { action: 'archive' }  → runs/set-tag  + runs/delete  (mark + soft-delete)
 *   { action: 'clone' }    → runs/create + log-batch (copy params/tags)
 *
 * A clone copies the parameters and tags, so it needs read access to the item that
 * recorded the run, and the others edit access; or the Scale role.
 *
 * Honest gate: 200 { ok:true, configured:false, hint } when MLflow tracking
 * isn't configured. Backs the ML Experiment editor's run row actions.
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denyMlObject, denyMlRead, mlWorkItem, recordMlObject } from '@/lib/api/ml-object-access';
import {
  deleteRun, restoreRun, setRunTag, cloneRun,
  MlflowNotConfiguredError, MlflowError,
} from '@/lib/azure/mlflow-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ runId: string }>(async (req, { session, params }) => {
  const runId = decodeURIComponent(params.runId);
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action || '');
  try {
    if (['delete', 'restore', 'archive'].includes(action)) {
      const denied = await denyMlObject(session, 'aml-job', runId);
      if (denied) return denied;
    }
    if (action === 'delete') { await deleteRun(runId); return NextResponse.json({ ok: true, message: `Run ${runId} deleted.` }); }
    if (action === 'restore') { await restoreRun(runId); return NextResponse.json({ ok: true, message: `Run ${runId} restored.` }); }
    if (action === 'archive') {
      await setRunTag(runId, 'loom.archived', new Date().toISOString());
      await deleteRun(runId);
      return NextResponse.json({ ok: true, message: `Run ${runId} archived.` });
    }
    if (action === 'clone') {
      const work = await mlWorkItem(req, session);
      if ('denied' in work) return work.denied;
      const denied = await denyMlRead(session, 'aml-job', runId);
      if (denied) return denied;
      const run = await cloneRun(runId);
      await recordMlObject(work.item, 'aml-job', run.runId);
      return NextResponse.json({ ok: true, run, message: `Cloned to run ${run.runId}.` });
    }
    return NextResponse.json({ ok: false, error: `unknown action "${action}"` }, { status: 400 });
  } catch (e: any) {
    if (e instanceof MlflowNotConfiguredError) return NextResponse.json({ ok: true, configured: false, hint: e.hint, missing: e.missing });
    const status = e instanceof MlflowError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
