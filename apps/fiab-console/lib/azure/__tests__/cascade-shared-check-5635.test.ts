/**
 * #5635 - the cascade retains a backing object another SURVIVING item records.
 *
 * REAL `teardownWorkspaceBackends` + REAL `cascadeSharedCheck` /
 * `findOtherItemRecording`; fakes are the Azure client and the Cosmos items
 * container. The fake container evaluates the query's id clauses from the
 * query TEXT and PARAMETERS (it applies `c.id != @self` and the `@excl` list
 * only if the SQL contains them), so deleting a clause from the query changes
 * what the fake returns.
 *
 * Breaking values (each test names the input that turns it red):
 *  - shared: another item records 'dbShared' -> delete must NOT run. RED if the
 *    check is not wired / ignored.
 *  - sole owner: nothing else records 'dbSolo' -> delete MUST run (positive control).
 *  - read failure: the store throws -> no delete; RED if it fails open.
 *  - same item twice: the item records the name as resourceId AND database ->
 *    RED if self is counted as a sharer.
 *  - sibling in same cascade: not a sharer; RED if @excl is dropped.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const deleteKustoDatabase = vi.fn(async (..._a: any[]) => undefined);
vi.mock('@/lib/azure/kusto-arm-client', () => ({ deleteKustoDatabase: (...a: any[]) => deleteKustoDatabase(...a) }));
vi.mock('@/lib/azure/adls-client', () => ({ deletePath: vi.fn() }));
vi.mock('@/lib/azure/synapse-dev-client', () => ({ deleteDedicatedSqlPool: vi.fn(), deletePipeline: vi.fn() }));
vi.mock('@/lib/azure/eventhubs-client', () => ({ deleteEventHub: vi.fn() }));
vi.mock('@/lib/azure/stream-analytics-client', () => ({
  deleteStreamingJob: vi.fn(), getJobTags: vi.fn(async () => null),
  readAsaConfig: () => ({ subscriptionId: 's', resourceGroup: 'rg' }),
}));
vi.mock('@/lib/azure/activator-monitor', () => ({ deleteMonitorActivatorRule: vi.fn(), LOOM_RULE_TAG_ITEM_ID: 'loom-item-id' }));
vi.mock('@/lib/azure/adf-client', () => ({ deletePipeline: vi.fn(), deleteAdfCdc: vi.fn() }));
vi.mock('@/lib/azure/databricks-client', () => ({
  deleteJob: vi.fn(), deleteWarehouse: vi.fn(), permanentDeleteCluster: vi.fn(),
  deleteWorkspaceObject: vi.fn(), deleteRegisteredModel: vi.fn(), deleteServingEndpoint: vi.fn(),
}));
vi.mock('@/lib/azure/synapse-artifacts-client', () => ({ deleteNotebook: vi.fn() }));
vi.mock('@/lib/azure/search-index-client', () => ({ deleteIndex: vi.fn() }));
vi.mock('@/lib/azure/foundry-client', () => ({ deletePromptFlow: vi.fn() }));
vi.mock('@/lib/azure/synapse-sql-client', () => ({ executeQuery: vi.fn(), serverlessTarget: vi.fn() }));

type Doc = { id: string; workspaceId: string; itemType: string; state: any };
let store: Doc[] = [];
let storeFails = false;

vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (q: { query: string; parameters: { name: string; value: any }[] }) => ({
        fetchAll: async () => {
          if (storeFails) throw new Error('cosmos 503 throttled');
          const p = (n: string) => q.parameters.find((x) => x.name === n)?.value;
          const vals: string[] = p('@vals');
          const hit = store.filter((d) => {
            if (q.query.includes('c.id != @self') && d.id === p('@self')) return false;
            if (q.query.includes('NOT ARRAY_CONTAINS(@excl, c.id)') && (p('@excl') as string[]).includes(d.id)) return false;
            const pv = d.state?.provisioning;
            const recs = [pv?.resourceId, ...Object.values(pv?.secondaryIds ?? {})];
            return recs.some((r) => vals.includes(r as string));
          });
          return { resources: hit.slice(0, 1).map(({ id, workspaceId, itemType }) => ({ id, workspaceId, itemType })) };
        },
      }),
    },
  }),
}));

import { teardownWorkspaceBackends } from '../resource-teardown';
import { cascadeSharedCheck } from '../item-teardown-registry';

const kql = (id: string, ws: string, secondaryIds: Record<string, string>, resourceId?: string): Doc => ({
  id, workspaceId: ws, itemType: 'kql-database',
  state: { provisioning: { status: 'created', ...(resourceId ? { resourceId } : {}), secondaryIds } },
});
const run = (items: Doc[]) =>
  teardownWorkspaceBackends(items as any, 't', cascadeSharedCheck(items.map((i) => i.id)));
const rowsOf = (o: Awaited<ReturnType<typeof run>>) => o.flatMap((x) => x.resources);

beforeEach(() => { vi.clearAllMocks(); store = []; storeFails = false; });

describe('cascade sharedCheck (#5635)', () => {
  it('shared: another workspace records the same db -> NOT deleted, receipt names the other item', async () => {
    const a = kql('item-A', 'ws-A', { database: 'dbShared' });
    const b = kql('item-B', 'ws-B', { database: 'dbShared' });
    store = [a, b];
    const rows = rowsOf(await run([a]));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0].result).toBe('skipped');
    expect(rows[0].error).toContain('item-B');
    expect(rows[0].error).not.toContain('item-A');
  });

  it('sole owner (positive control): nothing else records dbSolo -> deleted', async () => {
    const a = kql('item-A', 'ws-A', { database: 'dbSolo' });
    store = [a, kql('item-B', 'ws-B', { database: 'dbOther' })];
    const rows = rowsOf(await run([a]));
    expect(deleteKustoDatabase).toHaveBeenCalledTimes(1);
    expect(deleteKustoDatabase).toHaveBeenCalledWith('dbSolo');
    expect(rows[0].result).toBe('deleted');
  });

  it('store read failure: no delete, honest "could not verify" row flagged unverified', async () => {
    const a = kql('item-A', 'ws-A', { database: 'dbShared' });
    store = [a];
    storeFails = true;
    const rows = rowsOf(await run([a]));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    expect(rows[0].result).toBe('skipped');
    expect(rows[0].unverified).toBe(true);
    expect(rows[0].error).toContain('Could not verify');
    expect(rows[0].error).toContain('cosmos 503');
  });

  it('same item recording the name twice (resourceId + database) is not a sharer', async () => {
    const a = kql('item-A', 'ws-A', { database: 'dbTwice' }, 'dbTwice');
    store = [a];
    const rows = rowsOf(await run([a]));
    expect(deleteKustoDatabase).toHaveBeenCalledTimes(1);
    expect(rows[0].result).toBe('deleted');
  });

  it('sibling deleted in the same cascade is not a sharer; a surviving item still is', async () => {
    const a = kql('item-A', 'ws-A', { database: 'dbSib' });
    const a2 = kql('item-A2', 'ws-A', { database: 'dbSib' });
    store = [a, a2];
    await run([a, a2]);
    expect(deleteKustoDatabase).toHaveBeenCalled();
    deleteKustoDatabase.mockClear();
    store = [a, a2, kql('item-C', 'ws-C', { database: 'dbSib' })];
    const rows = rowsOf(await run([a, a2]));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    expect(rows.every((r) => r.result === 'skipped' && r.error!.includes('item-C'))).toBe(true);
  });
});
