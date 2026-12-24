/**
 * Jobs on the deployment-default Databricks workspace (the Workspace Resources
 * navigator → Jobs group). Lists/creates/deletes/runs jobs on the workspace via
 * the real Databricks Jobs REST (api 2.1) so the navigator can render counts,
 * ＋ New, run-now and delete.
 *
 *   GET    /api/databricks/jobs            → { ok, jobs: [{job_id, name, tasks}] }
 *   POST   /api/databricks/jobs            body { name } → create empty single-task job
 *          /api/databricks/jobs            body { jobId, action:'run' } → run-now
 *   DELETE /api/databricks/jobs?jobId=N    → delete
 *
 * Honest 503 gate when LOOM_DATABRICKS_HOSTNAME is unset. Real REST. No mocks.
 */

import { isEstatePausedError } from '@/lib/estate/estate-wake-guard';
import { NextRequest, NextResponse } from 'next/server';
import {
  databricksConfigGate, listJobs, createJob, deleteJob, runJob,
} from '@/lib/azure/databricks-client';
import { withSession } from '@/lib/api/route-toolkit';
import { createDatabricksObject, deleteDatabricksObject, denyDatabricksObject } from '@/lib/api/databricks-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gate() {
  const g = databricksConfigGate();
  if (g) {
    return NextResponse.json(
      { ok: false, code: 'not_configured', error: `Databricks workspace not configured: set ${g.missing}.`, missing: g.missing },
      { status: 503 },
    );
  }
  return null;
}

export const GET = withSession(async (_req, { session }) => {
  const g = gate(); if (g) return g;
  try {
    const jobs = (await listJobs(100)).map((j) => ({
      job_id: j.job_id,
      name: j.settings?.name || `job-${j.job_id}`,
      tasks: Array.isArray(j.settings?.tasks) ? j.settings!.tasks!.length : 0,
      creator: j.creator_user_name,
    }));
    return NextResponse.json({ ok: true, jobs });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));

  // run-now path
  if (body?.action === 'run') {
    const jobId = Number(body?.jobId);
    if (!Number.isFinite(jobId)) return NextResponse.json({ ok: false, error: 'jobId is required' }, { status: 400 });
    const denied = await denyDatabricksObject(session, 'job', String(jobId)); if (denied) return denied;
    try {
      const run = await runJob(jobId);
      return NextResponse.json({ ok: true, run });
    } catch (e: any) {
      if (isEstatePausedError(e)) return NextResponse.json({ ok: false, error: e.message, estatePaused: true }, { status: 409 });
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  }

  const name: string = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
  try {
    // Create an empty single-task notebook job placeholder. The full task graph
    // is authored in the Databricks Job editor; this just registers the job so
    // it shows in the navigator and can be opened/edited.
    const r = await createDatabricksObject(req, session, 'job', (j) => String(j.job_id), () => createJob({
      name,
      max_concurrent_runs: 1,
      tasks: [],
    }));
    if ('denied' in r) return r.denied;
    return NextResponse.json({ ok: true, job: { job_id: r.made.job_id, name } });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const DELETE = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const jobId = Number(req.nextUrl.searchParams.get('jobId'));
  if (!Number.isFinite(jobId)) return NextResponse.json({ ok: false, error: 'jobId query param is required' }, { status: 400 });
  const denied = await denyDatabricksObject(session, 'job', String(jobId)); if (denied) return denied;
  try {
    await deleteDatabricksObject('job', String(jobId), () => deleteJob(jobId));
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
