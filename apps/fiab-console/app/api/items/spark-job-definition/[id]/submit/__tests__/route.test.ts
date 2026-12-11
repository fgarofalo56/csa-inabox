/**
 * POST /api/items/spark-job-definition/[id]/submit — #5614.
 *
 * The environment a Spark job runs with is read from the item's STORED state
 * only. A request body naming an `environmentId` — here one belonging to
 * ANOTHER workspace — must never reach `resolveSessionEnvironment` (the
 * attached spark-environment path) nor the legacy `environment` load.
 *
 * Breaking input: body `{ environmentId: 'env-ws-B' }`. If the route read the
 * body's environmentId (the pre-#5614 shape `{ ...stored, ...override }`, or a
 * state merged with the body), the resolver would see 'env-ws-B' and the
 * other workspace's conf would land in the submitted batch.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const STORED_ENV = 'env-ws-A';
const FOREIGN_ENV = 'env-ws-B';

const resolveCalls: Array<{ id: string; workspaceId: string; state: Record<string, unknown> }> = [];
const loadOwnedCalls: Array<[string, string]> = [];
const submit = vi.fn();

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'tenant-1' } }),
}));

vi.mock('../../../../_lib/item-crud', () => ({
  jerr: (error: string, status: number) =>
    new Response(JSON.stringify({ ok: false, error }), { status, headers: { 'content-type': 'application/json' } }),
  loadOwnedItem: async (id: string, type: string) => {
    loadOwnedCalls.push([id, type]);
    if (type === 'spark-job-definition') {
      return {
        id: 'sjd-1', workspaceId: 'ws-A', displayName: 'job', itemType: type,
        state: { environmentId: STORED_ENV, spec: { pool: 'loompool', file: 'abfss://c@a.dfs.core.windows.net/m.py', language: 'PySpark' } },
      };
    }
    // Any legacy `environment` load — the foreign one would be in ws-B.
    return { id, workspaceId: id === FOREIGN_ENV ? 'ws-B' : 'ws-A', itemType: type, state: { conf: { 'spark.legacy': 'x' } } };
  },
}));

vi.mock('@/lib/azure/synapse-dev-client', () => ({
  submitSparkBatchJob: (...a: unknown[]) => submit(...a),
}));

vi.mock('@/lib/spark/spark-environment-session', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/spark/spark-environment-session')>();
  return {
    ...actual,
    resolveSessionEnvironment: async (item: { id: string; workspaceId: string; state: Record<string, unknown> }) => {
      resolveCalls.push(item);
      const envId = item.state?.environmentId as string | undefined;
      // Distinct conf per environment so the batch shows WHICH one applied.
      const conf = envId === FOREIGN_ENV ? { 'spark.foreign': 'B' } : { 'spark.stored': 'A' };
      return { environmentId: envId ?? null, applied: !!envId, conf, jars: [], notApplied: [] };
    },
  };
});

import { NextRequest } from 'next/server';
import { POST } from '../route';

const call = (body: unknown) =>
  POST(new NextRequest('http://localhost/api/items/spark-job-definition/sjd-1/submit', {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  }), { params: Promise.resolve({ id: 'sjd-1' }) });

beforeEach(() => {
  resolveCalls.length = 0;
  loadOwnedCalls.length = 0;
  submit.mockReset();
  submit.mockResolvedValue({ id: 42, state: 'starting' });
});

describe('/api/items/spark-job-definition/[id]/submit — body environmentId is ignored (#5614)', () => {
  it('positive control: the STORED environment reaches the resolver and its conf is in the batch', async () => {
    // Breaks if the route stopped resolving the attached environment at all
    // (no resolver call → `spark.stored` absent).
    const res = await call({});
    expect(res.status).toBe(200);
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0].state.environmentId).toBe(STORED_ENV);
    expect(submit.mock.calls[0][1].conf).toEqual({ 'spark.stored': 'A' });
  });

  it('a body environmentId from another workspace never reaches resolveSessionEnvironment', async () => {
    // Breaking input: { environmentId: FOREIGN_ENV }. Red if the resolver sees
    // FOREIGN_ENV, if the batch carries `spark.foreign`, or if the legacy
    // `environment` path loads FOREIGN_ENV.
    const res = await call({ environmentId: FOREIGN_ENV });
    expect(res.status).toBe(200);
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0].workspaceId).toBe('ws-A');
    expect(resolveCalls[0].state.environmentId).toBe(STORED_ENV);
    expect(JSON.stringify(resolveCalls)).not.toContain(FOREIGN_ENV);
    const job = submit.mock.calls[0][1];
    expect(job.conf).toEqual({ 'spark.stored': 'A' }); // positive pin, pairs with the absence below
    expect(job.conf).not.toHaveProperty('spark.foreign');
    expect(loadOwnedCalls.map(([id]) => id)).not.toContain(FOREIGN_ENV);
    expect(loadOwnedCalls).toEqual([['sjd-1', 'spark-job-definition']]);
  });
});
