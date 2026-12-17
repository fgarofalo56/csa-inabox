/**
 * POST /api/admin/spark/uat-cleanup { runTag } - cancel the Spark sessions and batches
 * a tagged automated test run started (#5691).
 *
 * The workspace is private, so the suite calls this from inside the VNet (the loom-uat
 * job) when it ends. Selector is the run's own LEDGER (lib/azure/spark-run-ledger.ts, #5804):
 * the exact pool/kind/id of each session and batch the run's tagged requests created. No pool
 * history is listed on the normal path. An id-less ledger intent falls back to a listing bounded
 * to its pool, matched by the `-uat-<runTag>` suffix (lib/azure/spark-run-marker.ts). A tag that
 * is not a well-formed run tag is refused, so this can never mean "everything on the pool".
 *
 * Disclosed residual: the run tag is printed in the UAT log (UAT_SPARK_CLEANUP line). Anyone who can read
 * that log and holds a session could cancel that run's Spark work during the window; it selects nothing else.
 *
 * Returns ok:false (502) when any cancel or census failed, so a partial clean-up is
 * never reported as a clean one.
 */
import type { NextRequest } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { apiOk, apiError } from '@/lib/api/respond';
import { parseUatRunTag } from '@/lib/azure/spark-run-marker';
import { cancelUatRunSparkWork } from '@/lib/azure/spark-run-cleanup';
import { sparkPoolBackendStatus } from '@/lib/azure/spark-session-pool';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession(async (req: NextRequest) => {
  const body = (await req.json().catch(() => ({}))) as { runTag?: unknown };
  const tag = parseUatRunTag(typeof body.runTag === 'string' ? body.runTag : '');
  if (!tag) return apiError('runTag must be 8-32 lowercase letters/digits (the tag the run stamped)', 400);
  // No Synapse backend = this deployment cannot have started Livy work, so there is nothing to
  // cancel. Said plainly, not reported as a cancel.
  const backend = sparkPoolBackendStatus();
  if (backend.backend !== 'synapse' || !backend.configured) {
    return apiOk({ runTag: tag, pools: 0, sessionsCancelled: 0, batchesCancelled: 0, alreadyTerminal: 0, alreadyGone: 0, errors: [], incomplete: false, truncations: [], ledger: { created: 0, notCreated: 0, unresolved: 0 }, note: 'no Synapse Spark backend configured; nothing to cancel' });
  }
  const result = await cancelUatRunSparkWork(tag);
  if (result.errors.length > 0 || result.incomplete) {
    return apiError(
      `Spark clean-up for run ${tag} is NOT complete: ${result.errors.length} error(s)${result.incomplete ? `, unresolved: ${result.truncations[0] ?? 'an intent could not be accounted for'}` : ''}. First error: ${result.errors[0] ?? 'n/a'}`,
      502,
      { result },
    );
  }
  return apiOk({ runTag: tag, ...result });
});
