/** The person who opens an app runs its queries. Their session stays on this console. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/auth/session', () => ({ getSession: () => ({ claims: { oid: 'o' } }) }));
let state: Record<string, unknown> = {};
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<Record<string, unknown>>()), loadOwnedItem: async () => ({ id: 'a', itemType: 'slate-app', state }),
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
vi.mock('@/lib/azure/egress-ssrf', async (orig) => ({ ...(await orig<Record<string, unknown>>()), assertEgressAllowed: async () => undefined }));
import { POST } from '../[id]/query/run/route';

const fetchMock = vi.fn(async (..._a: unknown[]) => new Response('[]', { status: 200 }));
beforeEach(() => { fetchMock.mockClear(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

async function run(query: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  state = { queries: [{ id: 'q', name: 'q', type: 'rest-dab', ...query }], ...extra };
  const res = await POST(new NextRequest('https://loom.example/api/items/slate-app/a/query/run', {
    method: 'POST', body: JSON.stringify({ queryId: 'q', query: { id: 'q', name: 'q', type: 'rest-dab', ...query } }),
    headers: { host: 'loom.example', cookie: 'loom_session=SECRET', authorization: 'Bearer SECRET' },
  }), { params: Promise.resolve({ id: 'a' }) } as never);
  return { res, init: fetchMock.mock.calls[0]?.[1] as RequestInit | undefined, url: fetchMock.mock.calls[0]?.[0] };
}

describe('slate REST query', () => {
  it('sends the session on a read of this console', async () => {
    const { init, url } = await run({ path: '/orders' });
    expect(String(url)).toContain('/orders');
    expect(JSON.stringify(init?.headers)).toContain('SECRET');
  });
  it('never sends it to a host the item names', async () => {
    const { init, url } = await run({ path: 'https://evil.example/x' }, { serviceUrl: 'https://evil.example' });
    expect(String(url)).toContain('evil.example');
    expect(JSON.stringify(init)).not.toContain('SECRET');
    expect(init?.redirect).toBe('manual');
  });
  it('never sends it on a POST', async () => {
    const { init } = await run({ path: '/orders', method: 'POST' });
    expect(init?.method).toBe('POST');
    expect(JSON.stringify(init)).not.toContain('SECRET');
  });
});
