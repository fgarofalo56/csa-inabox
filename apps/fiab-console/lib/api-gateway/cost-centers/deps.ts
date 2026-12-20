/**
 * Production wiring for cost centers: Cosmos `apiplane-desired` + the shared audit-log
 * container. The grants port (apigw-W03a) plugs in through registerGrantsPort at module
 * load; until it does nothing depends on a center and the service says so.
 */
import type { Container } from '@azure/cosmos';
import type { ApiplaneAuditRecord } from '../types';
import type { CcDoc, CostCenterDeps, CostCenterStore, GrantsPort } from './types';

let grants: GrantsPort | undefined;
export function registerGrantsPort(p: GrantsPort | undefined): void { grants = p; }

async function cosmos() { return import('@/lib/azure/cosmos-client'); }

export const cosmosCostCenterStore: CostCenterStore = {
  async upsert(doc) {
    const c: Container = await (await cosmos()).apiplaneDesiredContainer();
    await c.items.upsert(doc);
    return doc;
  },
  async get(tenantId, id) {
    const c = await (await cosmos()).apiplaneDesiredContainer();
    try {
      return (await c.item(id, tenantId).read<CcDoc>()).resource;
    } catch (e) {
      if ((e as { code?: number })?.code === 404) return undefined;
      throw e;
    }
  },
  async list(tenantId, docType) {
    const c = await (await cosmos()).apiplaneDesiredContainer();
    const q = docType
      ? { query: 'SELECT * FROM c WHERE c.tenantId = @t AND c.docType = @d', parameters: [{ name: '@t', value: tenantId }, { name: '@d', value: docType }] }
      : { query: 'SELECT * FROM c WHERE c.tenantId = @t', parameters: [{ name: '@t', value: tenantId }] };
    const { resources } = await c.items.query<CcDoc>(q, { partitionKey: tenantId }).fetchAll();
    return resources;
  },
  async remove(tenantId, id) {
    const c = await (await cosmos()).apiplaneDesiredContainer();
    try {
      await c.item(id, tenantId).delete();
      return true;
    } catch (e) {
      if ((e as { code?: number })?.code === 404) return false;
      throw e;
    }
  },
};

async function writeAudit(rec: ApiplaneAuditRecord): Promise<void> {
  const c = await (await cosmos()).auditLogContainer();
  await c.items.create(rec);
}

async function workspaceExists(workspaceId: string): Promise<boolean> {
  const c = await (await cosmos()).workspacesContainer();
  const { resources } = await c.items
    .query<{ id: string }>({ query: 'SELECT c.id FROM c WHERE c.id = @i', parameters: [{ name: '@i', value: workspaceId }] })
    .fetchAll();
  return resources.length > 0;
}

export function getCostCenterDeps(): CostCenterDeps {
  return { store: cosmosCostCenterStore, grants, workspaceExists, writeAudit };
}
