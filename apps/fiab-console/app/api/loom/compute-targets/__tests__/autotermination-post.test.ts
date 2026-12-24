/**
 * #5613 — POST /api/loom/compute-targets never lets autotermination_minutes of
 * 0 (or absent / absurd) reach Databricks. Breaks if the clamp is removed: the
 * `0` case would be sent as 0.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  createCluster: vi.fn(async (_spec: any) => ({ cluster_id: 'c-1' })),
}));

vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()),
  getSession: () => ({ claims: { oid: 'o' }, exp: Date.now() / 1000 + 3600 } as any),
}));
vi.mock('@/lib/azure/synapse-dev-client', () => ({ listSparkPools: async () => [] }));
vi.mock('@/lib/azure/databricks-client', () => ({
  listClusters: async () => [],
  createCluster: (...a: any[]) => (h.createCluster as any)(...a),
}));

import { POST } from '../route';

const base = { cluster_name: 'x', node_type_id: 'Standard_DS3_v2', spark_version: '15.4.x-scala2.12' };
const post = (b: any) =>
  POST(new NextRequest('http://t/api/loom/compute-targets', { method: 'POST', body: JSON.stringify(b) }), { params: Promise.resolve({}) });

beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'o'); });

describe('POST /api/loom/compute-targets autotermination', () => {
  it.each([
    ['0', { autotermination_minutes: 0 }, 30],
    ['absent', {}, 30],
    ['5', { autotermination_minutes: 5 }, 10],
    ['100000', { autotermination_minutes: 100000 }, 120],
    ['60 kept', { autotermination_minutes: 60 }, 60],
  ])('%s -> %i', async (_l, extra, expected) => {
    const res = await post({ ...base, ...extra });
    expect(res.status).toBe(200);
    expect(h.createCluster.mock.calls[0][0].autotermination_minutes).toBe(expected);
    expect(h.createCluster.mock.calls[0][0].cluster_name).toBe('x');
  });
});
