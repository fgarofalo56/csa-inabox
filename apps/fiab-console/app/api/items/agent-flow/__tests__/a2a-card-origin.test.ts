/** The A2A card of an agent flow has URLs an external client can reach. */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/auth/api-session', () => ({ getApiSession: async () => ({ claims: { oid: 'u1' } }) }));
vi.mock('@/app/api/items/_lib/item-crud', () => ({
  loadOwnedItem: async (id: string) => ({ id, displayName: 'Flow', state: { mcpPublished: true } }),
}));

import { GET } from '../[id]/a2a/route';

describe('agent flow A2A card', () => {
  it('uses the forwarded host, not the address of the container', async () => {
    const req = new NextRequest('http://0.0.0.0:3000/api/items/agent-flow/f1/a2a', {
      headers: { 'x-forwarded-host': 'loom.example', 'x-forwarded-proto': 'https' },
    });
    const res = await GET(req, { params: Promise.resolve({ id: 'f1' }) });
    expect(res.status).toBe(200);
    const urls = (await res.json()).supportedInterfaces.map((i: { url: string }) => i.url);
    // Red when the card is built from the request URL.
    expect(urls).toEqual(['https://loom.example/api/items/agent-flow/f1/a2a', 'https://loom.example/api/a2a']);
  });
});
