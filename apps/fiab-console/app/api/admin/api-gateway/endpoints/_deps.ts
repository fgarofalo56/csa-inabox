/**
 * Production wiring of the endpoint registry ports (W2-3): Cosmos `apiplane-desired` for endpoint,
 * publication and gateway documents, `apiplane-observed` for observed deployments, the host ARM port
 * and the shared audit-log container. Routes import this; tests mock it.
 */
import type { Container } from '@azure/cosmos';
import { apiplaneDesiredContainer, apiplaneObservedContainer, auditLogContainer } from '@/lib/azure/cosmos-client';
import { detectCloud } from '@/lib/azure/cloud-endpoints';
import { hostArmPort } from '@/lib/api-gateway/registry/arm-port';
import type { EndpointDeps } from '@/lib/api-gateway/registry/endpoints';
import type { ApiplaneDoc, ApiplaneRepo } from '@/lib/api-gateway/types';

function cosmosRepo<T extends ApiplaneDoc>(get: () => Promise<Container>): ApiplaneRepo<T> {
  const notFound = (e: unknown) => (e as { code?: number })?.code === 404;
  return {
    async upsert(doc) {
      await (await get()).items.upsert(doc);
      return doc;
    },
    async get(tenantId, id) {
      try {
        return (await (await get()).item(id, tenantId).read<T>()).resource;
      } catch (e) {
        if (notFound(e)) return undefined;
        throw e;
      }
    },
    async list(tenantId, docType) {
      const q = docType
        ? { query: 'SELECT * FROM c WHERE c.tenantId = @t AND c.docType = @d', parameters: [{ name: '@t', value: tenantId }, { name: '@d', value: docType }] }
        : { query: 'SELECT * FROM c WHERE c.tenantId = @t', parameters: [{ name: '@t', value: tenantId }] };
      const { resources } = await (await get()).items.query<T>(q, { partitionKey: tenantId }).fetchAll();
      return resources;
    },
    async remove(tenantId, id) {
      try {
        await (await get()).item(id, tenantId).delete();
        return true;
      } catch (e) {
        if (notFound(e)) return false;
        throw e;
      }
    },
  };
}

export function endpointDeps(): EndpointDeps {
  return {
    repo: cosmosRepo(apiplaneDesiredContainer),
    observed: cosmosRepo(apiplaneObservedContainer),
    publications: cosmosRepo(apiplaneDesiredContainer),
    gateways: cosmosRepo(apiplaneDesiredContainer),
    arm: hostArmPort(),
    async writeAudit(rec) {
      await (await auditLogContainer()).items.create(rec);
    },
    cloud: () => detectCloud(),
  };
}
