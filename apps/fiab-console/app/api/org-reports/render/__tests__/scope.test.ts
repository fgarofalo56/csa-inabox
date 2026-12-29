/** Only a tenant admin may point the live report at another scope. */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

let admin = false;
vi.mock('@/lib/auth/session', () => ({ getSession: () => ({ claims: { oid: 'o' } }) }));
vi.mock('@/lib/auth/feature-gate', () => ({
  requireTenantAdmin: () => (admin ? null : NextResponse.json({ ok: false }, { status: 403 })),
}));
const getPublishedReport = vi.fn(async (_id: string) => null);
vi.mock('@/lib/coe-library/coe-library-client', () => ({
  getPublishedReport: (id: string) => getPublishedReport(id), getTemplate: vi.fn(), getTemplateFiles: vi.fn(),
}));
vi.mock('@/lib/coe-library/builder/dashboard-store', () => ({ getPublishedDashboard: vi.fn() }));
import { GET, POST } from '../route';

const get = (q: string) => GET(new NextRequest(`http://x/api/org-reports/render?id=r1${q}`), {} as never);
const post = (params: unknown) =>
  POST(new NextRequest('http://x/api/org-reports/render?id=r1', { method: 'POST', body: JSON.stringify({ params }) }), {} as never);

beforeEach(() => { admin = false; getPublishedReport.mockClear(); });

describe('report scope', () => {
  // 404 is the answer of the report lookup, so it proves the request got past the check.
  it('a user opens a report at its own scope', async () => {
    expect((await get('')).status).toBe(404);
    expect((await post({})).status).toBe(404);
  });
  it.each(['subscriptionId', 'billingScope', 'tenantId', 'managementApiBase'])('refuses %s from a user', async (k) => {
    expect((await get(`&${k}=other`)).status).toBe(403);
    expect((await post({ [k]: 'other' })).status).toBe(403);
    expect(getPublishedReport).not.toHaveBeenCalled();
  });
  it('accepts it from a tenant admin', async () => {
    admin = true;
    expect((await get('&subscriptionId=other')).status).toBe(404);
  });
});
