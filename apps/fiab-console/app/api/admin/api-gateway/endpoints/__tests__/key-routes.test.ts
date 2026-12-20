/**
 * W2-4 routes: session + capability on every new handler, and the register / replace / remove round trip.
 *
 * Breaking values:
 *  - 401 / 403: a handler without the wrappers answers 2xx/4xx-other with no session or a non-admin oid.
 *  - key in a response: any response body (success OR error) containing FAKE_KEY.
 *  - remove: DELETE of a key endpoint that does not delete the stored secret leaves zero vault DELETE calls.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyVaultPort } from '@/lib/api-gateway/keyvault/key-vault-writer';
import type { KeyEndpointDeps } from '@/lib/api-gateway/registry/key-endpoints';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import { makeDeps, routedArm, GW_PRINCIPAL } from '@/lib/api-gateway/registry/__tests__/endpoint-fixtures';

vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/session')>()), getSession: vi.fn() }));
const depsRef: { current: KeyEndpointDeps } = { current: undefined as unknown as KeyEndpointDeps };
const calls: Array<{ method: string; url: string; body?: string }> = [];
const vaultPort = (status: number): KeyVaultPort => ({
  vaultBase: () => 'https://kv-test.vault.azure.net',
  async request(method, url, body) { calls.push({ method, url, body }); return status; },
});
let vaultStatus = 200;
vi.mock('../_key-deps', () => ({ keyEndpointDeps: () => depsRef.current }));
vi.mock('../_deps', () => ({ endpointDeps: () => depsRef.current }));
vi.mock('@/lib/api-gateway/keyvault/key-vault-writer', async (orig) => ({
  ...(await orig<typeof import('@/lib/api-gateway/keyvault/key-vault-writer')>()),
  hostKeyVaultPort: () => vaultPort(vaultStatus),
}));

import { getSession } from '@/lib/auth/session';
import { DELETE } from '../[id]/route';
import { GET as GET_KEY, POST as POST_REPLACE } from '../[id]/key/route';
import { POST as POST_REGISTER } from '../key/route';

const FAKE_KEY = 'fake-key-for-tests-0000';
const NEW_KEY = 'fake-key-for-tests-1111';
const ADMIN = 'admin-oid-0001';
const session = (oid: string) => ({ claims: { oid, tid: 'tenant-1', name: 'N', upn: 'n@x', groups: [] } }) as never;
const req = (body?: unknown, qs = '') => ({ nextUrl: new URL(`http://x/${qs}`), url: `http://x/${qs}`, json: async () => body }) as never;
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;
const regBody = { baseUrl: 'https://aoai-key.openai.azure.com', deployments: ['gpt-4o'], apiKey: FAKE_KEY };

const gateway: GatewayDoc = {
  id: 'gw-1', tenantId: 'tenant-1', docType: 'gateway', kind: 'gateway', displayName: 'GW', resourceId: '/x', cloud: 'AzureCloud',
  managementMode: 'observe', environmentKey: null, access: { canRead: true, canWrite: false, checkedAt: 't', source: 'permissions' },
  capabilities: { tier: 'v2', identity: { principalId: GW_PRINCIPAL }, mcpServers: 'unknown', llmPolicies: 'unknown' },
  inventory: { apis: 0, products: 0, subscriptions: 0, backends: 0, namedValues: 0, mcpServers: 0, partialTypes: [] },
  ownedBy: 'registered', createdAt: 't', createdBy: 'o',
};

let deps: ReturnType<typeof makeDeps>;
beforeEach(() => {
  vi.resetAllMocks();
  calls.length = 0;
  vaultStatus = 200;
  process.env.LOOM_TENANT_ADMIN_OID = ADMIN;
  (getSession as ReturnType<typeof vi.fn>).mockReturnValue(session(ADMIN));
  deps = makeDeps(routedArm([]), [gateway]);
  depsRef.current = { ...deps, vault: vaultPort(vaultStatus), probe: async () => 200 } as KeyEndpointDeps;
  depsRef.current.vault = { vaultBase: () => 'https://kv-test.vault.azure.net', async request(method, url, body) { calls.push({ method, url, body }); return vaultStatus; } };
});

describe('every new handler validates the session and the capability', () => {
  const handlers: Array<[string, () => Response | Promise<Response>]> = [
    ['POST register key', () => POST_REGISTER(req(regBody), undefined as never)],
    ['GET key', () => GET_KEY(req(undefined, '?gatewayId=gw-1'), idCtx('ep-x'))],
    ['POST replace key', () => POST_REPLACE(req({ apiKey: NEW_KEY }), idCtx('ep-x'))],
  ];
  it.each(handlers)('%s: 401 without a session', async (_n, call) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
    expect((await call()).status).toBe(401);
  });
  it.each(handlers)('%s: 403 for a signed-in non-admin; nothing stored and the vault untouched', async (_n, call) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(session('someone-else'));
    expect((await call()).status).toBe(403);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

describe('register -> status -> replace -> remove', () => {
  it('never returns the key and ends with the stored secret deleted', async () => {
    const reg = await POST_REGISTER(req(regBody), undefined as never);
    const regText = JSON.stringify(await reg.clone().json());
    expect(reg.status).toBe(201);
    expect(regText).not.toContain(FAKE_KEY);
    const ep = (await reg.json()).data;
    expect(ep.credential.secretIdentifier).toMatch(/^https:\/\/kv-test\.vault\.azure\.net\/secrets\/loom-apiplane-key-aoaikey-[0-9a-f]{12}$/);
    const putUrl = calls.find((c) => c.method === 'PUT')?.url.split('?')[0];
    expect(putUrl).toBe(ep.credential.secretIdentifier);

    const st = await GET_KEY(req(undefined), idCtx(ep.id));
    expect(st.status).toBe(200);
    const stBody = await st.json();
    expect(JSON.stringify(stBody)).not.toContain(FAKE_KEY);
    expect(stBody.data.credential.secretName).toBe(ep.credential.secretName);
    expect(stBody.data.vaultReadiness).toBeNull(); // no gatewayId asked, no claim made

    calls.length = 0;
    const rep = await POST_REPLACE(req({ apiKey: NEW_KEY }), idCtx(ep.id));
    expect(rep.status).toBe(200);
    const repBody = await rep.json();
    expect(JSON.stringify(repBody)).not.toContain(NEW_KEY);
    expect(repBody.data.credential.secretIdentifier).toBe(ep.credential.secretIdentifier);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);

    calls.length = 0;
    const del = await DELETE(req(), idCtx(ep.id));
    expect(del.status).toBe(200);
    expect((await del.json()).data).toEqual({ id: ep.id, secret: 'deleted' });
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('?')[0])).toEqual([ep.credential.secretIdentifier]);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0);
  });

  it('an error response (vault refused, bad host, bad JSON) never carries the key', async () => {
    vaultStatus = 403;
    const refused = await POST_REGISTER(req(regBody), undefined as never);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(await refused.json())).not.toContain(FAKE_KEY);
    vaultStatus = 200;
    const badHost = await POST_REGISTER(req({ ...regBody, baseUrl: 'https://example.com' }), undefined as never);
    expect(badHost.status).toBe(422);
    expect(JSON.stringify(await badHost.json())).not.toContain(FAKE_KEY);
    const badJson = await POST_REGISTER({ nextUrl: new URL('http://x/'), json: async () => { throw new Error('bad'); } } as never, undefined as never);
    expect(badJson.status).toBe(400);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0);
  });

  it('DELETE whose vault delete fails still removes the record but says the key is orphaned (not a silent ok)', async () => {
    const ep = (await (await POST_REGISTER(req(regBody), undefined as never)).json()).data;
    vaultStatus = 403;
    const del = await DELETE(req(), idCtx(ep.id));
    const body = await del.json();
    expect(body.data.secret).toBe('failed'); // value that breaks it: 'deleted' or no field
    expect(body.code).toBe('secret_orphaned');
    expect(body.warning).toContain(ep.credential.secretName);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0);
  });

  it('GET key on an unknown id is 404; replace on an unknown id is 404', async () => {
    expect((await GET_KEY(req(undefined), idCtx('ep-missing'))).status).toBe(404);
    expect((await POST_REPLACE(req({ apiKey: NEW_KEY }), idCtx('ep-missing'))).status).toBe(404);
  });
});
