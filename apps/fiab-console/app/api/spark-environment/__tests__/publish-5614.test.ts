/**
 * POST /api/spark-environment/[id]/publish — a default publish never
 * reconfigures the SHARED Spark pool (#5614).
 *
 * Every load-bearing assertion names the input / mutation that turns it red.
 * The two that guard the defect itself — (a) zero `upsertSparkPool` calls on a
 * default publish, and (c) no property removed from any pool — were run
 * against a sandbox copy of the route with the pre-#5614 behaviour restored
 * (the shared-pool upsert / the delete branch) and went RED; see the PR.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
vi.mock('@/lib/azure/synapse-dev-client', () => ({
  getSparkPool: vi.fn(),
  upsertSparkPool: vi.fn(),
}));
vi.mock('@/lib/azure/synapse-spark-pool-ops', () => ({
  enableSessionLevelPackages: vi.fn(),
  SPARK_ENVIRONMENT_POOL_TAG: 'loom-spark-environment',
}));
vi.mock('@/lib/azure/spark-pool-resolver', () => ({
  resolveSparkPoolOrThrow: vi.fn(async (requested: string | null) => ({ ok: true, pool: requested || 'sharedpool' })),
  resolveDefaultSparkPool: vi.fn(async () => 'sharedpool'),
}));
const replace = vi.fn();
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: vi.fn(async () => ({ item: () => ({ replace }) })),
}));
vi.mock('@/app/api/items/_lib/item-crud', async () => {
  const { NextResponse } = await import('next/server');
  return {
    loadOwnedItem: vi.fn(),
    jerr: (error: string, status = 500) => NextResponse.json({ ok: false, error }, { status }),
  };
});

import { POST } from '../[id]/publish/route';
import { getSession } from '@/lib/auth/session';
import { getSparkPool, upsertSparkPool } from '@/lib/azure/synapse-dev-client';
import { enableSessionLevelPackages } from '@/lib/azure/synapse-spark-pool-ops';
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';

const ENV_ID = '7f3a9c2e-51b4-4d8e-9a10-2b6c7d8e9f01';
const DEDICATED = 'envp7f3a9c2e51b'; // 'envp' + first 11 alphanumerics of ENV_ID

/** The shared pool as ARM returns it — carrying another workload's libraries + conf. */
function sharedPool(over: Record<string, unknown> = {}) {
  return {
    name: 'sharedpool',
    id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Synapse/workspaces/w/bigDataPools/sharedpool',
    location: 'usgovarizona',
    tags: { owner: 'platform' },
    properties: {
      nodeSize: 'Medium',
      sessionLevelPackagesEnabled: true,
      libraryRequirements: { content: 'pandas==2.2.0', filename: 'requirements.txt' },
      sparkConfigProperties: { content: 'spark.other.workload true', filename: 'spark-defaults.conf' },
      customLibraries: [{ name: 'other.jar', path: 'x/other.jar', containerName: 'landing', type: 'jar' }],
      ...over,
    },
  };
}

function envItem(state: Record<string, unknown> = {}) {
  return { id: ENV_ID, workspaceId: 'ws-1', itemType: 'spark-environment', displayName: 'env', _etag: '"e1"', state };
}
const req = (body: unknown) => ({ json: async () => body }) as any;
const ctx = { params: Promise.resolve({ id: ENV_ID }) } as any;

/** Every pool write the route made, whatever function it went through. */
function poolWrites(): Array<{ fn: string; pool: string; properties: Record<string, unknown> }> {
  return [
    ...(upsertSparkPool as any).mock.calls.map((c: any[]) => ({ fn: 'upsertSparkPool', pool: c[0], properties: c[1]?.properties || {} })),
    ...(enableSessionLevelPackages as any).mock.calls.map((c: any[]) => ({ fn: 'enableSessionLevelPackages', pool: c[0], properties: { ...(c[1]?.properties || {}), sessionLevelPackagesEnabled: true } })),
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as any).mockReturnValue({ claims: { oid: 'owner-oid' } });
  (getSparkPool as any).mockImplementation(async (name: string) => {
    if (name === 'sharedpool') return sharedPool();
    const e: any = new Error(`getSparkPool(${name}) failed 404`); e.status = 404; throw e;
  });
  (upsertSparkPool as any).mockResolvedValue({ properties: { provisioningState: 'Provisioning' } });
  (enableSessionLevelPackages as any).mockResolvedValue(sharedPool());
  replace.mockResolvedValue({});
});

describe('publish #5614 — default (session) target', () => {
  it('(a) makes ZERO upsertSparkPool calls, and records the environment in state.provisioning', async () => {
    // Breaks on the pre-#5614 route, which PUT the merged spec onto the shared
    // pool on every publish (one upsertSparkPool('sharedpool', …) call).
    (loadOwnedItem as any).mockResolvedValue(envItem({
      sparkProperties: { 'spark.sql.shuffle.partitions': '64' },
      requirementsContent: 'numpy==2.0.0',
      customLibraries: [{ name: 'a.jar', path: `spark-env-libs/${ENV_ID}/a.jar`, containerName: 'landing', type: 'jar' }],
    }));
    const res = await POST(req({ poolName: 'sharedpool' }), ctx);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(upsertSparkPool).toHaveBeenCalledTimes(0);
    expect(body).toMatchObject({ ok: true, target: 'session', shared: true });
    // Positive pair: the publish is RECORDED (breaks if the route stopped
    // persisting, which would also satisfy the zero-call assertion).
    expect(replace).toHaveBeenCalledTimes(1);
    const written = replace.mock.calls[0][0];
    expect(written.state.provisioning.sparkEnvironment).toMatchObject({
      version: 1, target: 'session', shared: true,
      sparkConfigProperties: { 'spark.sql.shuffle.partitions': '64' },
      requirements: { type: 'pip', content: 'numpy==2.0.0' },
    });
    // ETag-conditional (breaks if the write dropped the accessCondition).
    expect(replace.mock.calls[0][1]).toEqual({ accessCondition: { type: 'IfMatch', condition: '"e1"' } });
  });

  it('(c) an item with no libraries and no conf removes nothing from any pool', async () => {
    // Breaks on the pre-#5614 delete branch (route.ts:71-74 / :86-88), which
    // sent the shared pool back WITHOUT libraryRequirements / sparkConfigProperties
    // and with customLibraries replaced by [] — the content check below names
    // which key disappeared; the count check catches any write at all.
    (loadOwnedItem as any).mockResolvedValue(envItem({}));
    const res = await POST(req({ poolName: 'sharedpool' }), ctx);
    expect(res.status).toBe(200);
    const original = sharedPool().properties as Record<string, unknown>;
    // DISCLOSURE (assertion-design #5): this per-key loop has no kill power of
    // its own — with zero pool writes it iterates nothing and passes. It only
    // improves the FAILURE MESSAGE (which key a stray write dropped). The kill
    // power is the `toHaveLength(0)` below: any pool write at all turns it red.
    for (const w of poolWrites()) {
      for (const k of Object.keys(original)) {
        expect(w.properties, `${w.fn}(${w.pool}) dropped or changed "${k}"`).toHaveProperty(k);
        if (k !== 'sessionLevelPackagesEnabled') expect(w.properties[k], `${w.fn}(${w.pool}) changed "${k}"`).toEqual(original[k]);
      }
    }
    expect(poolWrites()).toHaveLength(0);
  });

  it('(d) flips sessionLevelPackagesEnabled ONCE when the pool has it false, and records it', async () => {
    // Breaks if the one-time additive write were skipped (0 calls) or made
    // through upsertSparkPool with the environment's spec (upsert count 1).
    (getSparkPool as any).mockResolvedValue(sharedPool({ sessionLevelPackagesEnabled: false }));
    (loadOwnedItem as any).mockResolvedValue(envItem({ requirementsContent: 'numpy==2.0.0' }));
    const res = await POST(req({}), ctx);
    const body = await res.json();
    expect(enableSessionLevelPackages).toHaveBeenCalledTimes(1);
    expect((enableSessionLevelPackages as any).mock.calls[0][0]).toBe('sharedpool');
    // The pool document passed through is the one READ — nothing removed.
    expect((enableSessionLevelPackages as any).mock.calls[0][1].properties.libraryRequirements)
      .toEqual({ content: 'pandas==2.2.0', filename: 'requirements.txt' });
    expect(upsertSparkPool).toHaveBeenCalledTimes(0);
    expect(body.sessionLevelPackagesEnabledWrite).toMatchObject({ pool: 'sharedpool' });
    expect(replace.mock.calls[0][0].state.provisioning.sparkEnvironment.sessionLevelPackagesEnabledWrite)
      .toMatchObject({ pool: 'sharedpool' });
  });

  it('(d) makes NO sessionLevelPackagesEnabled write when the pool already has it true', async () => {
    // Breaks if the guard `!== true` were dropped (1 call against a pool that needs none).
    (loadOwnedItem as any).mockResolvedValue(envItem({ requirementsContent: 'numpy==2.0.0' }));
    const res = await POST(req({}), ctx);
    expect(res.status).toBe(200);
    expect(enableSessionLevelPackages).toHaveBeenCalledTimes(0);
    expect((await res.json()).sessionLevelPackagesEnabledWrite).toBeNull();
  });

  it('a library entry that does not point at this environment\'s staged upload is refused (400), nothing written', async () => {
    // Breaks if publish trusted item-state paths: the foreign path would be recorded.
    (loadOwnedItem as any).mockResolvedValue(envItem({
      customLibraries: [{ name: 'a.jar', path: 'spark-env-libs/other-env/a.jar', containerName: 'landing', type: 'jar' }],
    }));
    const res = await POST(req({}), ctx);
    expect(res.status).toBe(400);
    expect(replace).not.toHaveBeenCalled();
    expect(poolWrites()).toHaveLength(0);
  });
});

describe('publish #5614 — dedicated opt-in', () => {
  it('(b) calls upsertSparkPool exactly once, against envp<id>, tagged with the item id (positive control)', async () => {
    // Breaks if the dedicated path wrote the shared pool (pool !== DEDICATED) or
    // wrote nothing at all (count 0) — the control that (a)'s zero is not vacuous.
    (loadOwnedItem as any).mockResolvedValue(envItem({ requirementsContent: 'numpy==2.0.0', nodeSize: 'Large' }));
    const res = await POST(req({ target: 'dedicated' }), ctx);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(upsertSparkPool).toHaveBeenCalledTimes(1);
    const [pool, spec] = (upsertSparkPool as any).mock.calls[0];
    expect(pool).toBe(DEDICATED);
    expect(pool).toMatch(/^[A-Za-z][A-Za-z0-9]{0,14}$/); // Synapse pool name rule
    expect(spec.tags['loom-spark-environment']).toBe(ENV_ID);
    expect(spec.location).toBe('usgovarizona'); // the workspace's region, never a hard-coded default
    expect(spec.properties.nodeSize).toBe('Large'); // applyCompute defaults on
    expect(body).toMatchObject({ target: 'dedicated', shared: false, poolName: DEDICATED });
    expect(replace.mock.calls[0][0].state.provisioning.sparkEnvironment).toMatchObject({ shared: false, pool: DEDICATED });
  });

  it('refuses (409) to write an envp pool that exists but is not tagged for this item', async () => {
    // Breaks if the ownership tag check were removed: the foreign pool would be PUT.
    (getSparkPool as any).mockImplementation(async (name: string) => (name === DEDICATED
      ? { ...sharedPool(), name: DEDICATED, tags: { 'loom-spark-environment': 'someone-else' } }
      : sharedPool()));
    (loadOwnedItem as any).mockResolvedValue(envItem({}));
    const res = await POST(req({ target: 'dedicated' }), ctx);
    expect(res.status).toBe(409);
    expect(upsertSparkPool).not.toHaveBeenCalled();
  });

  it('rejects an unknown target (400) without touching any pool', async () => {
    // Breaks if any non-'dedicated' string silently fell through to a pool write.
    (loadOwnedItem as any).mockResolvedValue(envItem({}));
    const res = await POST(req({ target: 'shared' }), ctx);
    expect(res.status).toBe(400);
    expect(poolWrites()).toHaveLength(0);
  });
});
