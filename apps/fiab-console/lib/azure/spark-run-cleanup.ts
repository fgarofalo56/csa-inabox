/**
 * Cancel the Spark work a tagged test run started (#5691). Selector = the name
 * suffix stamped by `spark-run-marker`; never "everything on the pool".
 */
import { listSparkPools, cancelSparkBatchJob, listRecentSparkBatchJobs } from '@/lib/azure/synapse-dev-client';
import { listLivySessionsResult, killLivySession } from '@/lib/azure/synapse-livy-client';
import { sparkNameBelongsToRun } from '@/lib/azure/spark-run-marker';

const TERMINAL = new Set(['dead', 'killed', 'error', 'success', 'failed', 'cancelled', 'succeeded']);

export interface UatSparkCleanup {
  pools: number;
  sessionsCancelled: number;
  batchesCancelled: number;
  /** Matching work already finished: counted, not touched. */
  alreadyTerminal: number;
  /** Cancels that threw, and pools whose census could not be read. Non-empty = NOT fully cleaned. */
  errors: string[];
  /** True when a census was cut short, so matching work beyond it may remain. */
  incomplete: boolean;
}

export async function cancelUatRunSparkWork(tag: string): Promise<UatSparkCleanup> {
  const out: UatSparkCleanup = { pools: 0, sessionsCancelled: 0, batchesCancelled: 0, alreadyTerminal: 0, errors: [], incomplete: false };
  const pools = await listSparkPools();
  for (const p of pools) {
    const pool = p.name;
    out.pools += 1;
    try {
      const census = await listLivySessionsResult(pool);
      if (census.truncatedBy) out.incomplete = true;
      for (const s of census.sessions) {
        if (!sparkNameBelongsToRun(s.name, tag)) continue;
        if (TERMINAL.has(String(s.state).toLowerCase())) { out.alreadyTerminal += 1; continue; }
        try { await killLivySession(pool, s.id); out.sessionsCancelled += 1; }
        catch (e: any) { out.errors.push(`session ${pool}/${s.id}: ${e?.message || String(e)}`); }
      }
    } catch (e: any) {
      out.errors.push(`sessions ${pool}: ${e?.message || String(e)}`);
    }
    try {
      const recent = await listRecentSparkBatchJobs(pool, 200);
      if (recent.truncatedBy) out.incomplete = true;
      for (const b of recent.sessions) {
        if (!sparkNameBelongsToRun(b.name, tag)) continue;
        if (TERMINAL.has(String(b.state).toLowerCase())) { out.alreadyTerminal += 1; continue; }
        try { await cancelSparkBatchJob(pool, b.id); out.batchesCancelled += 1; }
        catch (e: any) { out.errors.push(`batch ${pool}/${b.id}: ${e?.message || String(e)}`); }
      }
    } catch (e: any) {
      out.errors.push(`batches ${pool}: ${e?.message || String(e)}`);
    }
  }
  return out;
}
