/**
 * Production wiring of the pool service ports (W7-1): Cosmos `apiplane-desired` (pools, endpoints, gateways),
 * `apiplane-observed` (deployments), `apiplane-plans` (stored plans) and the shared audit-log container.
 * Routes import this; tests mock it.
 */
import type { Container } from '@azure/cosmos';
import { randomUUID } from 'node:crypto';
import { apiplaneDesiredContainer, apiplaneObservedContainer, apiplanePlansContainer, auditLogContainer } from '@/lib/azure/cosmos-client';
import { poolEngineContext, type PoolDeps, type PoolPlanDeps } from '@/lib/api-gateway/pools/service';
import type { EngineDeps } from '@/lib/api-gateway/plan/apply';
import type { LockRepo } from '@/lib/api-gateway/plan/lease';
import { registerPoolPlan } from '@/lib/api-gateway/plan/pool';
import { defaultStepRegistry, realApimClient } from '@/lib/api-gateway/plan/registry';
import type { ApiplaneDoc, ApiplaneRepo, PlanDoc, WriteLockDoc } from '@/lib/api-gateway/types';

export function cosmosRepo<T extends ApiplaneDoc>(get: () => Promise<Container>): ApiplaneRepo<T> {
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

export function poolDeps(): PoolDeps {
  return {
    pools: cosmosRepo(apiplaneDesiredContainer),
    endpoints: cosmosRepo(apiplaneDesiredContainer),
    observed: cosmosRepo(apiplaneObservedContainer),
    gateways: cosmosRepo(apiplaneDesiredContainer),
    async writeAudit(rec) {
      await (await auditLogContainer()).items.create(rec);
    },
  };
}

export function poolPlanDeps(): PoolPlanDeps {
  return {
    plans: cosmosRepo<PlanDoc>(apiplanePlansContainer),
    registry: defaultStepRegistry,
    clientFor: (gw) => realApimClient(gw.resourceId),
    now: () => Date.now(),
    newId: () => randomUUID(),
  };
}

/**
 * Cosmos-backed write lock: `create` is the atomic claim (409 = held) and `replaceIfHolder` is an etag-conditional
 * replace after checking the holder. There is no read-then-write fallback (plan/lease.ts fails closed on that).
 */
export function cosmosLockRepo(): LockRepo {
  const base = cosmosRepo<WriteLockDoc>(apiplanePlansContainer);
  return {
    ...base,
    async create(doc) {
      try {
        await (await apiplanePlansContainer()).items.create(doc);
        return true;
      } catch (e) {
        if ((e as { code?: number })?.code === 409) return false;
        throw e;
      }
    },
    async replaceIfHolder(doc, holderRunId) {
      const item = (await apiplanePlansContainer()).item(doc.id, doc.tenantId);
      let cur: { resource?: WriteLockDoc & { _etag?: string } };
      try { cur = await item.read<WriteLockDoc & { _etag?: string }>(); } catch (e) {
        if ((e as { code?: number })?.code === 404) return false;
        throw e;
      }
      if (!cur.resource || cur.resource.runId !== holderRunId) return false;
      try {
        await item.replace(doc, { accessCondition: { type: 'IfMatch', condition: cur.resource._etag ?? '' } });
        return true;
      } catch (e) {
        if ((e as { code?: number })?.code === 412 || (e as { code?: number })?.code === 404) return false;
        throw e;
      }
    },
  };
}

/** The shared plan engine wired for pool plans against the real gateway and Cosmos. */
export function poolEngineDeps(): EngineDeps {
  const d = poolDeps();
  const plans = cosmosRepo<ApiplaneDoc>(apiplanePlansContainer);
  return {
    repo: plans,
    locks: cosmosLockRepo(),
    gateways: { get: async (t, id) => { const g = await d.gateways.get(t, id); return g && g.docType === 'gateway' ? g : undefined; } },
    clientFor: (gw) => realApimClient(gw.resourceId),
    registry: poolRegistry(),
    context: poolEngineContext(d.pools),
    now: () => Date.now(),
    newId: () => randomUUID(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

function poolRegistry() {
  registerPoolPlan(defaultStepRegistry);
  return defaultStepRegistry;
}
