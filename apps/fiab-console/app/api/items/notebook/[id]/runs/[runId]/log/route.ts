/**
 * GET /api/items/notebook/[id]/runs/[runId]/log?workspaceId=...&from=&size=
 *   → { ok, from, total, lines: string[] }
 *
 * DRIVER-LOG slice for an in-flight (or finished) notebook run — the
 * Databricks/Synapse-parity "driver logs" stream (#63 output fidelity). Tail by
 * re-requesting with from = max(0, total - size) from the previous response.
 *
 *   spark:<pool>:<sessionId>[:stmt] → Livy session log (real stdout/stderr of
 *     the Spark driver, includes cold-start progress — useful long before the
 *     first statement returns).
 *   aml-ci:<jobName>               → terminal-state artifact log (best-effort;
 *     empty while the job is still running — AML exposes artifacts at end).
 *   databricks:<runId>             → honest 501 (cluster log delivery is a
 *     cluster-config concern, not a per-run API).
 *
 * Needs access to the notebook, and the run must be the caller's own Spark session
 * or a run this notebook started (`lib/notebook/run-ownership`).
 */
import { NextRequest, NextResponse } from 'next/server';
import { NOT_THIS_NOTEBOOKS_RUN, openRunId } from '@/lib/notebook/run-ownership';
import { denyOthersSession } from '@/lib/notebook/deny-others-session';
import { apiError } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string; runId: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, read-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'notebook',
      allowReadRoles: true,
      notFound: 'notebook not found',
    });
    if (denied) return denied;
  }

  const requested = decodeURIComponent((await ctx.params).runId);
  const runId = requested.startsWith('spark:') ? requested : openRunId((await ctx.params).id, requested);
  if (!runId) return NextResponse.json(NOT_THIS_NOTEBOOKS_RUN, { status: 403 });
  const from = Math.max(0, Number(req.nextUrl.searchParams.get('from')) || 0);
  const size = Math.min(1000, Math.max(1, Number(req.nextUrl.searchParams.get('size')) || 200));

  if (runId.startsWith('spark:')) {
    const [, pool, sessionIdStr] = runId.split(':');
    const sessionId = Number(sessionIdStr);
    if (!pool || !Number.isFinite(sessionId)) return apiError('malformed runId', 400);
    try {
      const denied = await denyOthersSession(s, (await ctx.params).id, workspaceId, pool, sessionId);
      if (denied) return denied;
      const { getLivySessionLog } = await import('@/lib/azure/synapse-livy-client');
      const slice = await getLivySessionLog(pool, sessionId, from, size);
      return NextResponse.json({ ok: true, from: slice.from, total: slice.total, lines: slice.log });
    } catch (e) {
      return apiError(`driver log unavailable: ${(e as Error)?.message || e}`, 502);
    }
  }

  if (runId.startsWith('aml-ci:')) {
    try {
      const { getCiJobLog } = await import('@/lib/azure/aml-client');
      const log = await getCiJobLog(runId.slice('aml-ci:'.length));
      const lines = log ? log.split('\n') : [];
      return NextResponse.json({ ok: true, from: 0, total: lines.length, lines: lines.slice(-size) });
    } catch (e) {
      return apiError(`driver log unavailable: ${(e as Error)?.message || e}`, 502);
    }
  }

  return NextResponse.json(
    { ok: false, error: `Driver-log streaming is not yet supported for this backend (${runId.split(':')[0]}).` },
    { status: 501 },
  );
}
