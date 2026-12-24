/**
 * BFF route test for GET /api/foundry/projects (#4444 — Foundry project picker).
 *
 * Value that breaks each assertion:
 *  - 401: a route that skips the session check returns 200.
 *  - paging: a route that reads only page 1 returns ['alpha'] not ['alpha','beta'].
 *  - endpoint: ARM's own `endpoints['AI Foundry API']` must win over the derived
 *    host; a route that always derives returns the derived host for `alpha`.
 *  - GUID: ARM `internalId` is 32 hex; the dashed 8-4-4-4-12 form is what the
 *    admin card persists, so an un-dashed pass-through fails the toBe().
 *  - Gov: with LOOM_CLOUD=gcc-high the derived host is services.ai.azure.us and
 *    the ARM call goes to management.usgovcloudapi.net; a hard-coded .com fails.
 *  - 403/404: a route that folds a 403 into an empty list, or a 404 into a 5xx,
 *    fails the status / ok assertions.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// Which accounts may be selected: lib/api/__tests__/arm-access-rules.test.ts.
vi.mock('@/lib/api/foundry-account-access', () => ({ foundryAccountRefusal: async () => null }));

const getSessionMock = vi.fn(() => ({ claims: { oid: 'oid-test', upn: 'u@t.com' }, exp: Date.now() / 1000 + 3600 }) as any);
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSessionMock() }));

vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 'tk', expiresOnTimestamp: Date.now() + 3600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});

const ACCT = '/subscriptions/sub-1/resourceGroups/rg-a/providers/Microsoft.CognitiveServices/accounts/ais1';
const SESSION = { claims: { oid: 'oid-test', upn: 'u@t.com' }, exp: Date.now() / 1000 + 3600 } as any;

beforeEach(() => {
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-1';
  process.env.LOOM_FOUNDRY_RG = 'rg-a';
  delete process.env.LOOM_AOAI_ACCOUNT;
  delete process.env.LOOM_CLOUD;
  delete process.env.AZURE_CLOUD;
  delete process.env.LOOM_ARM_ENDPOINT;
  getSessionMock.mockReturnValue(SESSION);
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); delete process.env.LOOM_CLOUD; });

type Reply = { status?: number; body?: unknown };
function stubFetch(impl: (url: string) => Reply) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(String(url));
    const r = impl(String(url));
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }));
  return urls;
}

const accountBody = { id: ACCT, name: 'ais1', kind: 'AIServices', location: 'eastus2', properties: { customSubDomainName: 'ais1' } };

async function call(qs = '?account=ais1&rg=rg-a&sub=00000000-0000-0000-0000-000000000001') {
  const { GET } = await import('@/app/api/foundry/projects/route');
  const { NextRequest } = await import('next/server');
  const r = await GET(new NextRequest(`http://localhost/api/foundry/projects${qs}`));
  return { status: r.status, j: await r.json() };
}

describe('GET /api/foundry/projects', () => {
  it('401 when unauthenticated', async () => {
    getSessionMock.mockReturnValue(null as any);
    const { status } = await call();
    expect(status).toBe(401);
  });

  it('lists ALL pages, prefers the ARM endpoint, derives the rest, dashes the GUID', async () => {
    const urls = stubFetch((url) => {
      if (url.includes('/projects?api-version=2025-04-01-preview') && !url.includes('skiptoken')) {
        return { body: {
          value: [{ id: `${ACCT}/projects/beta`, name: 'ais1/beta', properties: { displayName: 'Beta', provisioningState: 'Succeeded' } }],
          nextLink: `https://management.azure.com${ACCT}/projects?api-version=2025-04-01-preview&$skiptoken=p2`,
        } };
      }
      if (url.includes('skiptoken=p2')) {
        return { body: { value: [{
          id: `${ACCT}/projects/alpha`, name: 'alpha',
          properties: {
            internalId: '0123456789abcdef0123456789ABCDEF',
            endpoints: { 'AI Foundry API': 'https://ais1.services.ai.azure.com/api/projects/alpha' },
          },
        }] } };
      }
      return { body: accountBody };
    });
    const { status, j } = await call();
    expect(status).toBe(200);
    expect(j.ok).toBe(true);
    expect(j.data.projects.map((p: any) => p.name)).toEqual(['alpha', 'beta']);
    const alpha = j.data.projects[0];
    expect(alpha.endpoint).toBe('https://ais1.services.ai.azure.com/api/projects/alpha');
    expect(alpha.endpointSource).toBe('arm');
    expect(alpha.projectId).toBe('01234567-89ab-cdef-0123-456789abcdef');
    const beta = j.data.projects[1];
    expect(beta).toMatchObject({ name: 'beta', displayName: 'Beta', endpointSource: 'derived', endpoint: 'https://ais1.services.ai.azure.com/api/projects/beta' });
    expect(beta.projectId).toBeUndefined();
    expect(urls.some((u) => u.startsWith(`https://management.azure.com${ACCT}/projects?api-version=2025-04-01-preview`))).toBe(true);
  });

  it('Gov boundary: derived endpoint uses services.ai.azure.us and ARM goes to the Gov host', async () => {
    process.env.LOOM_CLOUD = 'gcc-high';
    const urls = stubFetch((url) => (url.includes('/projects?')
      ? { body: { value: [{ id: `${ACCT}/projects/p1`, name: 'p1', properties: {} }] } }
      : { body: accountBody }));
    const { j } = await call();
    expect(j.data.projects[0].endpoint).toBe('https://ais1.services.ai.azure.us/api/projects/p1');
    expect(urls.every((u) => u.startsWith('https://management.usgovcloudapi.net/'))).toBe(true);
  });

  it('403 from ARM surfaces as 403 with the role remediation, never an empty list', async () => {
    stubFetch((url) => (url.includes('/projects?') ? { status: 403, body: { error: { code: 'AuthorizationFailed' } } } : { body: accountBody }));
    const { status, j } = await call();
    expect(status).toBe(403);
    expect(j.ok).toBe(false);
    expect(j.hint).toMatch(/Reader or Cognitive Services User/);
  });

  it('404 on the collection is an honest empty list, not an error', async () => {
    stubFetch((url) => (url.includes('/projects?') ? { status: 404, body: {} } : { body: accountBody }));
    const { status, j } = await call();
    expect(status).toBe(200);
    expect(j.ok).toBe(true);
    expect(j.data.projects).toEqual([]);
  });

  it('503 notDeployed when the selected account does not exist', async () => {
    stubFetch(() => ({ status: 404, body: {} }));
    const { status, j } = await call();
    expect(status).toBe(503);
    expect(j.notDeployed).toBe(true);
  });

  // Value that breaks it: a route that follows `nextLink` verbatim would fetch
  // evil.example with the ARM bearer token and return 200 with its rows; the
  // origin pin makes the walk throw, so the status is >= 500 and no fetch host
  // other than the ARM host appears.
  it('fails closed on a foreign-origin nextLink and never fetches the foreign host', async () => {
    const urls = stubFetch((url) => (url.includes('/projects?')
      ? { body: { value: [{ id: `${ACCT}/projects/p1`, name: 'p1', properties: {} }], nextLink: 'https://evil.example/steal?api-version=2025-04-01-preview' } }
      : { body: accountBody }));
    const { status, j } = await call();
    expect(status).toBeGreaterThanOrEqual(500);
    expect(j.ok).toBe(false);
    const hosts = new Set(urls.map((u) => new URL(u).host));
    expect(hosts.has('evil.example')).toBe(false);
    expect(Array.from(hosts)).toEqual(['management.azure.com']); // positive: the ARM calls did happen
  });

  // Value that breaks it: interpolating `sub` into the ARM path unvalidated
  // sends a request to a re-targeted path (200/5xx and a fetch), not a 400.
  it.each([
    ['sub=abc/../x', '?account=ais1&rg=rg-a&sub=abc/../x'],
    ['rg with a slash', '?account=ais1&rg=rg-a/../x&sub=00000000-0000-0000-0000-000000000001'],
    ['account with a query', '?account=ais1%3Fx%3D1&rg=rg-a'],
  ])('400 and no fetch for a bad selector (%s)', async (_n, qs) => {
    const urls = stubFetch(() => ({ body: accountBody }));
    const { status, j } = await call(qs);
    expect(status).toBe(400);
    expect(j.ok).toBe(false);
    expect(urls).toEqual([]);
  });
});
