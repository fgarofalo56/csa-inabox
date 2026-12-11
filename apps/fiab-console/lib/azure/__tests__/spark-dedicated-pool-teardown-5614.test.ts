/**
 * #5614 - deleting a spark-environment deletes ONLY the dedicated pool its own
 * publish created (`envp<11 id chars>`, tagged loom-spark-environment=<item id>,
 * recorded in state.provisioning.sparkEnvironment with shared:false), never a
 * shared pool.
 *
 * REAL `teardownWorkspaceBackends` / `teardownItemBackend`, REAL
 * `dedicatedPoolNameFor`; only the Synapse ARM client is a fake.
 *
 * Breaking inputs, per test:
 *   (1) positive control: a teardown with no spark-environment case (or one
 *       that retains everything) leaves deleteSparkPool uncalled -> RED.
 *   (2) tag: a teardown that skips the GET-tag check deletes 'envpabc123def45'
 *       whose tag is another id / absent -> the 0-delete assertion goes RED.
 *   (3) shared names: a teardown without the shared-name / derivation guard
 *       calls deleteSparkPool('loompool') etc. (the fake pool even carries a
 *       matching tag, so ONLY the name guards can stop it) -> RED.
 *   (4) no receipt: a teardown that falls back to dedicatedPoolNameFor(id)
 *       or to the user-editable top-level `publishedToPool` calls getSparkPool
 *       -> the no-Synapse-call assertion goes RED.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const ITEM_ID = 'abc123-def456-7890';
const POOL = 'envpabc123def45'; // dedicatedPoolNameFor(ITEM_ID): first 11 alphanumerics

const pools = new Map<string, { tags?: Record<string, string> }>();
const getSparkPool = vi.fn(async (name: string) => {
  const p = pools.get(name);
  if (!p) throw Object.assign(new Error(`getSparkPool(${name}) failed 404: {}`), { status: 404 });
  return { name, location: 'eastus', properties: {}, ...p };
});
const deleteSparkPool = vi.fn(async (..._a: any[]) => undefined);

vi.mock('@/lib/azure/synapse-dev-client', () => ({
  getSparkPool: (n: string) => getSparkPool(n),
  deleteSparkPool: (...a: any[]) => deleteSparkPool(...a),
  upsertSparkPool: vi.fn(),
  deleteDedicatedSqlPool: vi.fn(),
  deletePipeline: vi.fn(),
}));

import { teardownWorkspaceBackends, teardownItemBackend, isSharedSparkPool } from '../resource-teardown';
import { dedicatedPoolNameFor } from '@/lib/spark/spark-environment-session';

const envItem = (state: Record<string, unknown>, id = ITEM_ID) =>
  ({ id, workspaceId: 'ws-1', itemType: 'spark-environment', displayName: 'Env', state });
const receipt = (over: Record<string, unknown> = {}) => ({
  provisioning: {
    sparkEnvironment: {
      version: 1, publishedAt: 'x', target: 'dedicated', shared: false, pool: POOL,
      sparkConfigProperties: {}, requirements: null, customLibraries: [], ...over,
    },
  },
});
const run = async (state: Record<string, unknown>, id = ITEM_ID) =>
  (await teardownWorkspaceBackends([envItem(state, id)], 't'))[0].resources;

beforeEach(() => {
  vi.clearAllMocks();
  pools.clear();
  for (const v of ['LOOM_SYNAPSE_SPARK_POOL', 'LOOM_SPARK_POOL', 'LOOM_DEFAULT_SPARK_POOL', 'LOOM_OPEN_MIRROR_POOL']) delete process.env[v];
});

describe('fixture arithmetic', () => {
  it('POOL is the real derivation for ITEM_ID (else every test below aims at the wrong name)', () => {
    expect(dedicatedPoolNameFor(ITEM_ID)).toBe(POOL);
  });
});

describe('(1) positive control: own, correctly tagged dedicated pool is deleted', () => {
  it('dedicated receipt + pool tagged with this id -> deleteSparkPool(envpabc123def45) once', async () => {
    pools.set(POOL, { tags: { 'loom-spark-environment': ITEM_ID } });
    const res = await run(receipt());
    expect(deleteSparkPool.mock.calls).toEqual([[POOL]]);
    expect(res.map((r) => [r.kind, r.ref, r.result])).toEqual([['synapse-spark-pool', POOL, 'deleted']]);
  });

  it('recorded-only (item delete route) with a clean sharedCheck also deletes it', async () => {
    pools.set(POOL, { tags: { 'loom-spark-environment': ITEM_ID } });
    const sharedCheck = vi.fn(async () => null);
    const o = await teardownItemBackend(envItem(receipt()), 't', { recordedOnly: true, sharedCheck });
    expect(sharedCheck.mock.calls).toEqual([[ITEM_ID, [POOL]]]);
    expect(deleteSparkPool.mock.calls).toEqual([[POOL]]);
    expect(o.resources[0].result).toBe('deleted');
  });

  it('pool already gone (GET 404) -> not_found, no delete', async () => {
    const res = await run(receipt());
    expect(deleteSparkPool).not.toHaveBeenCalled();
    expect(res.map((r) => r.result)).toEqual(['not_found']);
  });
});

describe('(2) tag missing or mismatched -> retained', () => {
  it.each([
    ['another id', { 'loom-spark-environment': 'other-item' }, /'other-item'/],
    ['no tag', {}, /absent/],
    ['no tags object', undefined, /absent/],
  ])('%s -> 0 deletes, skipped row names the tag seen', async (_l, tags, reason) => {
    pools.set(POOL, { tags: tags as any });
    const res = await run(receipt());
    expect(getSparkPool.mock.calls).toEqual([[POOL]]);
    expect(deleteSparkPool).not.toHaveBeenCalled();
    expect(res.map((r) => r.result)).toEqual(['skipped']);
    expect(res[0].error).toMatch(reason);
  });

  it('GET fails with a non-404 -> error "could not verify", 0 deletes', async () => {
    getSparkPool.mockRejectedValueOnce(Object.assign(new Error('getSparkPool failed 403: denied'), { status: 403 }));
    const res = await run(receipt());
    expect(deleteSparkPool).not.toHaveBeenCalled();
    expect(res[0].result).toBe('error');
    expect(res[0].error).toMatch(/Could not verify ownership/);
  });
});

describe('(3) shared or foreign pool names in a forged receipt -> 0 deletes', () => {
  it.each(['loompool', 'loompool2', 'LoomETL', 'loombatch'])('literal shared pool %s', async (name) => {
    // Tagged with THIS id so the tag check alone would pass: only the name guard stops it.
    pools.set(name, { tags: { 'loom-spark-environment': ITEM_ID } });
    const res = await run(receipt({ pool: name }));
    expect(deleteSparkPool, `${name} is shared`).not.toHaveBeenCalled();
    expect(getSparkPool).not.toHaveBeenCalled();
    expect(res.map((r) => r.result)).toEqual(['skipped']);
  });

  it.each(['LOOM_SYNAPSE_SPARK_POOL', 'LOOM_SPARK_POOL', 'LOOM_DEFAULT_SPARK_POOL', 'LOOM_OPEN_MIRROR_POOL'])(
    'env-named shared pool (%s=custompool) -> retained', async (v) => {
      process.env[v] = 'custompool';
      expect(isSharedSparkPool('CustomPool')).toBe(true);
      delete process.env[v];
      // Paired positive: the same name is not shared when no env names it.
      expect(isSharedSparkPool('custompool')).toBe(false);
    });

  it('env-named pool equal to the derivation is still retained (shared beats derivation)', async () => {
    process.env.LOOM_SYNAPSE_SPARK_POOL = POOL;
    pools.set(POOL, { tags: { 'loom-spark-environment': ITEM_ID } });
    await run(receipt());
    expect(deleteSparkPool).not.toHaveBeenCalled();
  });

  it("another environment's envp name (tag points at us) -> retained by derivation check", async () => {
    pools.set('envpzzz999yyy88', { tags: { 'loom-spark-environment': ITEM_ID } });
    const res = await run(receipt({ pool: 'envpzzz999yyy88' }));
    expect(deleteSparkPool).not.toHaveBeenCalled();
    expect(res[0].error).toMatch(/not this environment's derived/);
  });

  it.each([
    ['shared:true (session level)', { shared: true, target: 'session' }],
    ['shared:false but target session', { target: 'session' }],
  ])('%s -> retained', async (_l, over) => {
    pools.set(POOL, { tags: { 'loom-spark-environment': ITEM_ID } });
    await run(receipt(over));
    expect(deleteSparkPool).not.toHaveBeenCalled();
    expect(getSparkPool).not.toHaveBeenCalled();
  });
});

describe('(4) no receipt / legacy receipt -> 0 deletes, no Synapse calls', () => {
  it.each([
    ['no state', {}],
    ['only top-level publishedToPool (user-editable)', { publishedToPool: POOL, publishTarget: 'dedicated' }],
    ['provisioning without sparkEnvironment', { provisioning: { status: 'created' } }],
    ['legacy receipt (no shared key)', { provisioning: { sparkEnvironment: { target: 'dedicated', pool: POOL } } }],
  ])('%s', async (_l, state) => {
    pools.set(POOL, { tags: { 'loom-spark-environment': ITEM_ID } });
    const res = await run(state);
    expect(getSparkPool).not.toHaveBeenCalled();
    expect(deleteSparkPool).not.toHaveBeenCalled();
    // Positive pin: a classified retained row is reported, not silence.
    expect(res.map((r) => [r.kind, r.result])).toEqual([['synapse-spark-pool', 'skipped']]);
  });
});
