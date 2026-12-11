/**
 * #5622 - teardown never deletes a SHARED object in ANY mode (cascade included).
 *
 * REAL `teardownWorkspaceBackends` (the cascade entry, non-recordedOnly); only
 * the Azure clients are fakes. Each NEGATIVE test's breaking value is "the
 * shared object was deleted": it goes RED if its guard is re-conditioned on
 * `recordedOnly` (the pre-fix shape). Each is paired with a POSITIVE control - a
 * per-item object in the same cascade mode IS deleted - so removing the delete
 * path altogether cannot satisfy the negative.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const deletePath = vi.fn(async (..._a: any[]) => undefined);
const deleteDedicatedSqlPool = vi.fn(async (..._a: any[]) => undefined);
const deleteKustoDatabase = vi.fn(async (..._a: any[]) => undefined);
const deleteUcCatalog = vi.fn(async (..._a: any[]) => undefined);

vi.mock('@/lib/azure/adls-client', () => ({ deletePath: (...a: any[]) => deletePath(...a) }));
vi.mock('@/lib/azure/synapse-dev-client', () => ({
  deleteDedicatedSqlPool: (...a: any[]) => deleteDedicatedSqlPool(...a),
  deletePipeline: vi.fn(),
}));
vi.mock('@/lib/azure/kusto-arm-client', () => ({ deleteKustoDatabase: (...a: any[]) => deleteKustoDatabase(...a) }));
vi.mock('@/lib/azure/eventhubs-client', () => ({ deleteEventHub: vi.fn() }));
vi.mock('@/lib/azure/stream-analytics-client', () => ({
  deleteStreamingJob: vi.fn(),
  getJobTags: vi.fn(async () => null),
  readAsaConfig: () => ({ subscriptionId: 's', resourceGroup: 'rg' }),
}));
vi.mock('@/lib/azure/activator-monitor', () => ({ deleteMonitorActivatorRule: vi.fn() }));
vi.mock('@/lib/azure/adf-client', () => ({ deletePipeline: vi.fn(), deleteAdfCdc: vi.fn(async () => undefined) }));
vi.mock('@/lib/azure/databricks-client', () => ({
  deleteUcCatalog: (...a: any[]) => deleteUcCatalog(...a), deleteJob: vi.fn(), deleteWarehouse: vi.fn(), permanentDeleteCluster: vi.fn(),
  deleteWorkspaceObject: vi.fn(), deleteRegisteredModel: vi.fn(), deleteServingEndpoint: vi.fn(),
}));
vi.mock('@/lib/azure/synapse-artifacts-client', () => ({ deleteNotebook: vi.fn() }));
vi.mock('@/lib/azure/search-index-client', () => ({ deleteIndex: vi.fn() }));
vi.mock('@/lib/azure/foundry-client', () => ({ deletePromptFlow: vi.fn() }));
vi.mock('@/lib/azure/synapse-sql-client', () => ({ executeQuery: vi.fn(), serverlessTarget: vi.fn() }));

import { teardownWorkspaceBackends } from '../resource-teardown';

const prov = (secondaryIds: Record<string, string>, resourceId?: string) => ({
  provisioning: { status: 'created', ...(resourceId ? { resourceId } : {}), secondaryIds },
});
const it1 = (itemType: string, state: Record<string, unknown> | null, id = 'item-1', displayName = 'My Item') =>
  ({ id, workspaceId: 'ws-1', itemType, displayName, state });
const cascade = (...items: ReturnType<typeof it1>[]) => teardownWorkspaceBackends(items, 't');
const rows = (o: Awaited<ReturnType<typeof cascade>>, kind: string) =>
  o.flatMap((x) => x.resources).filter((r) => r.kind === kind);

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.LOOM_SYNAPSE_DEDICATED_POOL;
  delete process.env.LOOM_WORKSPACE_MONITOR_DB;
});

const SHARED = 'loomdb_workspace_monitor';

describe('cascade mode: the shared monitor ADX database is never deleted', () => {
  it('workspace-monitor item on the shared db: skipped, deleteKustoDatabase NOT called', async () => {
    const o = await cascade(it1('workspace-monitor', prov({ database: SHARED }, SHARED)));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    expect(rows(o, 'adx-database')[0].result).toBe('skipped');
  });
  it('workspace-monitor with a per-item db IS deleted (positive control)', async () => {
    // Non-`loomdb_` name on purpose: `loomdb_*` is retained by the #5614 per-DLZ
    // fail-safe, so a `loomdb_` fixture here could never reach the delete path.
    // Breaks if the delete path is removed or the guard over-matches `item_x_db`.
    await cascade(it1('workspace-monitor', prov({ database: 'item_x_db' }, 'item_x_db')));
    expect(deleteKustoDatabase.mock.calls).toEqual([['item_x_db']]);
  });
  it.each(['kql-database', 'eventhouse'])('%s on the shared db: skipped, deleteKustoDatabase NOT called', async (t) => {
    const o = await cascade(it1(t, prov({ database: SHARED })));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    expect(rows(o, 'adx-database')[0].result).toBe('skipped');
  });
  it('kql-database with a per-item db IS deleted (positive control)', async () => {
    await cascade(it1('kql-database', prov({ database: 'mydb' })));
    expect(deleteKustoDatabase.mock.calls).toEqual([['mydb']]);
  });
  it('the guard follows LOOM_WORKSPACE_MONITOR_DB: a renamed shared db is protected; the old default stays protected by the per-DLZ fail-safe', async () => {
    process.env.LOOM_WORKSPACE_MONITOR_DB = 'custom_monitor';
    // `custom_monitor` does not match `^loomdb_`, so ONLY the env lookup protects
    // it. Breaks if resource-teardown.ts stops reading LOOM_WORKSPACE_MONITOR_DB.
    await cascade(it1('workspace-monitor', prov({ database: 'custom_monitor' })));
    expect(
      deleteKustoDatabase.mock.calls,
      'custom_monitor deleted: the guard no longer follows LOOM_WORKSPACE_MONITOR_DB',
    ).toEqual([]);
    // Positive control under the same env: a non-loomdb per-item kql db IS deleted.
    // Breaks if the guard over-matches `item_kql_db` or the delete path is gone.
    await cascade(it1('kql-database', prov({ database: 'item_kql_db' })));
    expect(deleteKustoDatabase.mock.calls, 'per-item item_kql_db was not deleted').toEqual([['item_kql_db']]);
    // The old default name is no longer the monitor db, but it matches
    // `^loomdb_[a-z0-9_]+$`, so the #5614 per-DLZ fail-safe retains it.
    // Breaks if that pattern is removed or narrowed to exclude it.
    deleteKustoDatabase.mockClear();
    await cascade(it1('kql-database', prov({ database: SHARED })));
    expect(
      deleteKustoDatabase.mock.calls,
      '#5614: loomdb_workspace_monitor must be retained by the per-DLZ ^loomdb_[a-z0-9_]+$ fail-safe',
    ).toEqual([]);
  });
  it('a whole cascade: shared monitor db retained while a sibling kql db is deleted', async () => {
    await cascade(
      it1('workspace-monitor', prov({ database: SHARED }), 'a'),
      it1('kql-database', prov({ database: 'sibling' }), 'b'),
    );
    expect(deleteKustoDatabase.mock.calls).toEqual([['sibling']]);
  });
});

describe('cascade mode: shared lakehouse roots are never deleted', () => {
  it('a recorded 1-segment root (a shared top-level folder) is retained', async () => {
    const o = await cascade(it1('lakehouse', prov({ container: 'silver', rootPath: 'lakehouses' })));
    expect(deletePath).not.toHaveBeenCalled();
    expect(rows(o, 'adls-path')[0].result).toBe('skipped');
  });
  it('a recorded 2-segment root IS deleted (positive control)', async () => {
    await cascade(it1('lakehouse', prov({ container: 'silver', rootPath: 'lakehouses/sales' })));
    expect(deletePath.mock.calls).toEqual([['silver', 'lakehouses/sales/', true]]);
  });
  it('no recorded root: the derived lakehouses/<name> path is NOT deleted (#5624; was "still deletes")', async () => {
    await cascade(it1('lakehouse', prov({ container: 'silver' }), 'i', 'Sales Lake'));
    expect(deletePath).not.toHaveBeenCalled();
  });
});

describe('cascade mode: the shared dedicated SQL pool is never deleted', () => {
  it('shared pool env unset: pool retained (cannot tell it from a per-item pool)', async () => {
    const o = await cascade(it1('warehouse', prov({ database: 'pool_x' })));
    expect(deleteDedicatedSqlPool).not.toHaveBeenCalled();
    expect(rows(o, 'synapse-dedicated-sql-pool')[0].result).toBe('skipped');
  });
  it('shared pool env set: the shared pool is retained, a different per-item pool IS deleted (positive control)', async () => {
    process.env.LOOM_SYNAPSE_DEDICATED_POOL = 'sharedpool';
    await cascade(it1('warehouse', prov({ database: 'sharedpool' })));
    expect(deleteDedicatedSqlPool).not.toHaveBeenCalled();
    await cascade(it1('warehouse', prov({ database: 'peritem' })));
    expect(deleteDedicatedSqlPool.mock.calls).toEqual([['peritem']]);
  });
});

describe('cascade mode: shared MLV top-level folders are never deleted', () => {
  it('a 1-segment Delta path is retained', async () => {
    const o = await cascade(it1('materialized-lake-view', prov({ deltaUrl: 'abfss://gold@acct.dfs.core.windows.net/shared' })));
    expect(deletePath).not.toHaveBeenCalled();
    expect(rows(o, 'adls-path')[0].result).toBe('skipped');
  });
  it('a 2-segment Delta path IS deleted (positive control)', async () => {
    await cascade(it1('materialized-lake-view', prov({ deltaUrl: 'abfss://gold@acct.dfs.core.windows.net/mlv/v1' })));
    expect(deletePath.mock.calls).toEqual([['gold', 'mlv/v1/', true]]);
  });
});

describe('cascade mode: a MOUNTED Unity Catalog is never force-dropped (review of #5623)', () => {
  it('mirrored-databricks: deleteUcCatalog is NOT called and the row is skipped', async () => {
    const o = await cascade(it1('mirrored-databricks', prov({ catalogName: 'customer_src' }, 'customer_src')));
    expect(deleteUcCatalog).not.toHaveBeenCalled();
    const r = rows(o, 'databricks-uc-catalog');
    expect(r.map((x) => x.result)).toEqual(['skipped']);
    expect(r[0].error).toContain('mounted');
  });
  it('same cascade: nothing external is deleted, while a Loom-owned per-item kql db beside it IS (the mount provisioner creates no other Loom-owned artefact)', async () => {
    await cascade(
      it1('mirrored-databricks', prov({ catalogName: 'customer_src' }, 'customer_src'), 'a'),
      it1('kql-database', prov({ database: 'owned_db' }), 'b'),
    );
    expect(deleteUcCatalog).not.toHaveBeenCalled();
    expect(deleteKustoDatabase.mock.calls).toEqual([['owned_db']]);
  });
});

describe('cascade mode: shared pool compare is case-insensitive (Synapse pool names are)', () => {
  it('SharedPool recorded vs sharedpool env: retained', async () => {
    process.env.LOOM_SYNAPSE_DEDICATED_POOL = 'sharedpool';
    const o = await cascade(it1('warehouse', prov({ database: 'SharedPool' })));
    expect(deleteDedicatedSqlPool).not.toHaveBeenCalled();
    expect(rows(o, 'synapse-dedicated-sql-pool')[0].result).toBe('skipped');
  });
  it('a different name (SharedPool2) is still deleted (positive control)', async () => {
    process.env.LOOM_SYNAPSE_DEDICATED_POOL = 'sharedpool';
    await cascade(it1('warehouse', prov({ database: 'SharedPool2' })));
    expect(deleteDedicatedSqlPool.mock.calls).toEqual([['SharedPool2']]);
  });
});
