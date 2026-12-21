/**
 * ib-12 / #5079: auth + ARM-counting receipt for the setup / admin / azure
 * routes moved onto the route toolkit.
 *
 * Pins, per route, the status a caller gets BEFORE and AFTER the migration
 * (the hand-rolled prologue answered the same codes):
 *   - no session            -> 401 { ok:false, error:'unauthenticated' }, handler body never runs
 *   - session, not an admin -> 403 { error:'forbidden', code:'admin_only' } on the two admin routes
 *   - tenant admin          -> neither 401 nor 403
 *
 * What would break each assertion:
 *   - dropping withSession/withTenantAdmin from a route makes its unauthenticated
 *     call reach the handler: `fetch` is called (asserted zero) and the status is not 401.
 *   - swapping withTenantAdmin for withSession on an admin route turns the 403 into a 2xx/5xx.
 *   - reverting regions/config to a bare `fetch` leaves `countedSpy` uncalled.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { armBase } from '@/lib/azure/cloud-endpoints';

const ADMIN_OID = 'adm-oid';
const SUB = '11111111-2222-3333-4444-555555555555';

const getSessionMock = vi.fn(() => null as any);
vi.mock('@/lib/auth/session', () => ({
  getSession: () => getSessionMock(),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
vi.mock('@/lib/azure/arm-credential', () => ({
  uamiArmCredential: () => ({ getToken: async () => ({ token: 'uami-tok', expiresOnTimestamp: Date.now() + 3600_000 }) }),
}));
vi.mock('@/lib/azure/user-token-store', () => ({ getUserArmToken: async () => null }));

// Spy THROUGH the real counter so the booking is observed without changing behaviour.
const countedSpy = vi.fn();
vi.mock('@/lib/azure/arm-counted-fetch', async (orig) => {
  const real = await orig<typeof import('@/lib/azure/arm-counted-fetch')>();
  return {
    ...real,
    counted: (url: any, init: any, call: any) => {
      countedSpy(String(url));
      return real.counted(url, init, call);
    },
  };
});

type Row = { name: string; method: 'GET' | 'POST'; adminOnly: boolean; load: () => Promise<any>; url: string };
const ROUTES: Row[] = [
  { name: 'admin/azure-resources', method: 'GET', adminOnly: true, url: 'https://x/api/admin/azure-resources', load: () => import('../../admin/azure-resources/route') },
  { name: 'admin/security/purview/discover', method: 'GET', adminOnly: true, url: 'https://x/api/admin/security/purview/discover', load: () => import('../../admin/security/purview/discover/route') },
  { name: 'azure/function-apps', method: 'GET', adminOnly: false, url: 'https://x/api/azure/function-apps', load: () => import('../../azure/function-apps/route') },
  { name: 'azure/iothub/policies', method: 'GET', adminOnly: false, url: 'https://x/api/azure/iothub/policies', load: () => import('../../azure/iothub/policies/route') },
  { name: 'setup/config', method: 'GET', adminOnly: false, url: 'https://x/api/setup/config', load: () => import('../config/route') },
  { name: 'setup/existing-aoai', method: 'GET', adminOnly: false, url: 'https://x/api/setup/existing-aoai', load: () => import('../existing-aoai/route') },
  { name: 'setup/existing-storage', method: 'GET', adminOnly: false, url: 'https://x/api/setup/existing-storage', load: () => import('../existing-storage/route') },
  { name: 'setup/landing-zones', method: 'GET', adminOnly: false, url: 'https://x/api/setup/landing-zones', load: () => import('../landing-zones/route') },
  { name: 'setup/quota-preflight', method: 'POST', adminOnly: false, url: 'https://x/api/setup/quota-preflight', load: () => import('../quota-preflight/route') },
  { name: 'setup/regions', method: 'GET', adminOnly: false, url: 'https://x/api/setup/regions', load: () => import('../regions/route') },
  { name: 'setup/scan-purview', method: 'GET', adminOnly: false, url: 'https://x/api/setup/scan-purview', load: () => import('../scan-purview/route') },
  { name: 'setup/scan', method: 'GET', adminOnly: false, url: 'https://x/api/setup/scan', load: () => import('../scan/route') },
];

function call(mod: any, row: Row) {
  const init = row.method === 'POST' ? { method: 'POST', body: '{}' } : { method: 'GET' };
  return mod[row.method](new NextRequest(row.url, init), { params: {} });
}

describe('toolkit-migrated setup/admin/azure routes keep their authorization', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    getSessionMock.mockReset();
    countedSpy.mockReset();
    process.env.LOOM_TENANT_ADMIN_OID = ADMIN_OID;
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ value: [], data: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.LOOM_TENANT_ADMIN_OID;
  });

  for (const row of ROUTES) {
    it(`${row.name}: no session -> 401 unauthenticated and no backend call`, async () => {
      getSessionMock.mockReturnValue(null);
      const res = await call(await row.load(), row);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: 'unauthenticated' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${row.name}: tenant admin is never refused`, async () => {
      getSessionMock.mockReturnValue({ claims: { oid: ADMIN_OID, tid: 't1', upn: 'a@x.com' } });
      const res = await call(await row.load(), row);
      expect([401, 403]).not.toContain(res.status);
    });

    if (row.adminOnly) {
      it(`${row.name}: signed-in non-admin -> 403 admin_only and no backend call`, async () => {
        getSessionMock.mockReturnValue({ claims: { oid: 'someone-else', tid: 't1', upn: 'u@x.com' } });
        const res = await call(await row.load(), row);
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.code).toBe('admin_only');
        expect(body.error).toBe('forbidden');
        expect(fetchMock).not.toHaveBeenCalled();
      });
    } else {
      it(`${row.name}: any signed-in user is admitted (no admin gate was added)`, async () => {
        getSessionMock.mockReturnValue({ claims: { oid: 'someone-else', tid: 't1', upn: 'u@x.com' } });
        const res = await call(await row.load(), row);
        expect([401, 403]).not.toContain(res.status);
      });
    }
  }

  it('setup/regions: the live ARM read is booked on the counter against the ARM origin', async () => {
    getSessionMock.mockReturnValue({ claims: { oid: 'u', tid: 't1' } });
    const { GET } = await import('../regions/route');
    await GET(new NextRequest(`https://x/api/setup/regions?subscription=${SUB}`), { params: {} } as any);
    const urls = countedSpy.mock.calls.map((c) => new URL(c[0]));
    const hit = urls.find((u) => u.pathname === `/subscriptions/${SUB}/locations`);
    expect(hit, 'regions ARM GET must go through the counted path').toBeDefined();
    expect(hit!.origin).toBe(new URL(armBase()).origin);
  });

  it('setup/config: the subscription-name read is booked on the counter', async () => {
    getSessionMock.mockReturnValue({ claims: { oid: 'u', tid: 't1' } });
    process.env.LOOM_SUBSCRIPTION_ID = SUB;
    try {
      const { GET } = await import('../config/route');
      await GET(new NextRequest('https://x/api/setup/config'), { params: {} } as any);
    } finally {
      delete process.env.LOOM_SUBSCRIPTION_ID;
    }
    const paths = countedSpy.mock.calls.map((c) => new URL(c[0]).pathname);
    expect(paths).toContain(`/subscriptions/${SUB}`);
  });

  // The loops above only prove "not 401/403". These two pin a real 200 so a handler that
  // throws (-> withSession's 500) or a gate that answers 503 cannot pass as "admitted".
  it('session route (setup/config): a signed-in user gets 200 with the config body, not a 500', async () => {
    getSessionMock.mockReturnValue({ claims: { oid: 'someone-else', tid: 't1' } });
    process.env.LOOM_SUBSCRIPTION_ID = SUB;
    try {
      const { GET } = await import('../config/route');
      const res = await GET(new NextRequest('https://x/api/setup/config'), { params: {} } as any);
      expect(res.status, 'a throwing handler would be 500').toBe(200);
      const j = await res.json();
      expect(j.ok).toBe(true);
      expect(j.adminSubscriptionId).toBe(SUB);
    } finally {
      delete process.env.LOOM_SUBSCRIPTION_ID;
    }
  });

  it('admin route (admin/azure-resources): a tenant admin gets 200 with the inventory envelope, not a 500/503', async () => {
    getSessionMock.mockReturnValue({ claims: { oid: ADMIN_OID, tid: 't1' } });
    process.env.LOOM_SUBSCRIPTION_ID = SUB;
    try {
      const { GET } = await import('../../admin/azure-resources/route');
      const res = await GET(new NextRequest('https://x/api/admin/azure-resources'), { params: {} } as any);
      expect(res.status, 'a throwing handler is 500; an unset subscription is 503').toBe(200);
      const j = await res.json();
      expect(j.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalled();
    } finally {
      delete process.env.LOOM_SUBSCRIPTION_ID;
    }
  });
});
