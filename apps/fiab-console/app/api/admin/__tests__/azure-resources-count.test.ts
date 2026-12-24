/**
 * /api/admin/azure-resources counting rules. Each test names the input that
 * breaks it. Measured on the live Console: both env groups were the admin group,
 * so 519 resources were counted twice and the landing zone was missing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMock = vi.fn();
vi.mock('@/lib/auth/session', () => ({
  getSession: () => sessionMock(),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
const gateMock = vi.fn();
vi.mock('@/lib/auth/feature-gate', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  requireTenantAdmin: (s: unknown) => gateMock(s),
}));
vi.mock('@/lib/azure/arm-credential', () => ({
  uamiArmCredential: () => ({ getToken: async () => ({ token: 'tk', expiresOnTimestamp: Date.now() + 3600_000 }) }),
}));
const zonesMock = vi.fn();
vi.mock('@/lib/azure/landing-zones-store', () => ({ listLandingZones: () => zonesMock() }));

const res = (sub: string, rg: string, name: string) => ({
  id: `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Storage/storageAccounts/${name}`,
  name, type: 'Microsoft.Storage/storageAccounts', location: 'centralus',
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** `graph` rows, and per "sub/rg" a list of pages (or a status code). */
function arm(graph: unknown[] | number, groups: Record<string, unknown[] | number>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: any) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    if (url.pathname.includes('Microsoft.ResourceGraph')) {
      return typeof graph === 'number' ? json({ error: 'no' }, graph) : json({ data: graph });
    }
    const m = /\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/resources/i.exec(url.pathname)!;
    const pages = groups[`${m[1]}/${m[2]}`.toLowerCase()];
    if (pages === undefined) return json({ error: 'ResourceGroupNotFound' }, 404);
    if (typeof pages === 'number') return json({ error: 'denied' }, pages);
    const n = Number(url.searchParams.get('page') || 0);
    const next = new URL(url);
    next.searchParams.set('page', String(n + 1));
    return json({ value: pages[n], ...(n + 1 < pages.length ? { nextLink: next.toString() } : {}) });
  }));
  return calls;
}

async function call() {
  const { GET } = await import('@/app/api/admin/azure-resources/route');
  const r = await GET(new Request('http://x/api/admin/azure-resources') as any, { params: Promise.resolve({}) } as any);
  return { status: r.status, body: await r.json() };
}

const env = { ...process.env };
beforeEach(() => {
  sessionMock.mockReturnValue({ claims: { oid: 'o' }, exp: Date.now() / 1000 + 3600 });
  gateMock.mockReturnValue(null);
  zonesMock.mockResolvedValue([]);
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-a';
  process.env.LOOM_ADMIN_RG = 'rg-admin';
  process.env.LOOM_DLZ_RG = 'RG-Admin';
  delete process.env.LOOM_DLZ_SUBSCRIPTION_ID;
  delete process.env.LOOM_DLZ_SUB;
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...env };
});

describe('/api/admin/azure-resources count', () => {
  it('counts one group once when both env vars name it (input: no de-duplication gives 4)', async () => {
    const calls = arm([], { 'sub-a/rg-admin': [[res('sub-a', 'rg-admin', 'a'), res('sub-a', 'rg-admin', 'b')]] });
    const { body } = await call();
    expect(body.totalResources).toBe(2);
    expect(body.groups).toEqual([{ resourceGroup: 'rg-admin', subscription: 'sub-a', resources: 2 }]);
    expect(body.complete).toBe(true);
    expect(calls.filter((u) => u.includes('/resourceGroups/'))).toHaveLength(1);
  });

  it('counts a resource once when two pages repeat its id in another case (input: no id de-duplication)', async () => {
    delete process.env.LOOM_DLZ_RG; // one group only, so no double read can make up the 2
    const a = res('sub-a', 'rg-admin', 'a');
    arm([], { 'sub-a/rg-admin': [[a], [{ ...a, id: a.id.toUpperCase() }, res('sub-a', 'rg-admin', 'b')]] });
    expect((await call()).body.totalResources).toBe(2);
  });

  it('adds the landing zone in another subscription from Resource Graph and the registry (input: env groups only)', async () => {
    zonesMock.mockResolvedValue([{ subscriptionId: 'sub-c', resourceGroups: ['rg-brownfield'] }]);
    arm([{ name: 'rg-csa-loom-dlz-default-centralus', subscriptionId: 'sub-b' }], {
      'sub-a/rg-admin': [[res('sub-a', 'rg-admin', 'a')]],
      'sub-b/rg-csa-loom-dlz-default-centralus': [[res('sub-b', 'x', 'b')]],
      'sub-c/rg-brownfield': [[res('sub-c', 'y', 'c')]],
    });
    const { body } = await call();
    expect(body.totalResources).toBe(3);
    expect(body.groups.map((g: any) => g.subscription)).toEqual(['sub-a', 'sub-b', 'sub-c']);
  });

  it('follows nextLink (input: first page only gives 1)', async () => {
    delete process.env.LOOM_DLZ_RG;
    arm([], { 'sub-a/rg-admin': [[res('sub-a', 'rg-admin', 'a')], [res('sub-a', 'rg-admin', 'b')]] });
    expect((await call()).body.totalResources).toBe(2);
  });

  it('does not send the token to an off-origin nextLink (input: follow it as given)', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: any) => {
      seen.push(String(u));
      if (String(u).includes('ResourceGraph')) return json({ data: [] });
      return json({ value: [], nextLink: 'https://evil.example/next' });
    }));
    const { body } = await call();
    expect(seen.some((u) => u.includes('evil.example'))).toBe(false);
    expect(body.complete).toBe(false);
    expect(body.groups[0].resources).toBeNull();
  });

  it('names an unreadable group and marks the total incomplete (input: swallow the 403)', async () => {
    arm([{ name: 'rg-csa-loom-dlz-x-centralus', subscriptionId: 'sub-b' }], {
      'sub-a/rg-admin': [[res('sub-a', 'rg-admin', 'a')]],
      'sub-b/rg-csa-loom-dlz-x-centralus': 403,
    });
    const { body } = await call();
    expect(body.complete).toBe(false);
    expect(body.errors.join()).toContain('rg-csa-loom-dlz-x-centralus');
    expect(body.groups[1].resources).toBeNull();
  });

  it('is incomplete when landing zones cannot be listed (input: treat a failed discovery as none)', async () => {
    zonesMock.mockRejectedValue(new Error('cosmos down'));
    arm(403, { 'sub-a/rg-admin': [[]] });
    const { body } = await call();
    expect(body.complete).toBe(false);
    expect(body.errors).toHaveLength(2);
  });

  it('keeps the tenant-admin refusal (input: withSession in place of withTenantAdmin)', async () => {
    gateMock.mockReturnValue(new Response('{}', { status: 403 }));
    const calls = arm([], {});
    expect((await call()).status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});
