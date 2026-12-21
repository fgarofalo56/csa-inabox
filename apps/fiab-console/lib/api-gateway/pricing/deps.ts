/** Production wiring for pricing: Cosmos `apiplane-desired` + the audit-log container. */
import type { PricingDeps, PricingDoc, PricingStore } from './types';
import type { ApiplaneAuditRecord } from '../types';

async function cosmos() { return import('@/lib/azure/cosmos-client'); }

export const cosmosPricingStore: PricingStore = {
  async list(tenantId, docType) {
    const c = await (await cosmos()).apiplaneDesiredContainer();
    const { resources } = await c.items
      .query<PricingDoc>({ query: 'SELECT * FROM c WHERE c.tenantId = @t AND c.docType = @d', parameters: [{ name: '@t', value: tenantId }, { name: '@d', value: docType }] }, { partitionKey: tenantId })
      .fetchAll();
    return resources;
  },
  async get(tenantId, id) {
    const c = await (await cosmos()).apiplaneDesiredContainer();
    try {
      return (await c.item(id, tenantId).read<PricingDoc>()).resource;
    } catch (e) {
      if ((e as { code?: number })?.code === 404) return undefined;
      throw e;
    }
  },
  async create(doc) {
    const c = await (await cosmos()).apiplaneDesiredContainer();
    try {
      await c.items.create(doc);
      return true;
    } catch (e) {
      if ((e as { code?: number })?.code === 409) return false;
      throw e;
    }
  },
  async upsert(doc) {
    const c = await (await cosmos()).apiplaneDesiredContainer();
    await c.items.upsert(doc);
  },
};

async function writeAudit(rec: ApiplaneAuditRecord): Promise<void> {
  const c = await (await cosmos()).auditLogContainer();
  await c.items.create(rec);
}

export function getPricingDeps(): PricingDeps {
  return { store: cosmosPricingStore, writeAudit };
}

export interface DeploymentFact {
  endpointId: string; endpointName: string; host: string; endpointCloud: string;
  deployment: string; model?: string; deploymentType?: string;
}

/** Registered model endpoints x their observed (or declared) deployments, for the Unpriced view. */
export async function listDeployments(tenantId: string): Promise<DeploymentFact[]> {
  const m = await cosmos();
  const desired = await m.apiplaneDesiredContainer();
  const observed = await m.apiplaneObservedContainer();
  const { resources: eps } = await desired.items
    .query<{ id: string; displayName: string; host: string; cloud: string; declaredDeployments?: string[] }>(
      { query: "SELECT c.id, c.displayName, c.host, c.cloud, c.declaredDeployments FROM c WHERE c.tenantId = @t AND c.docType = 'modelEndpoint'", parameters: [{ name: '@t', value: tenantId }] },
      { partitionKey: tenantId }).fetchAll();
  const { resources: deps } = await observed.items
    .query<{ endpointId: string; name: string; model?: string; skuName?: string }>(
      { query: "SELECT c.endpointId, c.name, c.model, c.skuName FROM c WHERE c.tenantId = @t AND c.docType = 'observedModelDeployment'", parameters: [{ name: '@t', value: tenantId }] },
      { partitionKey: tenantId }).fetchAll();
  const out: DeploymentFact[] = [];
  for (const ep of eps) {
    const base = { endpointId: ep.id, endpointName: ep.displayName, host: ep.host, endpointCloud: ep.cloud };
    const seen = deps.filter((x) => x.endpointId === ep.id);
    for (const x of seen) out.push({ ...base, deployment: x.name, model: x.model, deploymentType: x.skuName });
    for (const name of ep.declaredDeployments ?? []) if (!seen.some((x) => x.name === name)) out.push({ ...base, deployment: name });
  }
  return out;
}
