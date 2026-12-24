/**
 * #5691: a Databricks run refused by the estate wake guard must reach the caller as a normal,
 * readable message (409 + estatePaused), not a 502/500. Every `it` names the input that breaks it:
 * delete the `isEstatePausedError` line in the route and the status becomes 502, failing `toBe(409)`.
 */
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { EstatePausedError } from '@/lib/estate/estate-wake-guard';

const MSG = 'The estate is PAUSED (paused by op, 2026-12-14); resume it at Admin > Scale by SKU > Estate power.';
vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'oid-test');
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()),
  getSession: vi.fn(() => ({ claims: { oid: 'oid-test', upn: 'u@t.com' }, exp: Date.now() / 1000 + 3600 })),
}));
vi.mock('@/lib/azure/databricks-client', () => ({
  databricksConfigGate: () => null,
  listJobs: async () => [],
  createJob: async () => ({ job_id: 1 }),
  deleteJob: async () => undefined,
  runJob: async () => { throw new EstatePausedError(MSG, 'PAUSED', 'op', '2026-12-14T00:00:00Z'); },
}));

describe('POST /api/databricks/jobs action=run while the estate is paused', () => {
  it('returns 409 with the refusal text and estatePaused:true', async () => {
    const { POST } = await import('@/app/api/databricks/jobs/route');
    const r = await POST(new NextRequest('https://loom.test/api/databricks/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'run', jobId: 5 }),
    }));
    const body = await r.json();
    expect(r.status).toBe(409);
    expect(body).toMatchObject({ ok: false, estatePaused: true, error: MSG });
  });
});
