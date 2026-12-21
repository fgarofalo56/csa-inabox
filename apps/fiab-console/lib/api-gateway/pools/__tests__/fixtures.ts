/** Builders for pool tests: endpoints, observed deployments and a lookup over them. */
import type { DeploymentFacts, EndpointFacts, ModelPoolDoc } from '../types';
import { deploymentKey, type PoolLookup } from '../validate';

export const epId = (i: number): string => `ep-${String(i).padStart(8, '0')}abcdef01`.slice(0, 19);

export function endpoint(i: number, over: Partial<EndpointFacts> = {}): EndpointFacts {
  return {
    id: epId(i), displayName: `Account ${i}`, host: `acct${i}.openai.azure.com`, baseUrl: `https://acct${i}.openai.azure.com`,
    auth: 'entra', cloud: 'AzureCloud', ...over,
  };
}

export function deployment(i: number, name = 'gpt-4o', over: Partial<DeploymentFacts> = {}): DeploymentFacts {
  return { endpointId: epId(i), name, skuName: 'Standard', model: 'gpt-4o', format: 'OpenAI', ...over };
}

/** n endpoints, each hosting `name` on the SKU given by `sku(i)`. */
export function lookupOf(n: number, sku: (i: number) => string = () => 'Standard', name = 'gpt-4o'): PoolLookup & { eps: EndpointFacts[]; deps: DeploymentFacts[] } {
  const eps = Array.from({ length: n }, (_, k) => endpoint(k + 1));
  const deps = eps.map((_, k) => deployment(k + 1, name, { skuName: sku(k + 1) }));
  return {
    eps, deps,
    endpoints: new Map(eps.map((e) => [e.id, e])),
    deployments: new Map(deps.map((d) => [deploymentKey(d.endpointId, d.name), d])),
  };
}

export const memberInputs = (n: number, name = 'gpt-4o'): Array<{ endpointId: string; deployment: string }> =>
  Array.from({ length: n }, (_, k) => ({ endpointId: epId(k + 1), deployment: name }));

export function poolInput(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { displayName: 'GPT-4o pool', gatewayId: 'gw-1', routing: 'breaker', publicName: 'gpt-4o', members: memberInputs(n), ...over };
}

export function poolDoc(over: Partial<ModelPoolDoc> = {}): ModelPoolDoc {
  return {
    id: 'pool-1', tenantId: 'tenant-1', docType: 'modelPool', kind: 'modelPool', displayName: 'GPT-4o pool', slug: 'gpt-4o-pool', gatewayId: 'gw-1',
    shape: 'azureOpenAi', routing: 'breaker', breakerPreset: 'throttling', publicName: 'gpt-4o',
    members: [1, 2, 3].map((i) => ({ endpointId: epId(i), deployment: 'gpt-4o', priority: 1, weight: 1, capacity: 'standard' as const })),
    ownership: [], appliedVersion: 0, createdAt: '2026-12-21T00:00:00Z', createdBy: 'tester',
    ...over,
  };
}
