/** Query keys are listed, created and deleted by tenant admins only. */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const KEY = 'qk-VALUE+not/real=';
const h = vi.hoisted(() => ({ uid: 'domain-1', list: null as any, create: null as any, del: null as any }));

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: h.uid, upn: 'u@loom.test', tid: 't1' }, exp: Date.now() / 1000 + 3600 }),
}));
// A domain admin passes the pane gate; only the key rules are under test.
vi.mock('@/lib/auth/dlz-gate', () => ({ denyIfNoDlzAccess: vi.fn(async () => null) }));
vi.mock('@/lib/azure/aisearch-client', () => ({
  readSearchConfig: () => ({ subscriptionId: 's', resourceGroup: 'r', serviceName: 'n' }),
  SearchNotConfiguredError: class extends Error {},
}));
vi.mock('@/lib/azure/aisearch-admin', () => ({
  SearchAdminError: class extends Error { status = 502; },
  getServiceProperties: vi.fn(async () => ({})),
  getServiceStatistics: vi.fn(async () => ({})),
  listAdminKeys: vi.fn(async () => ({})),
  listQueryKeys: (...a: unknown[]) => h.list(...a),
  createQueryKey: (...a: unknown[]) => h.create(...a),
  deleteQueryKey: (...a: unknown[]) => h.del(...a),
  regenerateAdminKey: vi.fn(),
  setPublicNetworkAccess: vi.fn(),
  setSemanticTier: vi.fn(),
  scaleService: vi.fn(),
}));

import { GET, POST } from '../service/route';

const ctx = { params: Promise.resolve({}) } as any;
const get = () => GET(new NextRequest('http://x/'), ctx);
const post = (body: unknown) => POST(new NextRequest('http://x/', { method: 'POST', body: JSON.stringify(body) }), ctx);

beforeEach(() => {
  process.env.LOOM_TENANT_ADMIN_OID = 'admin-1';
  delete process.env.LOOM_TENANT_ADMIN_GROUP_ID;
  h.uid = 'domain-1';
  h.list = vi.fn(async () => [{ name: 'app', key: KEY }]);
  h.create = vi.fn(async () => ({ name: 'app', key: KEY }));
  h.del = vi.fn(async () => undefined);
});

describe('query keys', () => {
  // Breaks if GET lists them for any caller: the value appears in the body.
  it('are neither read nor returned to a non tenant admin', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text).queryKeys.restricted).toContain('tenant admins');
    expect(h.list).not.toHaveBeenCalled();
  });

  it.each([
    ['createQueryKey', { name: 'app' }],
    ['deleteQueryKey', { key: KEY }],
  ])('%s is refused to a non tenant admin', async (action, extra) => {
    const res = await post({ action, ...extra });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(KEY);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.del).not.toHaveBeenCalled();
  });

  it('are listed, created and deleted for a tenant admin', async () => {
    h.uid = 'admin-1';
    expect((await (await get()).json()).queryKeys).toEqual([{ name: 'app', key: KEY }]);
    expect((await post({ action: 'createQueryKey', name: 'app' })).status).toBe(200);
    expect((await post({ action: 'deleteQueryKey', key: KEY })).status).toBe(200);
    expect(h.del).toHaveBeenCalledWith(KEY, expect.anything());
  });
});
