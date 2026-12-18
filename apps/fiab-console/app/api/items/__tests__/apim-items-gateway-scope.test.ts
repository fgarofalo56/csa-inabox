/**
 * #5200: /api/items/apim-{api,product,policy} honour `?gateway=<id>`.
 *
 * Breaking values (assertion-design.md): each route is called for TWO registered gateways and the
 * body must carry the resource id of the one selected. An unwrapped route (the defect) answers the
 * default gateway for both, so `gw-a` and `gw-b` bodies are equal and the inequality assertion
 * fails. A route that fell back to default for an unknown id would return 200 instead of 404.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryGatewayRepo } from '@/lib/api-gateway/registry/__tests__/memory-gateway-repo';

const RID_A = '/subscriptions/00000000-0000-0000-0000-00000000000a/resourceGroups/rg/providers/Microsoft.ApiManagement/service/apim-a';
const RID_B = '/subscriptions/00000000-0000-0000-0000-00000000000b/resourceGroups/rg/providers/Microsoft.ApiManagement/service/apim-b';
let repo: MemoryGatewayRepo;
let target = 'DEFAULT';

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'o', tid: 't1', roles: [] } }),
  tenantScopeId: (s: any) => s.claims.tid,
}));
vi.mock('@/lib/api-gateway/registry/deps', () => ({ cosmosGatewayRepo: async () => repo }));
vi.mock('@/lib/azure/apim-client', () => ({
  ApimError: class extends Error { status = 500; },
  apimConfigGate: () => null,
  withApimGateway: async (rid: string, fn: () => Promise<unknown>) => { const prev = target; target = rid; try { return await fn(); } finally { target = prev; } },
  listApis: async () => [{ name: target }],
  listProducts: async () => [{ name: target }],
  getPolicy: async () => ({ value: `<policies target="${target}"/>`, format: 'xml' }),
  upsertApi: vi.fn(), upsertProduct: vi.fn(), upsertPolicy: vi.fn(),
}));

import { GET as apisGET } from '../apim-api/route';
import { GET as productsGET } from '../apim-product/route';
import { GET as policyGET } from '../apim-policy/route';

const req = (path: string, q: string) => ({ nextUrl: new URL(`http://x${path}${q}`), url: `http://x${path}${q}`, json: async () => ({}) }) as any;
const ctx = { params: Promise.resolve({}) } as any;

async function gw(id: string, resourceId: string) {
  await repo.upsert({
    id, tenantId: 't1', docType: 'gateway', kind: 'gateway', displayName: id, cloud: 'AzureCloud', resourceId,
    managementMode: 'observe', environmentKey: null, access: { canRead: true, canWrite: false, checkedAt: 'x', source: 'permissions' },
    capabilities: { tier: 'v2', mcpServers: 'unknown', llmPolicies: 'unknown' },
    inventory: { apis: 0, products: 0, subscriptions: 0, backends: 0, namedValues: 0, mcpServers: 0, partialTypes: [] },
    ownedBy: 'registered', createdAt: 'x', createdBy: 'o',
  } as any);
}

beforeEach(async () => {
  repo = new MemoryGatewayRepo();
  target = 'DEFAULT';
  await gw('gw-a', RID_A);
  await gw('gw-b', RID_B);
});

const CASES = [
  ['apim-api', apisGET, '/api/items/apim-api'],
  ['apim-product', productsGET, '/api/items/apim-product'],
  ['apim-policy', policyGET, '/api/items/apim-policy'],
] as const;

describe.each(CASES)('%s', (_name, GET, path) => {
  it('returns the SELECTED gateway data: two gateways give different bodies; no param gives the default', async () => {
    const a = JSON.stringify(await (await GET(req(path, '?gateway=gw-a'), ctx)).json());
    const b = JSON.stringify(await (await GET(req(path, '?gateway=gw-b'), ctx)).json());
    const d = JSON.stringify(await (await GET(req(path, ''), ctx)).json());
    expect(a).toContain(RID_A);
    expect(b).toContain(RID_B);
    expect(a).not.toBe(b);
    expect(d).toContain('DEFAULT');
  });

  it('an unknown gateway id is 404, not the default gateway data', async () => {
    const res = await GET(req(path, '?gateway=nope'), ctx);
    expect(res.status).toBe(404);
  });
});
