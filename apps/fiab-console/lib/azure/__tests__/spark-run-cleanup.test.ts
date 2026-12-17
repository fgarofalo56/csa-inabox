/**
 * Regression spec: the UAT Spark clean-up must not be truncated by its own
 * page budget (loom-roll-and-validate 50084999747 / 50094292561 rolled back on
 * `UAT_SPARK_CLEANUP ... census truncated` with 0 errors).
 *
 * The real `walkRecentBatches` runs against a fake page server; only the
 * transport (`synapse-dev-client`) and the sessions census are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SparkBatchJob } from '@/lib/azure/livy-batch-paging';

const TAG = 'abcdef123456';

let pool: SparkBatchJob[] = [];
let totalReported = true;
const cancelled: number[] = [];
const requests: Array<{ from: number; size: number }> = [];

vi.mock('@/lib/azure/synapse-dev-client', async () => {
  const paging = await vi.importActual<typeof import('@/lib/azure/livy-batch-paging')>(
    '@/lib/azure/livy-batch-paging',
  );
  return {
    listSparkPools: async () => [{ name: 'pool1' }],
    cancelSparkBatchJob: async (_p: string, id: number) => { cancelled.push(id); },
    // Same wiring as the real client: bind the page fetcher to the walker and
    // forward `opts` untouched.
    listRecentSparkBatchJobs: (_p: string, limit: number, opts?: any) =>
      paging.walkRecentBatches(
        async (from, size) => {
          requests.push({ from, size });
          const rows = pool.slice(from, from + size);
          return (totalReported ? { from, total: pool.length, sessions: rows } : { from, sessions: rows }) as any;
        },
        'test',
        limit,
        opts,
      ),
  };
});
vi.mock('@/lib/azure/synapse-livy-client', () => ({
  listLivySessionsResult: async () => ({ sessions: [], total: 0, scanned: 0, truncatedBy: null }),
  killLivySession: async () => {},
}));

import { cancelUatRunSparkWork } from '../spark-run-cleanup';
import { LIVY_MAX_WALK_PAGES, pagesForRecentWindow } from '../livy-batch-paging';

/** Ascending ids 0..n-1; the run's batch is the NEWEST (id n-1). */
function ascending(n: number): SparkBatchJob[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i,
    name: i === n - 1 ? `job-uat-${TAG}` : `old-${i}`,
    state: i === n - 1 ? 'running' : 'success',
  })) as SparkBatchJob[];
}

beforeEach(() => {
  cancelled.length = 0;
  requests.length = 0;
  totalReported = true;
});

describe('cancelUatRunSparkWork batch census', () => {
  it('a 250-batch pool is fully inspected: not incomplete, newest run batch cancelled', async () => {
    pool = ascending(250);
    const r = await cancelUatRunSparkWork(TAG);
    // Breaks if the walk is given only LIVY_MAX_WALK_PAGES (10): head + tail + 8
    // backward pages = 180 rows, budget spent, truncatedBy 'pages'.
    expect(r.incomplete).toBe(false);
    expect(r.errors).toEqual([]);
    expect(cancelled).toEqual([249]);
    expect(r.batchesCancelled).toBe(1);
    expect(requests.length).toBe(pagesForRecentWindow(200)); // 11 > 10
    expect(requests.length).toBeGreaterThan(LIVY_MAX_WALK_PAGES);
  });

  it('fail-closed pin: a pool whose listing cannot be navigated within the budget stays incomplete', async () => {
    // No `total` => the walk must read to the END (500 rows = 26 pages) and the
    // 11-page budget cannot. Breaks (goes green->red) if the
    // `if (recent.truncatedBy) out.incomplete = true` line is removed.
    pool = ascending(500);
    totalReported = false;
    const r = await cancelUatRunSparkWork(TAG);
    expect(r.incomplete).toBe(true);
    expect(requests.length).toBe(pagesForRecentWindow(200));
  });

  it('the window is wide enough for the newest rows: run batch is inside the 200 newest', async () => {
    // Boundary: exactly 200 rows, run batch at the NEWEST end and a second run
    // batch at the OLDEST edge of the window (id 0 of 200). Both must be seen.
    pool = ascending(200);
    pool[0] = { ...pool[0], name: `edge-uat-${TAG}`, state: 'running' } as SparkBatchJob;
    const r = await cancelUatRunSparkWork(TAG);
    expect(r.incomplete).toBe(false);
    expect(cancelled.sort((a, b) => a - b)).toEqual([0, 199]);
  });

  it('pagesForRecentWindow(200) is 11, and never below the default cap', () => {
    expect(pagesForRecentWindow(200)).toBe(11);
    expect(pagesForRecentWindow(20)).toBe(LIVY_MAX_WALK_PAGES);
    expect(pagesForRecentWindow(NaN)).toBe(LIVY_MAX_WALK_PAGES);
  });
});
