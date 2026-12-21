// fhir-tenant.reindex (W2-6): re-run the engine's search indexing after the curated parameter set
// (apps/loom-health-fhir/config/search-params.json) changes. The engine host is behind a port so the
// handler is testable; the production host adapter is NOT wired yet (compose.ts registers the kind
// only when a host is supplied, and main.ts supplies none), so a submit answers "unknown job kind".
import { z } from 'zod';
import { JobFailure, TENANT_ENGINE_GROUP, type JobHandler } from './types.js';

export const REINDEX_KIND = 'fhir-tenant.reindex';

export interface ReindexHost {
  /** Starts the engine's reindex for the tenant and returns when it finished. Throws on failure. */
  reindex(tenantId: string): Promise<{ resourcesIndexed: number; durationMs: number }>;
}

export function fhirReindexHandler(deps: { host: ReindexHost; tenantExists: (id: string) => Promise<boolean> }): JobHandler {
  return {
    kind: REINDEX_KIND,
    subjectType: 'tenant',
    exclusiveGroup: TENANT_ENGINE_GROUP,
    inputSchema: z.strictObject({}),
    async run(ctx) {
      const tenantId = ctx.job.subjectId;
      if (!(await deps.tenantExists(tenantId))) throw new JobFailure('tenant_not_found', `tenant ${tenantId} is not registered`);
      let r: { resourcesIndexed: number; durationMs: number };
      try {
        r = await deps.host.reindex(tenantId);
      } catch {
        // Only what was established: the host call failed. The cause is in the host's own logs.
        throw new JobFailure('reindex_failed', `the engine reindex for tenant ${tenantId} did not complete; check the engine pod logs`);
      }
      // The duration is the measurement the PRP asks to be recorded; it is a receipt, not a pass criterion.
      await ctx.receipt('reindex.done', `resources=${r.resourcesIndexed} durationMs=${r.durationMs}`);
    },
  };
}
