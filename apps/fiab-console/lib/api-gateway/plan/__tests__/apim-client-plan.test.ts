/**
 * The new apim-client helpers (policy fragments with LRO, backend pools / circuit breaker, Key Vault named
 * values, diagnostics read) against a mocked ARM transport, plus the production ApimClientLike adapter
 * driven through the real engine. URLs are compared by parsed pathname/search, never by substring.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.mock('@/lib/azure/arm-counted-fetch', () => ({ armCountedFetch: (...a: unknown[]) => fetchMock(...a) }));
vi.mock('@azure/identity', () => {
  class Cred { getToken = async () => ({ token: 't' }); }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});

import { ApimError } from '@/lib/azure/apim-client';
import {
  apimWriteLro, deletePolicyFragment, getApiDiagnostics, getPolicyFragment, putBackendForPlane, putKeyVaultNamedValue, putPolicyFragment,
} from '../apim-plan-client';
import { apply } from '../apply';
import { realApimClient } from '../registry';
import { GW_ID, TENANT, harness, publicationDesired } from './fixtures';

const GW = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg2/providers/Microsoft.ApiManagement/service/other';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const noSleep = { sleep: async () => {}, intervalMs: 0 };
const call = (i: number) => {
  const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit];
  const u = new URL(url);
  return { path: u.pathname, query: u.searchParams, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string> };
};

beforeEach(() => {
  fetchMock.mockReset();
  process.env.LOOM_SUBSCRIPTION_ID = '00000000-0000-0000-0000-000000000000';
});

describe('policy fragments', () => {
  it('PUT targets the REGISTERED gateway, sends rawxml, and answers 201 without an operation URL as not polled', async () => {
    fetchMock.mockResolvedValue(json({ name: 'loom-pub-x' }, 201));
    const r = await putPolicyFragment(GW, 'loom-pub-x', { xml: '<fragment />', description: 'd' }, noSleep);
    expect(r).toMatchObject({ status: 201, polled: false });
    const c = call(0);
    expect(c.path).toBe(`${GW}/policyFragments/loom-pub-x`);
    expect(c.method).toBe('PUT');
    expect(c.body).toEqual({ properties: { format: 'rawxml', value: '<fragment />', description: 'd' } });
  });

  it('GET reads format=rawxml and maps a 404 (the W0 async drop) to null, not to an empty fragment', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 'i', name: 'loom-pub-x', properties: { value: '<fragment />' } }));
    expect(await getPolicyFragment(GW, 'loom-pub-x')).toMatchObject({ xml: '<fragment />' });
    expect(call(0).query.get('format')).toBe('rawxml');
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'not found' } }, 404));
    expect(await getPolicyFragment(GW, 'loom-pub-x')).toBeNull();
  });

  it('a 202 with Azure-AsyncOperation is polled until Succeeded; Failed throws with the service message', async () => {
    const op = 'https://management.azure.com/subscriptions/s/providers/Microsoft.ApiManagement/operationResults/1?api-version=2024-06-01-preview';
    fetchMock
      .mockResolvedValueOnce(json({}, 202, { 'azure-asyncoperation': op }))
      .mockResolvedValueOnce(json({ status: 'InProgress' }))
      .mockResolvedValueOnce(json({ status: 'Succeeded' }));
    const ok = await apimWriteLro(GW, 'PUT', '/policyFragments/f', { body: {} }, noSleep);
    expect(ok).toMatchObject({ polled: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(new URL(fetchMock.mock.calls[1][0] as string).pathname).toBe('/subscriptions/s/providers/Microsoft.ApiManagement/operationResults/1');

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(json({}, 202, { 'azure-asyncoperation': op }))
      .mockResolvedValueOnce(json({ status: 'Failed', error: { message: 'fragment is invalid' } }));
    await expect(apimWriteLro(GW, 'PUT', '/policyFragments/f', { body: {} }, noSleep)).rejects.toMatchObject({ status: 502, message: expect.stringContaining('fragment is invalid') });
  });

  it('an operation that never terminates throws 504 instead of reporting done', async () => {
    const op = 'https://management.azure.com/x/op/1';
    fetchMock.mockResolvedValueOnce(json({}, 202, { 'azure-asyncoperation': op })).mockImplementation(async () => json({ status: 'InProgress' }));
    await expect(apimWriteLro(GW, 'PUT', '/policyFragments/f', {}, { ...noSleep, maxPolls: 3 })).rejects.toMatchObject({ status: 504 });
    expect(fetchMock).toHaveBeenCalledTimes(4); // 1 write + 3 polls
  });

  it('an operation URL on another host is NOT polled (the ARM token must not follow a response header off-origin)', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 202, { 'azure-asyncoperation': 'https://evil.example.test/op' }));
    await expect(apimWriteLro(GW, 'PUT', '/policyFragments/f', {}, noSleep)).rejects.toMatchObject({ status: 502 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Location-style operations: 202 keeps polling, 200 ends it', async () => {
    fetchMock
      .mockResolvedValueOnce(json({}, 202, { location: 'https://management.azure.com/x/loc/1' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await apimWriteLro(GW, 'DELETE', '/apis/a', {}, noSleep)).toMatchObject({ polled: true });
  });

  it('DELETE sends If-Match * and treats 404 as already gone; a refusal (409 still referenced) throws ApimError', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 404));
    expect(await deletePolicyFragment(GW, 'f', noSleep)).toMatchObject({ status: 404 });
    expect(call(0).headers['If-Match']).toBe('*');
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'fragment is referenced by a policy' } }, 409));
    await expect(deletePolicyFragment(GW, 'f', noSleep)).rejects.toBeInstanceOf(ApimError);
  });
});

describe('backends, named values, diagnostics', () => {
  it('a pool backend PUT carries type Pool and member ARM ids built from the TARGET gateway, with weight and priority', async () => {
    fetchMock.mockResolvedValue(json({ id: 'x', name: 'pool', properties: { url: undefined } }));
    await putBackendForPlane(GW, 'loom-pool-x', { kind: 'pool', title: 'P', members: [{ name: 'be-a', weight: 3, priority: 1 }, { name: 'be-b' }] });
    const c = call(0);
    expect(c.path).toBe(`${GW}/backends/loom-pool-x`);
    expect(c.body.properties.type).toBe('Pool');
    expect(c.body.properties.pool.services).toEqual([
      { id: `${GW}/backends/be-a`, weight: 3, priority: 1 },
      { id: `${GW}/backends/be-b` },
    ]);
    expect(c.body.properties.url).toBeUndefined();
    await expect(putBackendForPlane(GW, 'p', { kind: 'pool', members: [] })).rejects.toMatchObject({ status: 400 });
  });

  it('a single backend PUT carries the circuit breaker rules and no pool', async () => {
    fetchMock.mockResolvedValue(json({ name: 'b', properties: { url: 'https://m.example.test/' } }));
    const rule = { name: 'r1', failureCondition: { count: 3, interval: 'PT1M', statusCodeRanges: [{ min: 500, max: 599 }] }, tripDuration: 'PT30S', acceptRetryAfter: true };
    await putBackendForPlane(GW, 'b', { kind: 'single', url: 'https://m.example.test/', circuitBreaker: { rules: [rule] } });
    const p = call(0).body.properties;
    expect(p.circuitBreaker.rules).toEqual([rule]);
    expect(p.url).toBe('https://m.example.test/');
    expect(p.pool).toBeUndefined();
  });

  it('a Key Vault named value is secret, carries the identity client id, and sends no inline value', async () => {
    fetchMock.mockResolvedValue(json({ name: 'nv', properties: { displayName: 'nv', secret: true } }));
    await putKeyVaultNamedValue(GW, 'nv', { displayName: 'nv', secretIdentifier: 'https://kv.example.test/secrets/k', identityClientId: 'cid' });
    const p = call(0).body.properties;
    expect(p).toEqual({ displayName: 'nv', secret: true, keyVault: { secretIdentifier: 'https://kv.example.test/secrets/k', identityClientId: 'cid' } });
    expect('value' in p).toBe(false);
  });

  it('diagnostics read lists /apis/{id}/diagnostics for the target gateway', async () => {
    fetchMock.mockResolvedValue(json({ value: [{ name: 'applicationinsights' }] }));
    const r = await getApiDiagnostics(GW, 'api-1');
    expect(call(0).path).toBe(`${GW}/apis/api-1/diagnostics`);
    expect(r.items.map((i) => i.name)).toEqual(['applicationinsights']);
  });
});

describe('production adapter through the real engine (no engine-level double)', () => {
  it('apply() writes a fragment through apim-client at the gateway resource id and reads it back before succeeding', async () => {
    // A tiny ARM: records PUT/DELETE bodies, serves GETs from what was PUT.
    const arm = new Map<string, unknown>();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const method = init?.method ?? 'GET';
      const key = u.pathname;
      if (method === 'PUT') { arm.set(key, JSON.parse(String(init?.body))); return json({ name: key.split('/').pop(), properties: { ...(JSON.parse(String(init?.body)).properties ?? {}) } }, 201); }
      if (method === 'DELETE') { arm.delete(key); return new Response(null, { status: 204 }); }
      if (u.pathname.endsWith('/policies/policy')) {
        const owner = arm.get(key); return owner ? json({ properties: (owner as { properties: unknown }).properties }) : json({}, 404);
      }
      const hit = arm.get(key);
      if (u.pathname.includes('/products/') && u.pathname.endsWith('/apis')) return json({ value: [...arm.keys()].filter((k) => k.startsWith(key + '/')).map((k) => ({ name: k.split('/').pop() })) });
      return hit ? json({ name: key.split('/').pop(), properties: (hit as { properties: unknown }).properties }) : json({ error: { message: 'nf' } }, 404);
    });
    const h = harness();
    const deps = { ...h.deps, clientFor: () => realApimClient(h.gateways.get(GW_ID)!.resourceId) };
    const p = await h.plan();
    // plan() above read through the FAKE; re-plan through the real client so observed state comes from ARM too.
    const { createPlan } = await import('../plan');
    const doc = await createPlan({ repo: h.repo as never, registry: h.registry, client: realApimClient(h.gateways.get(GW_ID)!.resourceId), now: h.deps.now, newId: () => 'real' }, {
      tenantId: TENANT, gatewayId: GW_ID, kind: 'publish', ownerKey: 'pub-1', desired: publicationDesired(), priorOwnership: [],
      environmentFingerprint: (await h.deps.context(h.gateways.get(GW_ID)!, p)).environmentFingerprint, appliedVersion: 1, actor: 't',
    });
    const r = await apply(deps, { tenantId: TENANT, planId: doc.id, actor: 't' });
    expect(r.ok).toBe(true);
    // Every create PUT is create-only on the wire; reads carry no precondition (breaks if createOnly is not applied).
    const puts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    expect(puts.length).toBe(6);
    expect(puts.map((c) => (c[1] as { headers: Record<string, string> }).headers['If-None-Match'])).toEqual(Array(6).fill('*'));
    const gets = fetchMock.mock.calls.filter((c) => !(c[1] as RequestInit | undefined)?.method);
    expect(gets.length).toBeGreaterThan(0);
    expect(gets.every((c) => !(c[1] as { headers?: Record<string, string> } | undefined)?.headers?.['If-None-Match'])).toBe(true);
    const base = h.gateways.get(GW_ID)!.resourceId;
    const stored = arm.get(`${base}/policyFragments/loom-pub-gpt4o`) as { properties: { format: string; value: string } };
    expect(stored.properties.format).toBe('rawxml');
    expect(stored.properties.value).toContain('<fragment>');
    expect([...arm.keys()].some((k) => k.startsWith(`${base}/apis/loom-api-gpt4o/policies/policy`))).toBe(true);
  });
});
