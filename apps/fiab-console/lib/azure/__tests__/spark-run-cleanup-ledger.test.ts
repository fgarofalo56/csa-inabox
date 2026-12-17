/**
 * #5804: the UAT Spark clean-up cancels exactly the ids in the run's LEDGER and
 * never depends on how long a pool's history is. Every `it` names the input that
 * breaks it (assertion-design.md).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SparkLedgerEntry } from '../spark-run-ledger';

const TAG = 'a1b2c3d4e5f60718';
const OTHER = 'ffffffffffffffff';

const kill = vi.fn(async (_pool: string, _id: number) => undefined);
const cancelBatch = vi.fn(async (_pool: string, _id: number) => undefined);
const getSession = vi.fn();
const getBatch = vi.fn();
const listSessions = vi.fn();
const listBatches = vi.fn();

vi.mock('@/lib/azure/synapse-dev-client', () => ({
  // Kept so the OLD implementation (which called it) can be run against this file in a sandbox copy.
  listSparkPools: async () => [{ name: 'loombatch' }],
  cancelSparkBatchJob: (...a: [string, number]) => cancelBatch(...a),
  getSparkBatchJob: (...a: unknown[]) => getBatch(...a),
  listRecentSparkBatchJobs: (...a: unknown[]) => listBatches(...a),
}));
vi.mock('@/lib/azure/synapse-livy-client', () => ({
  killLivySession: (...a: [string, number]) => kill(...a),
  getLivySession: (...a: unknown[]) => getSession(...a),
  listLivySessionsResult: (...a: unknown[]) => listSessions(...a),
}));

import { _setSparkLedgerStoreForTests } from '../spark-run-ledger';
import { cancelUatRunSparkWork } from '../spark-run-cleanup';

const entry = (o: Partial<SparkLedgerEntry>): SparkLedgerEntry => ({
  id: `e-${Math.random()}`, runTag: TAG, pool: 'loombatch', kind: 'session', status: 'created', sparkId: 1,
  createdAt: 1, ttl: 60, ...o,
});
const useLedger = (rows: SparkLedgerEntry[]) =>
  _setSparkLedgerStoreForTests({ upsert: async () => undefined, listByTag: async () => rows });

/** A pool whose history is longer than any bounded walk: both listings always report truncation. */
function truncatedPool(matching: { sessions?: any[]; batches?: any[] } = {}) {
  listSessions.mockResolvedValue({ sessions: matching.sessions ?? [], total: 913, scanned: 40, truncatedBy: 'pages' });
  listBatches.mockResolvedValue({ sessions: matching.batches ?? [], total: 913, scanned: 200, truncatedBy: 'pages' });
}

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ id: 0, state: 'idle' });
  getBatch.mockResolvedValue({ id: 0, state: 'running' });
  _setSparkLedgerStoreForTests(null);
});

describe('cancelUatRunSparkWork (ledger-driven, #5804)', () => {
  it('a pool whose session AND batch listings always truncate still cleans up OK from complete ledger entries', async () => {
    // Breaks the OLD census: it read these listings, saw truncatedBy and reported incomplete:true.
    truncatedPool({
      // Name-matching work that is NOT in the ledger: must stay untouched (ledger is the selector).
      sessions: [{ id: 99, name: `x-uat-${TAG}`, state: 'idle' }],
      batches: [{ id: 98, name: `x-uat-${TAG}`, state: 'running' }],
    });
    useLedger([
      entry({ kind: 'session', sparkId: 11 }),
      entry({ kind: 'batch', sparkId: 22 }),
    ]);
    const r = await cancelUatRunSparkWork(TAG);
    expect(r).toMatchObject({ errors: [], incomplete: false, sessionsCancelled: 1, batchesCancelled: 1, truncations: [] });
    expect(kill.mock.calls).toEqual([['loombatch', 11]]);        // not 99
    expect(cancelBatch.mock.calls).toEqual([['loombatch', 22]]); // not 98
    expect(listSessions).not.toHaveBeenCalled();
    expect(listBatches).not.toHaveBeenCalled();
  });

  it('an intent with no id and a truncated listing that does not find it stays incomplete and names pool, listing, scanned/total', async () => {
    truncatedPool();
    useLedger([entry({ status: 'intent', kind: 'batch', sparkId: undefined })]);
    const r = await cancelUatRunSparkWork(TAG);
    expect(r.incomplete).toBe(true);
    expect(r.truncations).toHaveLength(1);
    expect(r.truncations[0]).toContain('loombatch batches listing cut short by pages (scanned 200 of 913)');
    expect(listSessions).not.toHaveBeenCalled(); // bounded to that pool AND kind
  });

  it('an intent with no id is cancelled when the listing finds it, even though that listing is truncated', async () => {
    truncatedPool({ sessions: [{ id: 7, name: `s-uat-${TAG}`, state: 'idle' }, { id: 8, name: `s-uat-${OTHER}`, state: 'idle' }] });
    useLedger([entry({ status: 'intent', kind: 'session', sparkId: undefined })]);
    const r = await cancelUatRunSparkWork(TAG);
    expect(kill.mock.calls).toEqual([['loombatch', 7]]);  // not 8: another run's tag
    expect(r).toMatchObject({ incomplete: false, sessionsCancelled: 1, errors: [] });
  });

  it('an intent that the listing already accounts for by its ledger id is not double-counted as the missing intent', async () => {
    // One created session (id 7) and one id-less intent; the listing only shows id 7.
    // Counting 7 toward the intent would hide the lost creation behind a truncated listing.
    truncatedPool({ sessions: [{ id: 7, name: `s-uat-${TAG}`, state: 'idle' }] });
    useLedger([entry({ kind: 'session', sparkId: 7 }), entry({ status: 'intent', kind: 'session', sparkId: undefined })]);
    const r = await cancelUatRunSparkWork(TAG);
    expect(r.incomplete).toBe(true);
    expect(kill.mock.calls).toEqual([['loombatch', 7]]); // cancelled once
  });

  it('a COMPLETE listing that finds nothing resolves an id-less intent as never created', async () => {
    listBatches.mockResolvedValue({ sessions: [], total: 3, scanned: 3, truncatedBy: null });
    useLedger([entry({ status: 'intent', kind: 'batch', sparkId: undefined })]);
    const r = await cancelUatRunSparkWork(TAG);
    expect(r).toMatchObject({ incomplete: false, errors: [], batchesCancelled: 0 });
  });

  it('a ledger that cannot be read FAILS the clean-up and cancels nothing', async () => {
    _setSparkLedgerStoreForTests({ upsert: async () => undefined, listByTag: async () => { throw new Error('cosmos 503'); } });
    const r = await cancelUatRunSparkWork(TAG);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('ledger read failed');
    expect(r.errors[0]).toContain('cosmos 503');
    expect(kill).not.toHaveBeenCalled();
    expect(cancelBatch).not.toHaveBeenCalled();
  });

  it("another run's ledger rows are never cancelled, even if the store hands them back", async () => {
    // A store that ignores its partition filter: only the runTag check protects the other run.
    useLedger([
      entry({ kind: 'session', sparkId: 11 }),
      entry({ kind: 'session', sparkId: 500, runTag: OTHER }),
      entry({ kind: 'batch', sparkId: 600, runTag: OTHER }),
    ]);
    await cancelUatRunSparkWork(TAG);
    expect(kill.mock.calls).toEqual([['loombatch', 11]]);
    expect(cancelBatch).not.toHaveBeenCalled();
  });

  it('skips terminal work, treats 404 as already gone, and reports a cancel failure in errors', async () => {
    useLedger([
      entry({ kind: 'session', sparkId: 1 }),  // dead -> terminal
      entry({ kind: 'session', sparkId: 2 }),  // lookup 404 -> gone
      entry({ kind: 'batch', sparkId: 3 }),    // cancel 404 -> gone
      entry({ kind: 'batch', sparkId: 4 }),    // cancel 500 -> error
      entry({ status: 'not-created', kind: 'batch', sparkId: undefined }),
    ]);
    getSession.mockImplementation(async (_p: string, id: number) => {
      if (id === 2) throw Object.assign(new Error('nope'), { status: 404 });
      return { id, state: 'dead' };
    });
    cancelBatch.mockImplementation(async (_p: string, id: number) => {
      throw Object.assign(new Error(`cancelSparkBatchJob failed ${id === 3 ? 404 : 500}`), { status: id === 3 ? 404 : 500 });
    });
    const r = await cancelUatRunSparkWork(TAG);
    expect(r).toMatchObject({ alreadyTerminal: 1, alreadyGone: 2, batchesCancelled: 0, sessionsCancelled: 0, incomplete: false });
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('batch loombatch/4');
    expect(kill).not.toHaveBeenCalled();
    expect(r.ledger).toEqual({ created: 4, notCreated: 1, unresolved: 0 });
  });
});
