/**
 * #5614 — enableSessionLevelPackages is a read-modify-PUT that must send the
 * pool's own document back with ONLY sessionLevelPackagesEnabled flipped.
 *
 * What breaks each assertion:
 *   - dropping the `...current.properties` spread loses libraryRequirements /
 *     sparkConfigProperties / autoScale -> the toEqual on properties fails;
 *   - not forcing the flag to true -> the flag assertion fails (fixture is false);
 *   - not forwarding tags / location -> the tags / location assertions fail.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/azure/synapse-dev-client', () => ({
  upsertSparkPool: vi.fn(async (_name: string, spec: unknown) => spec),
}));

import { enableSessionLevelPackages, SPARK_ENVIRONMENT_POOL_TAG } from '@/lib/azure/synapse-spark-pool-ops';
import { upsertSparkPool } from '@/lib/azure/synapse-dev-client';

describe('enableSessionLevelPackages (#5614)', () => {
  it('PUTs the pool back verbatim with only the session-level flag set to true', async () => {
    const current = {
      name: 'sharedpool',
      location: 'usgovarizona',
      tags: { owner: 'platform' },
      properties: {
        sessionLevelPackagesEnabled: false,
        libraryRequirements: { content: 'numpy', filename: 'requirements.txt' },
        sparkConfigProperties: { content: 'spark.x 1', filename: 'spark-defaults.conf' },
        autoScale: { enabled: true, minNodeCount: 3, maxNodeCount: 10 },
      },
    } as any;
    await enableSessionLevelPackages('sharedpool', current);
    expect(upsertSparkPool).toHaveBeenCalledTimes(1);
    const [name, spec] = (upsertSparkPool as any).mock.calls[0];
    expect(name).toBe('sharedpool');
    expect(spec.location).toBe('usgovarizona');
    expect(spec.tags).toEqual({ owner: 'platform' });
    expect(spec.properties.sessionLevelPackagesEnabled).toBe(true);
    expect(spec.properties).toEqual({ ...current.properties, sessionLevelPackagesEnabled: true });
    // The caller's object is not mutated (it is the pool the route just read).
    expect(current.properties.sessionLevelPackagesEnabled).toBe(false);
  });

  it('keeps the dedicated-pool tag name stable (publish matches pools by it)', () => {
    // Breaks if the tag is renamed: existing dedicated pools would stop matching
    // and publish would 409 on its own pool.
    expect(SPARK_ENVIRONMENT_POOL_TAG).toBe('loom-spark-environment');
  });
});
