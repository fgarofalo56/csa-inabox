/**
 * #5691: the Spark run marker selects ONLY the work a tagged run started.
 * Every `it` names the input that breaks it (assertion-design.md).
 */
import { describe, it, expect, vi } from 'vitest';
import {
  parseUatRunTag, runWithUatRunTag, stampSparkName, sparkNameBelongsToRun, UAT_RUN_HEADER,
} from '../spark-run-marker';

const TAG = 'a1b2c3d4e5f60718';
const OTHER = 'ffffffffffffffff';

describe('spark-run-marker', () => {
  it('parseUatRunTag accepts a generated tag and rejects uppercase, short, long and injected values', () => {
    expect(parseUatRunTag(TAG)).toBe(TAG);
    expect(parseUatRunTag('ABCDEFGH12')).toBeNull();       // uppercase
    expect(parseUatRunTag('abc123')).toBeNull();           // 6 chars < 8
    expect(parseUatRunTag('a'.repeat(33))).toBeNull();     // 33 chars > 32
    expect(parseUatRunTag(`${TAG}-x`)).toBeNull();         // dash
    expect(parseUatRunTag(null)).toBeNull();
  });

  it('stamps a name only inside a tagged request, and leaves a person session name untouched outside it', () => {
    expect(stampSparkName('loom-session-1')).toBe('loom-session-1');
    const inside = runWithUatRunTag(TAG, () => stampSparkName('loom-session-1'));
    expect(inside).toBe(`loom-session-1-uat-${TAG}`);
    expect(runWithUatRunTag(null, () => stampSparkName('x'))).toBe('x');
  });

  it('keeps the tag across an await (the Livy calls happen after async hops)', async () => {
    const name = await runWithUatRunTag(TAG, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return stampSparkName('s');
    });
    expect(name).toBe(`s-uat-${TAG}`);
  });

  it('belongsToRun matches exactly this tag: another run, an unstamped name and a person session do not match', () => {
    expect(sparkNameBelongsToRun(`loom-session-1-uat-${TAG}`, TAG)).toBe(true);
    expect(sparkNameBelongsToRun(`loom-session-1-uat-${OTHER}`, TAG)).toBe(false);
    expect(sparkNameBelongsToRun('frank-notebook-session', TAG)).toBe(false);
    expect(sparkNameBelongsToRun(null, TAG)).toBe(false);
    // A malformed tag selects nothing, so "" or a wildcard can never mean everything on the pool.
    expect(sparkNameBelongsToRun('anything-uat-', '')).toBe(false);
  });

  it('header name is the one the runner sends', () => {
    expect(UAT_RUN_HEADER).toBe('x-loom-uat-run');
  });
});

// Cleanup selects by name suffix only. Pool has: 2 of this run (one running, one dead), 1 of another
// run, 1 person session. Only the running one of THIS run may be killed.
const kill = vi.fn(async () => undefined);
const cancelBatch = vi.fn(async () => undefined);
vi.mock('@/lib/azure/synapse-dev-client', () => ({
  listSparkPools: async () => [{ name: 'loombatch' }],
  cancelSparkBatchJob: (...a: unknown[]) => (cancelBatch as unknown as (...x: unknown[]) => unknown)(...a),
  listRecentSparkBatchJobs: async () => ({
    sessions: [
      { id: 9, name: `batch-uat-${TAG}`, state: 'running' },
      { id: 8, name: `batch-uat-${OTHER}`, state: 'running' },
    ],
    total: 2, scanned: 2, truncatedBy: null,
  }),
}));
vi.mock('@/lib/azure/synapse-livy-client', () => ({
  listLivySessionsResult: async () => ({
    sessions: [
      { id: 1, name: `s-uat-${TAG}`, state: 'idle' },
      { id: 2, name: `s-uat-${TAG}`, state: 'dead' },
      { id: 3, name: `s-uat-${OTHER}`, state: 'idle' },
      { id: 4, name: 'frank-notebook-session', state: 'idle' },
    ],
    total: 4, scanned: 4, truncatedBy: null,
  }),
  killLivySession: (...a: unknown[]) => (kill as unknown as (...x: unknown[]) => unknown)(...a),
}));

describe('cancelUatRunSparkWork', () => {
  it('kills exactly the live session and batch of this run, counts the dead one, touches nothing else', async () => {
    const { cancelUatRunSparkWork } = await import('../spark-run-cleanup');
    const r = await cancelUatRunSparkWork(TAG);
    expect(kill.mock.calls).toEqual([['loombatch', 1]]);          // not 2 (dead), not 3 (other run), not 4 (person)
    expect(cancelBatch.mock.calls).toEqual([['loombatch', 9]]);   // not 8 (other run)
    expect(r).toMatchObject({ sessionsCancelled: 1, batchesCancelled: 1, alreadyTerminal: 1, errors: [], incomplete: false });
  });
});
