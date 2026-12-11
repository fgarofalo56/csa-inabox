/**
 * Spark-environment pool operations (#5614), split out of the size-capped
 * synapse-dev-client.ts. Both build on that client's public pool API, so the
 * ARM transport, auth and error handling are the client's own.
 */

import { upsertSparkPool, type SparkPool } from '@/lib/azure/synapse-dev-client';

/**
 * Tag a Loom spark-environment stamps on the DEDICATED pool it creates
 * (#5614). Its value is the environment item id; publish refuses to write any
 * pool whose tag does not name the publishing item.
 */
export const SPARK_ENVIRONMENT_POOL_TAG = 'loom-spark-environment';

/**
 * The ONE write a default (session-level) spark-environment publish may make to
 * a SHARED Spark pool (#5614): flip `sessionLevelPackagesEnabled` from false to
 * true. Purely additive — the caller passes the pool it just read, and the PUT
 * sends that document back verbatim (location, tags, every property) with only
 * this flag changed, so no library, conf or compute setting is removed or
 * replaced. ARM's bigDataPools PATCH is documented for `tags` only, which is
 * why this is a read-modify-PUT rather than a property PATCH.
 *
 * Property name: `properties.sessionLevelPackagesEnabled` on
 * Microsoft.Synapse/workspaces/bigDataPools@2021-06-01, the same key this
 * repo's pool bicep sets (platform/fiab/bicep/modules/landing-zone/synapse.bicep).
 *
 * The PUT goes through `upsertSparkPool`, which sends `location`, `properties`
 * and (when non-empty) `tags` — the same three fields this read-modify-PUT
 * echoes back. A pool read from ARM always carries `location`.
 */
export async function enableSessionLevelPackages(name: string, current: SparkPool): Promise<SparkPool> {
  return upsertSparkPool(name, {
    location: current.location,
    tags: current.tags,
    properties: { ...(current.properties || {}), sessionLevelPackagesEnabled: true },
  });
}
