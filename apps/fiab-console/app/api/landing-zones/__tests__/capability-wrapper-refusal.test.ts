/**
 * ib-12 / #4862: the attach, attach/preflight and discover routes are on
 * `withCapability('admin.attach-service', 'Admin')`. Pins the refusal envelopes
 * that the hand-rolled `getSession -> enforceCapability` prologue produced:
 *   - no session  -> 401 { ok:false, error:'unauthenticated' }, gate NOT consulted, nothing fetched
 *   - gate denies -> the gate's own 403 body is returned byte-for-byte, nothing fetched
 *   - gate allows -> the handler runs (an ARG call is made)
 *
 * What breaks each assertion: a route that drops the wrapper reaches the
 * handler with a null session (TypeError -> 500, not 401) or ignores the gate
 * verdict (fetch called, status not 403).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const getSessionMock = vi.fn(() => null as any);
const enforceMock = vi.fn(async (..._a: any[]) => null as any);
vi.mock('@/lib/auth/session', () => ({
  getSession: () => getSessionMock(),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
vi.mock('@/lib/auth/feature-gate', () => ({ enforceCapability: (...a: any[]) => enforceMock(...a) }));
vi.mock('@/lib/auth/pdp/enforce', () => ({ pdpCheck: async () => null }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: () => {} }));
vi.mock('@/lib/azure/arm-credential', () => ({ uamiArmCredential: () => ({ getToken: async () => ({ token: 'uami-tok' }) }) }));
vi.mock('@/lib/azure/user-token-store', () => ({ getUserArmToken: async () => null }));

const DENIED_BODY = { ok: false, error: 'forbidden', capability: 'admin.attach-service', requiredRole: 'Admin', reason: 'test-denied' };
const ADX_ID = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Kusto/clusters/c1';

type Row = { name: string; call: () => Promise<Response> };
const body = JSON.stringify({ services: [{ armResourceId: ADX_ID, kind: 'adx' }] });
const ROUTES: Row[] = [
  {
    name: 'attach',
    call: async () => (await import('../[id]/attach/route')).POST(
      new NextRequest('https://x/api/landing-zones/hub/attach', { method: 'POST', body }), { params: Promise.resolve({ id: 'hub' }) }),
  },
  {
    name: 'attach/preflight',
    call: async () => (await import('../[id]/attach/preflight/route')).POST(
      new NextRequest('https://x/api/landing-zones/hub/attach/preflight', { method: 'POST', body }), { params: Promise.resolve({ id: 'hub' }) }),
  },
  {
    name: 'discover',
    call: async () => (await import('../discover/route')).GET(
      new NextRequest('https://x/api/landing-zones/discover'), { params: {} } as any),
  },
];

describe('landing-zone admin.attach-service routes (withCapability)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    getSessionMock.mockReset();
    enforceMock.mockReset();
    enforceMock.mockResolvedValue(null);
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  for (const row of ROUTES) {
    it(`${row.name}: no session -> 401 envelope, gate not consulted`, async () => {
      getSessionMock.mockReturnValue(null);
      const res = await row.call();
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: 'unauthenticated' });
      expect(enforceMock).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${row.name}: gate denial -> the gate's 403 body, unchanged, no backend call`, async () => {
      getSessionMock.mockReturnValue({ claims: { oid: 'u', tid: 't1', upn: 'u@x.com' } });
      enforceMock.mockResolvedValueOnce(NextResponse.json(DENIED_BODY, { status: 403 }));
      const res = await row.call();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(DENIED_BODY);
      expect(enforceMock).toHaveBeenCalledWith(expect.anything(), 'admin.attach-service', 'Admin');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${row.name}: gate allows -> handler runs and reaches Resource Graph`, async () => {
      getSessionMock.mockReturnValue({ claims: { oid: 'u', tid: 't1', upn: 'u@x.com' } });
      const res = await row.call();
      expect([401, 403]).not.toContain(res.status);
      expect(fetchMock).toHaveBeenCalled();
    });
  }
});
