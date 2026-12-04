/**
 * #5613 — auto-termination is enforced SERVER-SIDE on every Loom cluster
 * create/edit path. Each assertion names the value that breaks it: a spec with
 * `autotermination_minutes: 0` (immortal cluster) or absent must reach
 * Databricks as 30; 5 -> 10; 100000 -> 120.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  createCluster: vi.fn(async (_spec: any) => ({ cluster_id: 'c-1' })),
  editCluster: vi.fn(async (_id: string, _spec: any) => {}),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'o' }, exp: Date.now() / 1000 + 3600 } as any),
}));
vi.mock('@/lib/spark/config-presets', () => ({ databricksClusterLogConf: () => undefined }));
vi.mock('@/lib/azure/databricks-client', () => ({
  listClusters: async () => [],
  createCluster: (...a: any[]) => (h.createCluster as any)(...a),
  editCluster: (...a: any[]) => (h.editCluster as any)(...a),
  getCluster: async () => ({}),
  terminateCluster: async () => {},
  permanentDeleteCluster: async () => {},
}));

import { POST } from '../route';
import { PATCH } from '../[id]/route';
import { clampAutotermination } from '@/lib/databricks/autotermination';

const base = { cluster_name: 'x', node_type_id: 'Standard_DS3_v2', spark_version: '15.4.x-scala2.12' };
const CTX = { params: Promise.resolve({}) };
const post = (spec: any) =>
  POST(new NextRequest('http://t/api/items/databricks-cluster', { method: 'POST', body: JSON.stringify({ spec }) }), CTX);

beforeEach(() => vi.clearAllMocks());

describe('clampAutotermination', () => {
  it.each([
    [0, 30], [undefined, 30], [null, 30], [-5, 30], [NaN, 30], ['0', 30], ['abc', 30],
    [1, 10], [9, 10], [10, 10], [45, 45], [120, 120], [121, 120], [100000, 120],
    ['60', 60], [14.6, 15],
  ])('%j -> %i', (input, expected) => {
    expect(clampAutotermination(input as unknown)).toBe(expected);
  });
});

describe('POST /api/items/databricks-cluster', () => {
  it.each([
    ['0 (immortal)', 0, 30],
    ['absent', undefined, 30],
    ['below floor', 5, 10],
    ['above ceiling', 100000, 120],
    ['in range kept', 45, 45],
  ])('autotermination %s -> %i sent to Databricks', async (_label, sent, expected) => {
    const res = await post({ ...base, ...(sent === undefined ? {} : { autotermination_minutes: sent }) });
    expect(res.status).toBe(200);
    expect(h.createCluster).toHaveBeenCalledTimes(1);
    expect(h.createCluster.mock.calls[0][0].autotermination_minutes).toBe(expected);
    // positive pin: the rest of the spec still reaches Databricks.
    expect(h.createCluster.mock.calls[0][0].cluster_name).toBe('x');
  });
});

describe('PATCH /api/items/databricks-cluster/[id]', () => {
  it('an edit to autotermination 0 is clamped to 30', async () => {
    const res = await PATCH(
      new NextRequest('http://t/api/items/databricks-cluster/c-1?clusterId=c-1', {
        method: 'PATCH',
        body: JSON.stringify({ spec: { ...base, autotermination_minutes: 0 } }),
      }),
      CTX,
    );
    expect(res.status).toBe(200);
    expect(h.editCluster.mock.calls[0][1].autotermination_minutes).toBe(30);
  });
});
