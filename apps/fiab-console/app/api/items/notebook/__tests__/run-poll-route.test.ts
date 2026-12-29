/**
 * Unit tests for the notebook run POLL route
 *   GET /api/items/notebook/[id]/runs/[runId]
 * covering the R3 wave-1 fixes:
 *   • #2 — phase-2 per-cell output accumulation ("Run all" renders every cell).
 *   • #3 — honest terminal-state mapping (a cancelled statement → error output,
 *          not a null the client polls to timeout; a shutting_down session →
 *          ok:false).
 *
 * The Livy client (getLivySession / submitLivyStatement / getLivyStatement) is
 * dynamically imported by the route and fully mocked, so @azure/identity never
 * loads under the pnpm-junctioned test sandbox.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
// #2947 — the route now runs the canonical ladder via authorizeItemWorkspace
// (null = admitted); `assertOwner` no longer exists.
vi.mock('@/lib/auth/workspace-guard', () => ({ authorizeItemWorkspace: vi.fn(async () => null) }));

const replaceMock = vi.fn();
const patchMock = vi.fn();
const readMock = vi.fn();
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: vi.fn(async () => ({
    item: () => ({ read: readMock, replace: replaceMock, patch: patchMock }),
  })),
}));

vi.mock('@/lib/azure/synapse-dev-client', () => ({
  getLivySession: vi.fn(),
  submitLivyStatement: vi.fn(),
  getLivyStatement: vi.fn(),
}));
const cancelLivyStatement = vi.fn();
const getLivySessionLog = vi.fn();
vi.mock('@/lib/azure/synapse-livy-client', () => ({ cancelLivyStatement: (...a: unknown[]) => cancelLivyStatement(...a), getLivySessionLog: (...a: unknown[]) => getLivySessionLog(...a) }));
const getJobRun = vi.fn();
const getRunOutput = vi.fn();
vi.mock('@/lib/azure/databricks-client', () => ({ getJobRun: (...a: unknown[]) => getJobRun(...a), getRunOutput: (...a: unknown[]) => getRunOutput(...a) }));

import { DELETE, GET } from '../[id]/runs/[runId]/route';
import { GET as LOG } from '../[id]/runs/[runId]/log/route';
import { ownSparkSessionName } from '@/lib/api/synapse-access';
import { signRunId } from '@/lib/notebook/run-ownership';
import { getSession } from '@/lib/auth/session';
import { getLivySession, submitLivyStatement, getLivyStatement } from '@/lib/azure/synapse-dev-client';

const sessionOf = (oid: string) => `${ownSparkSessionName({ claims: { oid } } as any)}nb-1`;
const NB = { id: 'nb1', itemType: 'notebook', displayName: 'nb', state: {} };

function getReq(ws = 'ws1') {
  return { nextUrl: new URL(`http://x/api/items/notebook/nb1/runs/x?workspaceId=${ws}`) } as any;
}
function ctxFor(runId: string) {
  return { params: Promise.resolve({ id: 'nb1', runId }) } as any;
}
function withState(state: any) {
  readMock.mockResolvedValue({ resource: { ...NB, state } });
}

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as any).mockReturnValue({ claims: { oid: 'u1' } });
  replaceMock.mockResolvedValue({});
  patchMock.mockResolvedValue({});
  process.env.SESSION_SECRET = 'unit-test-only';
  (getLivySession as any).mockResolvedValue({ id: 5, state: 'busy', name: sessionOf('u1') });
});

describe('phase-2 cellOutputs accumulation (R3 #2)', () => {
  const twoCellPending = () => ({
    pendingRuns: {
      'spark:pool1:5': {
        queue: [
          { source: 'print(1)', lang: 'pyspark', cellId: 'c1' },
          { source: 'print(2)', lang: 'pyspark', cellId: 'c2' },
        ],
        qIdx: 1,
        startedAt: new Date().toISOString(),
      },
    },
  });

  it('attributes the finished cell output and submits the next cell', async () => {
    withState(twoCellPending());
    (getLivyStatement as any).mockResolvedValue({ id: 10, state: 'available', output: { status: 'ok', data: { 'text/plain': 'out-c1' } } });
    (submitLivyStatement as any).mockResolvedValue({ id: 11, state: 'running' });

    const res = await GET(getReq(), ctxFor('spark:pool1:5:10'));
    const j = await res.json();

    // The just-finished cell c1 is attributed; c2 is now running.
    expect(j.cellOutputs.c1.status).toBe('ok');
    expect(j.cellOutputs.c1.textPlain).toBe('out-c1');
    expect(j.runId).toBe('spark:pool1:5:11');
    expect(submitLivyStatement).toHaveBeenCalledWith('pool1', 5, { code: 'print(2)', kind: 'pyspark' });
    // qIdx advanced + cellOutputs persisted for the next poll.
    const persisted = replaceMock.mock.calls.at(-1)![0].state.pendingRuns['spark:pool1:5'];
    expect(persisted.qIdx).toBe(2);
    expect(persisted.cellOutputs.c1.textPlain).toBe('out-c1');
  });

  it('on the LAST cell returns every cell output + the top-level output, and drops the queue entry', async () => {
    withState({
      pendingRuns: {
        'spark:pool1:5': {
          queue: [
            { source: 'print(1)', lang: 'pyspark', cellId: 'c1' },
            { source: 'print(2)', lang: 'pyspark', cellId: 'c2' },
          ],
          qIdx: 2,
          cellOutputs: { c1: { status: 'ok', textPlain: 'out-c1' } },
        },
      },
    });
    (getLivyStatement as any).mockResolvedValue({ id: 11, state: 'available', output: { status: 'ok', data: { 'text/plain': 'out-c2' } } });

    const res = await GET(getReq(), ctxFor('spark:pool1:5:11'));
    const j = await res.json();

    expect(j.output.status).toBe('ok');
    expect(j.output.textPlain).toBe('out-c2');
    expect(j.cellOutputs.c1.textPlain).toBe('out-c1');
    expect(j.cellOutputs.c2.textPlain).toBe('out-c2');
    expect(submitLivyStatement).not.toHaveBeenCalled();
    // Terminal → the queue entry is deleted so a re-run starts fresh.
    const persisted = replaceMock.mock.calls.at(-1)![0].state.pendingRuns;
    expect(persisted['spark:pool1:5']).toBeUndefined();
  });
});

describe('honest terminal-state mapping (R3 #3)', () => {
  it('maps a cancelled statement to an error output instead of null', async () => {
    withState({
      pendingRuns: {
        'spark:pool1:5': { queue: [{ source: 'print(1)', lang: 'pyspark', cellId: 'c1' }], qIdx: 1 },
      },
    });
    (getLivyStatement as any).mockResolvedValue({ id: 10, state: 'cancelled', output: null });

    const res = await GET(getReq(), ctxFor('spark:pool1:5:10'));
    const j = await res.json();

    expect(j.status).toBe('cancelled');
    expect(j.output.status).toBe('error');
    expect(j.output.ename).toBe('Cancelled');
    expect(j.cellOutputs.c1.status).toBe('error');
  });

  it('surfaces a shutting_down session as ok:false (phase 1)', async () => {
    withState({
      pendingRuns: { 'spark:pool1:5': { queue: [{ source: 'x', lang: 'pyspark', cellId: 'c1' }], qIdx: 0 } },
    });
    (getLivySession as any).mockResolvedValue({ name: sessionOf('u1'), id: 5, state: 'shutting_down' });

    const res = await GET(getReq(), ctxFor('spark:pool1:5'));
    const j = await res.json();

    expect(j.ok).toBe(false);
    expect(j.status).toBe('shutting_down');
    // R3 #4 — a terminal session cleans its stale pendingRuns entry so a resume
    // poll doesn't retry it forever. The clean is an ATOMIC Cosmos PATCH remove
    // (the replace variant raced the editor autosave and resurrected entries).
    const removed = patchMock.mock.calls.flatMap((c) => c[0]).map((op: any) => op.path);
    expect(removed).toContain('/state/pendingRuns/spark:pool1:5');
  });
});

describe('resume in-flight runs (R3 #4)', () => {
  it('phase-1 promote persists lastRunId (so a remount resumes the exact statement)', async () => {
    withState({
      pendingRuns: {
        'spark:pool1:5': {
          queue: [
            { source: 'print(1)', lang: 'pyspark', cellId: 'c1' },
            { source: 'print(2)', lang: 'pyspark', cellId: 'c2' },
          ],
          qIdx: 0,
          startedAt: new Date().toISOString(),
        },
      },
    });
    (getLivySession as any).mockResolvedValue({ name: sessionOf('u1'), id: 5, state: 'idle' });
    (submitLivyStatement as any).mockResolvedValue({ id: 20, state: 'running' });

    const res = await GET(getReq(), ctxFor('spark:pool1:5'));
    const j = await res.json();

    expect(j.runId).toBe('spark:pool1:5:20');
    const persisted = replaceMock.mock.calls.at(-1)![0].state.pendingRuns['spark:pool1:5'];
    expect(persisted.qIdx).toBe(1);
    expect(persisted.lastRunId).toBe('spark:pool1:5:20');
  });

  it('phase-2 chain persists the next lastRunId', async () => {
    withState({
      pendingRuns: {
        'spark:pool1:5': {
          queue: [
            { source: 'print(1)', lang: 'pyspark', cellId: 'c1' },
            { source: 'print(2)', lang: 'pyspark', cellId: 'c2' },
          ],
          qIdx: 1,
        },
      },
    });
    (getLivyStatement as any).mockResolvedValue({ id: 20, state: 'available', output: { status: 'ok', data: { 'text/plain': 'a' } } });
    (submitLivyStatement as any).mockResolvedValue({ id: 21, state: 'running' });

    const res = await GET(getReq(), ctxFor('spark:pool1:5:20'));
    const j = await res.json();

    expect(j.runId).toBe('spark:pool1:5:21');
    const persisted = replaceMock.mock.calls.at(-1)![0].state.pendingRuns['spark:pool1:5'];
    expect(persisted.lastRunId).toBe('spark:pool1:5:21');
  });

  it('maps a session Livy already reaped (404) to an honest SessionGone error + cleans the entry', async () => {
    withState({
      pendingRuns: { 'spark:pool1:5': { queue: [{ source: 'x', lang: 'pyspark', cellId: 'c1' }], qIdx: 1, lastRunId: 'spark:pool1:5' } },
    });
    (getLivySession as any).mockRejectedValue(new Error('getLivySession(pool1/5) failed 404: session not found'));

    const res = await GET(getReq(), ctxFor('spark:pool1:5'));
    const j = await res.json();

    // ok:true (renders on the cell) with an honest terminal error, not a 502.
    expect(j.ok).toBe(true);
    expect(j.output.status).toBe('error');
    expect(j.output.ename).toBe('SessionGone');
    // Atomic PATCH-remove cleanup (see the terminal-state test above).
    const removed = patchMock.mock.calls.flatMap((c) => c[0]).map((op: any) => op.path);
    expect(removed).toContain('/state/pendingRuns/spark:pool1:5');
  });

  it('rethrows a NON-404 getLivySession error (transient — entry preserved)', async () => {
    withState({
      pendingRuns: { 'spark:pool1:5': { queue: [{ source: 'x', lang: 'pyspark', cellId: 'c1' }], qIdx: 0 } },
    });
    (getLivySession as any).mockRejectedValue(new Error('getLivySession(pool1/5) failed 503: gateway'));

    const res = await GET(getReq(), ctxFor('spark:pool1:5'));
    const j = await res.json();

    // Outer catch → error status; the stale entry is NOT cleaned on a transient blip.
    expect(j.ok).toBe(false);
    expect(replaceMock).not.toHaveBeenCalled();
  });
});

describe('rich output shapes (R3 #5)', () => {
  const twoCell = (qIdx: number, cellOutputs?: any) => ({
    pendingRuns: {
      'spark:pool1:5': {
        queue: [
          { source: 'plot()', lang: 'pyspark', cellId: 'c1' },
          { source: 'print(2)', lang: 'pyspark', cellId: 'c2' },
        ],
        qIdx, ...(cellOutputs ? { cellOutputs } : {}),
      },
    },
  });

  it('passes image/png + text/html through cellOutputs to the client, but persists a LEAN copy (no image) to Cosmos', async () => {
    withState(twoCell(1));
    (getLivyStatement as any).mockResolvedValue({
      id: 20, state: 'available',
      output: { status: 'ok', data: { 'text/plain': 'fig', 'image/png': 'PNGDATA', 'text/html': '<b>hi</b>' } },
    });
    (submitLivyStatement as any).mockResolvedValue({ id: 21, state: 'running' });

    const res = await GET(getReq(), ctxFor('spark:pool1:5:20'));
    const j = await res.json();

    // Client copy carries the rich shapes.
    expect(j.cellOutputs.c1.data['image/png']).toBe('PNGDATA');
    expect(j.cellOutputs.c1.data['text/html']).toBe('<b>hi</b>');
    // Persisted copy is lean (Cosmos-safe): text kept, image dropped.
    const persisted = replaceMock.mock.calls.at(-1)![0].state.pendingRuns['spark:pool1:5'];
    expect(persisted.cellOutputs.c1.textPlain).toBe('fig');
    expect(persisted.cellOutputs.c1.data).toBeUndefined();
  });

  it('drops an image payload larger than the ~2MB cap', async () => {
    withState(twoCell(1));
    const huge = 'A'.repeat(2_000_001);
    (getLivyStatement as any).mockResolvedValue({
      id: 20, state: 'available',
      output: { status: 'ok', data: { 'text/plain': 'fig', 'image/png': huge } },
    });
    (submitLivyStatement as any).mockResolvedValue({ id: 21, state: 'running' });

    const res = await GET(getReq(), ctxFor('spark:pool1:5:20'));
    const j = await res.json();

    // Over-cap image is not shipped; the text still is.
    expect(j.cellOutputs.c1.data).toBeUndefined();
    expect(j.cellOutputs.c1.textPlain).toBe('fig');
  });
});

describe('a run belongs to whoever started it', () => {
  const others = () => (getLivySession as any).mockResolvedValue({ id: 5, state: 'idle', name: sessionOf('u2') });
  const statement = { id: 9, state: 'available', output: { status: 'ok', data: { 'text/plain': 'their data' } } };

  // Each BREAKS IF the route goes back to notebook access alone.
  it('refuses to send code into another user\'s session', async () => {
    withState({ code: 'print(1)' }); others();
    const res = await GET(getReq(), ctxFor('spark:pool1:5'));
    expect(res.status).toBe(403);
    expect(submitLivyStatement).not.toHaveBeenCalled();
  });
  it('refuses to read a result from another user\'s session', async () => {
    withState({}); others();
    (getLivyStatement as any).mockResolvedValue(statement);
    const res = await GET(getReq(), ctxFor('spark:pool1:5:9'));
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain('their data');
  });
  it('refuses to stop another user\'s cell, and stops the caller\'s own', async () => {
    withState({}); others();
    expect((await DELETE(getReq(), ctxFor('spark:pool1:5:9'))).status).toBe(403);
    expect(cancelLivyStatement).not.toHaveBeenCalled();
    (getLivySession as any).mockResolvedValue({ id: 5, state: 'busy', name: sessionOf('u1') });
    expect((await DELETE(getReq(), ctxFor('spark:pool1:5:9'))).status).toBe(200);
    expect(cancelLivyStatement).toHaveBeenCalledTimes(1);
  });
  it('refuses another user\'s driver log, and serves the caller\'s own', async () => {
    getLivySessionLog.mockResolvedValue({ from: 0, total: 1, log: ['line'] });
    withState({}); others();
    expect((await LOG(getReq(), ctxFor('spark:pool1:5'))).status).toBe(403);
    expect(getLivySessionLog).not.toHaveBeenCalled();
    (getLivySession as any).mockResolvedValue({ id: 5, state: 'busy', name: sessionOf('u1') });
    expect((await (await LOG(getReq(), ctxFor('spark:pool1:5'))).json()).lines).toEqual(['line']);
  });
  it('reads a Databricks run only with the id this notebook was given', async () => {
    withState({});
    getJobRun.mockResolvedValue({ state: { life_cycle_state: 'RUNNING' } });
    expect((await GET(getReq(), ctxFor('databricks:7'))).status).toBe(403);
    expect((await GET(getReq(), ctxFor(signRunId('another', 'databricks:7')))).status).toBe(403);
    expect(getJobRun).not.toHaveBeenCalled();
    const mine = signRunId('nb1', 'databricks:7');
    const j = await (await GET(getReq(), ctxFor(mine))).json();
    expect(j).toMatchObject({ ok: true, status: 'RUNNING', runId: mine });
    expect(getJobRun).toHaveBeenCalledWith(7);
  });
});
