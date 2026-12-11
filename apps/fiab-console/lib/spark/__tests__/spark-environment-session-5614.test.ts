/**
 * Session-level Spark environments (#5614) — lib/spark/spark-environment-session.ts
 * plus its merge through computeEffectiveSizing.
 *
 * Every load-bearing assertion names the input that breaks it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// A fake Cosmos items container for the PRODUCTION `defaultLoader` (no
// `loadEnvironment` injected). Like Cosmos, `item(id, partitionKey).read()`
// only finds a document inside the named partition; a miss throws code 404.
const cosmos = vi.hoisted(() => {
  const docs: Array<{ id: string; workspaceId: string }> = [];
  const reads: Array<[string, string]> = [];
  const container = {
    item: (id: string, pk: string) => ({
      read: async () => {
        reads.push([id, pk]);
        const resource = docs.find((d) => d.id === id && d.workspaceId === pk);
        if (!resource) throw Object.assign(new Error('Entity with the specified id does not exist'), { code: 404 });
        return { resource };
      },
    }),
  };
  return { docs, reads, container };
});
vi.mock('@/lib/azure/cosmos-client', () => ({ itemsContainer: async () => cosmos.container }));

import {
  dedicatedPoolNameFor,
  mergeSessionConf,
  resolveSessionEnvironment,
  type EnvironmentLoader,
} from '@/lib/spark/spark-environment-session';
import { computeEffectiveSizing } from '@/lib/spark/spark-sizing';
import type { WorkspaceItem } from '@/lib/types/workspace';

const ENV_ID = 'env-11111111';

function envItem(workspaceId: string, receipt: Record<string, unknown> | null = {
  version: 1,
  publishedAt: '2026-12-10T00:00:00Z',
  target: 'session',
  shared: true,
  pool: '',
  sparkConfigProperties: { 'spark.sql.shuffle.partitions': '64', 'spark.executor.memoryOverhead': '1g' },
  requirements: null,
  customLibraries: [{ name: 'a.jar', path: `spark-env-libs/${ENV_ID}/a.jar`, containerName: 'landing', type: 'jar' }],
}): WorkspaceItem {
  return {
    id: ENV_ID, workspaceId, itemType: 'spark-environment', displayName: 'env',
    createdBy: 'x', createdAt: '', updatedAt: '',
    state: receipt ? { provisioning: { sparkEnvironment: receipt } } : {},
  };
}

/** A loader that HONOURS the partition, as Cosmos does. */
function partitionedLoader(docs: WorkspaceItem[]): EnvironmentLoader {
  return async (id, ws) => docs.find((d) => d.id === id && d.workspaceId === ws) ?? null;
}
/** A loader that IGNORES the partition — the route-side workspace check must still refuse. */
function crossPartitionLoader(docs: WorkspaceItem[]): EnvironmentLoader {
  return async (id) => docs.find((d) => d.id === id) ?? null;
}

const notebook = (environmentId?: unknown) => ({
  id: 'nb-1', workspaceId: 'ws-A', state: environmentId === undefined ? {} : { environmentId },
});

let savedLanding: string | undefined;
beforeEach(() => {
  savedLanding = process.env.LOOM_LANDING_URL;
  process.env.LOOM_LANDING_URL = 'https://acct1.dfs.core.windows.net/landing';
});
afterEach(() => {
  if (savedLanding === undefined) delete process.env.LOOM_LANDING_URL;
  else process.env.LOOM_LANDING_URL = savedLanding;
});

describe('resolveSessionEnvironment', () => {
  it('returns the environment\'s sparkConfigProperties keys (and its JAR as spark.jars)', async () => {
    // Breaks if the receipt's conf were not projected (keys absent) or the JAR
    // abfss URL were built from the wrong container/account.
    const r = await resolveSessionEnvironment(notebook(ENV_ID), { loadEnvironment: partitionedLoader([envItem('ws-A')]) });
    expect(r.applied).toBe(true);
    expect(r.conf['spark.sql.shuffle.partitions']).toBe('64');
    expect(r.conf['spark.executor.memoryOverhead']).toBe('1g');
    expect(r.conf['spark.jars']).toMatch(/^abfss:\/\/landing@acct1\.dfs\.core\.(windows\.net|usgovcloudapi\.net)\/spark-env-libs\/env-11111111\/a\.jar$/);
  });

  it('merged sizing conf contains the environment keys', () => {
    // Breaks if computeEffectiveSizing ignored its envConf argument.
    const { sizing } = computeEffectiveSizing(null, {}, { 'spark.sql.shuffle.partitions': '64' });
    expect(sizing.conf).toEqual({ 'spark.sql.shuffle.partitions': '64' });
  });

  it('a caller value overrides the environment value for the same key', () => {
    // Distinct operands ('8' vs '64') so a swapped merge order is visible.
    // Breaks if env were spread AFTER the caller's conf.
    const { sizing, sizingKey } = computeEffectiveSizing(
      { conf: { 'spark.sql.shuffle.partitions': '8' } },
      { 'spark.la.key': 'la' },
      { 'spark.sql.shuffle.partitions': '64', 'spark.env.only': 'e' },
    );
    expect(sizing.conf?.['spark.sql.shuffle.partitions']).toBe('8');
    expect(sizing.conf?.['spark.env.only']).toBe('e'); // env still applies where the caller is silent
    expect(sizing.conf?.['spark.la.key']).toBe('la');
    expect(mergeSessionConf({ k: 'env' }, { k: 'caller' })).toEqual({ k: 'caller' });
    // An environment changes the session fingerprint (no reuse of a blank session).
    expect(sizingKey).not.toBe(computeEffectiveSizing({ conf: { 'spark.sql.shuffle.partitions': '8' } }, { 'spark.la.key': 'la' }).sizingKey);
  });

  it('refuses an environment from a different workspace even when the loader ignores the partition', async () => {
    // Breaks if the explicit `env.workspaceId !== item.workspaceId` check were removed.
    const r = await resolveSessionEnvironment(notebook(ENV_ID), { loadEnvironment: crossPartitionLoader([envItem('ws-B')]) });
    expect(r.applied).toBe(false);
    expect(r.refused).toBe(true);
    expect(r.conf).toEqual({});
    expect(r.reason).toMatch(/different workspace/);
  });

  it('a cross-workspace environment is not found through the partitioned read either', async () => {
    // DISCLOSURE: this case injects a FAKE loader, so the production
    // `defaultLoader` never runs here. It pins only the resolver's handling of
    // a null load (breaks if a null load returned additions or no reason). The
    // production read is pinned by the `defaultLoader` describe block below.
    const r = await resolveSessionEnvironment(notebook(ENV_ID), { loadEnvironment: partitionedLoader([envItem('ws-B')]) });
    expect(r.applied).toBe(false);
    expect(r.conf).toEqual({});
    expect(r.reason).toMatch(/not found in this item's workspace/);
  });

  it('a missing environment yields no additions plus a disclosed reason', async () => {
    // Breaks if a missing environment threw, or returned additions, or said nothing.
    const r = await resolveSessionEnvironment(notebook('env-missing'), { loadEnvironment: partitionedLoader([]) });
    expect(r).toMatchObject({ environmentId: 'env-missing', applied: false, conf: {}, jars: [] });
    expect(r.reason).toContain('env-missing');
  });

  it('an environment that was never published applies nothing and says so', async () => {
    // Breaks if the client-editable DRAFT (top-level sparkProperties) were applied instead of the receipt.
    const draftOnly = { ...envItem('ws-A', null), state: { sparkProperties: { 'spark.draft': 'x' } } };
    const r = await resolveSessionEnvironment(notebook(ENV_ID), { loadEnvironment: partitionedLoader([draftOnly]) });
    expect(r.applied).toBe(false);
    expect(r.conf).toEqual({});
    expect(r.reason).toMatch(/not been published/);
  });

  it('no attached environment → nothing, no loader call', async () => {
    let called = 0;
    const r = await resolveSessionEnvironment(notebook(), { loadEnvironment: async () => { called++; return null; } });
    expect(r).toMatchObject({ environmentId: null, applied: false });
    expect(called).toBe(0);
  });

  it('discloses Python packages that cannot apply as session conf', async () => {
    // Breaks if a .whl / requirements were silently dropped.
    const env = envItem('ws-A', {
      version: 1, target: 'session', shared: true, pool: '', sparkConfigProperties: {},
      requirements: { type: 'pip', content: 'numpy' },
      customLibraries: [{ name: 'b.whl', path: `spark-env-libs/${ENV_ID}/b.whl`, containerName: 'landing', type: 'whl' }],
    });
    const r = await resolveSessionEnvironment(notebook(ENV_ID), { loadEnvironment: partitionedLoader([env]) });
    expect(r.notApplied.join('\n')).toMatch(/b\.whl/);
    expect(r.notApplied.join('\n')).toMatch(/requirements\.txt/);
  });
});

describe('resolveSessionEnvironment — production defaultLoader (mocked Cosmos container)', () => {
  beforeEach(() => { cosmos.docs.length = 0; cosmos.reads.length = 0; });

  it('positive control: an environment in the item\'s own workspace is read and applied', async () => {
    // Breaks if defaultLoader read with the wrong partition key (e.g. the
    // environment id) or swallowed the found resource.
    cosmos.docs.push(envItem('ws-A'));
    const r = await resolveSessionEnvironment(notebook(ENV_ID));
    expect(r.applied).toBe(true);
    expect(r.conf['spark.sql.shuffle.partitions']).toBe('64');
    expect(cosmos.reads).toEqual([[ENV_ID, 'ws-A']]);
  });

  it('an environment stored only in ANOTHER workspace partition is not found (404 → null)', async () => {
    // Breaks if defaultLoader read the partition of anything other than the
    // item's own workspaceId (a read keyed 'ws-B' would find it and the
    // resolver would answer "different workspace" instead), or if a 404 were
    // rethrown (reason would become "could not be read").
    cosmos.docs.push(envItem('ws-B'));
    const r = await resolveSessionEnvironment(notebook(ENV_ID));
    expect(r.applied).toBe(false);
    expect(r.conf).toEqual({});
    expect(r.reason).toMatch(/not found in this item's workspace/);
    expect(cosmos.reads).toEqual([[ENV_ID, 'ws-A']]);
  });
});

describe('dedicatedPoolNameFor', () => {
  it('is deterministic, <= 15 chars, letters/digits, starts with a letter', () => {
    // Breaks if the slice grew past 11 (name > 15 chars) or hyphens survived.
    const n = dedicatedPoolNameFor('7f3a9c2e-51b4-4d8e-9a10-2b6c7d8e9f01');
    expect(n).toBe('envp7f3a9c2e51b');
    expect(n).toMatch(/^[A-Za-z][A-Za-z0-9]{0,14}$/);
    expect(dedicatedPoolNameFor('loom:7f3a9c2e-51b4-4d8e-9a10-2b6c7d8e9f01')).toBe(n);
  });
});
