/**
 * The OneLake branches of the asset and lineage routes: an id Fabric cannot
 * have is a 400, and a failure of Fabric itself is still reported in the body.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const sent = vi.fn(async (..._a: any[]) => new Response('{"message":"busy"}', { status: 409 }));
vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 'T', expiresOnTimestamp: Date.now() + 3_600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('@/lib/auth/session', async () => ({
  ...(await vi.importActual<any>('@/lib/auth/session')),
  getSession: () => ({ claims: { oid: 'u', tid: 't', groups: [] }, exp: 9_999_999_999 }),
}));

import { GET as ASSET } from '../asset/[id]/route';
import { GET as LINEAGE } from '../lineage/item/route';

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const url = (ws: string, id: string) => new NextRequest(
  `http://localhost/x?source=onelake&workspaceId=${encodeURIComponent(ws)}&id=${encodeURIComponent(id)}`);
const ROUTES: Array<[string, (ws: string, id: string) => Promise<Response>]> = [
  ['asset', async (ws, id) => ASSET(url(ws, id), { params: Promise.resolve({ id: encodeURIComponent(id) }) })],
  ['lineage', async (ws, id) => LINEAGE(url(ws, id), { params: Promise.resolve({}) })],
];
beforeEach(() => { vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'u'); sent.mockClear(); vi.stubGlobal('fetch', sent); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe.each(ROUTES)('%s', (_n, get) => {
  // Breaks if a refused id is answered as an item without details or lineage.
  it.each([['..', ID], [WS, '..'], ['ws1', ID], [WS, 'item1']])('answers 400 for %s / %s', async (ws, id) => {
    const res = await get(ws, id);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.stringContaining('GUID') });
    expect(sent).not.toHaveBeenCalled();
  });

  // Breaks if every Fabric failure becomes an error of the page.
  it('still answers when Fabric refuses a valid id', async () => {
    const res = await get(WS, ID);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(sent).toHaveBeenCalled();
  });
});
