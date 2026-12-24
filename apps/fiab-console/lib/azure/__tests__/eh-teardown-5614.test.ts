/**
 * #5614 - Event Hub teardown: spilled consumer groups, the shared-hub name
 * fail-safe, and the workspace-delete hub cascade.
 *
 * REAL `teardownWorkspaceBackends` / `teardownWorkspaceSharedHubs`; only the
 * Azure clients are fakes.
 *
 * Breaking input per test (assertion-design.md):
 *   (a) spilled CGs: a teardown that ignores the recorded namespace calls
 *       deleteConsumerGroup WITHOUT the spill cfg (3rd arg undefined) -> RED.
 *   (b) unconfigured namespace: a teardown that falls back to main (or trusts
 *       the recorded value) issues a delete -> `not.toHaveBeenCalled` RED.
 *   (c) name fail-safe: removing the `isSharedWorkspaceHubName` check lets a
 *       `shared:false` / receipt-less loom-ws-* hub reach deleteEventHub -> RED.
 *       Positive control: a dedicated hub IS deleted (a guard that retains
 *       everything turns that RED).
 *   (d) workspace cascade: a prefix match (`startsWith(base)`) also deletes
 *       workspace 'abcd' hubs when deleting 'abc' -> the exact-set assertion RED.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const deleteEventHub = vi.fn(async (..._a: any[]) => undefined);
const deleteConsumerGroup = vi.fn(async (..._a: any[]) => undefined);

vi.mock('@/lib/azure/cosmos-client', () => ({ itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }) }));
vi.mock('@/lib/azure/eventhubs-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/azure/eventhubs-client')>()),
  readEventHubsConfig: () => ({ namespace: 'main-ns', subscriptionId: 'sub', resourceGroup: 'rg' }),
  listEventHubsIn: async () => [],
  deleteEventHub: (...a: any[]) => deleteEventHub(...a),
  deleteConsumerGroup: (...a: any[]) => deleteConsumerGroup(...a),
}));
vi.mock('@/lib/azure/kusto-arm-client', () => ({ deleteKustoDatabase: vi.fn() }));
vi.mock('@/lib/azure/adls-client', () => ({ deletePath: vi.fn() }));
vi.mock('@/lib/azure/synapse-dev-client', () => ({ deleteDedicatedSqlPool: vi.fn(), deletePipeline: vi.fn() }));
vi.mock('@/lib/azure/stream-analytics-client', () => ({
  deleteStreamingJob: vi.fn(),
  getJobTags: vi.fn(async () => null),
  readAsaConfig: () => { throw new Error('ASA not configured'); },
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

import { teardownWorkspaceBackends, teardownWorkspaceSharedHubs } from '../resource-teardown';
import { spillNamespacesFromEnv as allocatorSpill } from '../eventhubs-allocator';
import { spillNamespacesFromEnv as localSpill } from '../shared-hub-teardown';
import { sharedWorkspaceEventHubName, eventstreamConsumerGroupSlice } from '../backing-name';

const H = sharedWorkspaceEventHubName('ws-1');
const CG = (itemId: string, suffix: string) => `${eventstreamConsumerGroupSlice(itemId)}${suffix}`;
const prov = (secondaryIds: Record<string, unknown>) => ({ provisioning: { status: 'created', secondaryIds } });
const mk = (state: Record<string, unknown>, displayName = 'My Stream') =>
  ({ id: 'i1', workspaceId: 'ws-1', itemType: 'eventstream', displayName, state });
const cascade = (item: ReturnType<typeof mk>) => teardownWorkspaceBackends([item], 't');
const rows = (o: Awaited<ReturnType<typeof cascade>>, kind: string) =>
  o.flatMap((x) => x.resources).filter((r) => r.kind === kind);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.LOOM_EVENTHUB_NAMESPACE = 'main-ns';
  process.env.LOOM_EVENTHUB_SPILL_NAMESPACES = 'main-ns-spill1, main-ns-spill2';
});

describe('(a) a spilled item deletes its consumer groups in the RECORDED namespace', () => {
  it('receipt namespace main-ns-spill1 -> both CGs deleted with the spill cfg, none in main', async () => {
    const o = await cascade(mk(prov({
      shared: true, eventHub: `${H}-2`, eventHubNamespace: 'main-ns-spill1', consumerGroups: [CG('i1', 'asa'), CG('i1', 'dest')],
    })));
    expect(deleteEventHub, 'a shared spill hub is never deleted').not.toHaveBeenCalled();
    // Breaks if the namespace is ignored: the 3rd arg would be undefined (main).
    expect(deleteConsumerGroup.mock.calls).toEqual([
      [`${H}-2`, CG('i1', 'asa'), { namespace: 'main-ns-spill1', subscriptionId: 'sub', resourceGroup: 'rg' }],
      [`${H}-2`, CG('i1', 'dest'), { namespace: 'main-ns-spill1', subscriptionId: 'sub', resourceGroup: 'rg' }],
    ]);
    expect(rows(o, 'event-hub-consumer-group').map((r) => r.result)).toEqual(['deleted', 'deleted']);
  });

  it('a receipt naming the main namespace keeps the 2-arg call (main namespace, no cfg override)', async () => {
    await cascade(mk(prov({ shared: true, eventHub: H, eventHubNamespace: 'MAIN-NS', consumerGroups: [CG('i1', 'asa')] })));
    expect(deleteConsumerGroup.mock.calls).toEqual([[H, CG('i1', 'asa')]]);
  });

  it('a 404 on a CG is already-gone (not_found); a 500 is reported as an error, not swallowed', async () => {
    deleteConsumerGroup
      .mockRejectedValueOnce(new Error('deleteConsumerGroup failed 404'))
      .mockRejectedValueOnce(new Error('deleteConsumerGroup failed 500'));
    const o = await cascade(mk(prov({
      shared: true, eventHub: H, eventHubNamespace: 'main-ns-spill2', consumerGroups: [CG('i1', 'asa'), CG('i1', 'dest')],
    })));
    const r = rows(o, 'event-hub-consumer-group');
    expect(r.map((x) => x.result)).toEqual(['not_found', 'error']);
    expect(r[1].error).toMatch(/500/);
  });
});

describe('(b) an unconfigured recorded namespace is skipped with a TRUE outcome', () => {
  it('main-ns-gone is neither main nor spill -> skipped, no delete issued', async () => {
    const o = await cascade(mk(prov({
      shared: true, eventHub: 'loom-ws-abc-2', eventHubNamespace: 'main-ns-gone', consumerGroups: ['i1-asa'],
    })));
    expect(deleteConsumerGroup, 'must not fall back to main or trust the recorded value').not.toHaveBeenCalled();
    expect(deleteEventHub).not.toHaveBeenCalled();
    const r = rows(o, 'event-hub-consumer-group');
    expect(r.map((x) => x.result)).toEqual(['skipped']);
    expect(r[0].error).toBe("Namespace 'main-ns-gone' is not configured (configured: main-ns, main-ns-spill1, main-ns-spill2); consumer groups left in place.");
  });

  it('the local spill parser matches the allocator\'s for a messy value (parity pin)', () => {
    const env = { LOOM_EVENTHUB_SPILL_NAMESPACES: ' a ,A,, b ' } as NodeJS.ProcessEnv;
    expect(localSpill(env)).toEqual(['a', 'b']);
    expect(localSpill(env)).toEqual(allocatorSpill(env));
  });
});

describe('(c) name fail-safe: a loom-ws-* hub is never deleted on item delete', () => {
  it.each([
    ['base hub, shared:false', 'loom-ws-abc', { shared: false }],
    ['spill hub, shared:false', 'loom-ws-abc-2', { shared: false }],
    ['sink hub, shared:false', 'loom-ws-abc-out', { shared: false }],
    ['spill hub, shared flag absent', 'loom-ws-abc-3', {}],
    ['base hub, NO receipt at all', 'loom-ws-abc', null],
  ])('%s -> deleteEventHub never; only recorded CGs go', async (_l, hub, extra) => {
    const state = extra === null ? { provisioning: { status: 'created' }, transportHub: hub } : prov({ eventHub: hub, eventHubNamespace: 'main-ns', consumerGroups: ['i1-asa'], ...extra });
    const o = await cascade(mk(extra === null ? { provisioning: { status: 'created', resourceId: hub } } : state));
    expect(deleteEventHub, `${hub} is a shared workspace hub and must be retained`).not.toHaveBeenCalled();
    expect(rows(o, 'event-hub').map((r) => r.result)).toEqual(['skipped']);
  });

  it('positive control: a dedicated hub the item created IS deleted', async () => {
    const o = await cascade(mk({ ...prov({ eventHub: 'es-my-stream' }), sharedObjectsCreated: ['hub:es-my-stream'] }));
    expect(deleteEventHub.mock.calls).toEqual([['es-my-stream']]);
    expect(rows(o, 'event-hub').map((r) => r.result)).toEqual(['deleted']);
  });
});

describe('(d) workspace delete removes exactly that workspace\'s hubs, across namespaces', () => {
  const base = sharedWorkspaceEventHubName('abc');
  const sibling = sharedWorkspaceEventHubName('abcd');
  const fixture: Record<string, string[]> = {
    'main-ns': [base, `${base}-out`, `${sibling}`, `${sibling}-2`, 'es-my-stream', 'loom-ws-other'],
    'main-ns-spill1': [`${base}-2`, `${base}-2-out`, `${sibling}-2`, `${base}-1`, `${base}-02`],
    'main-ns-spill2': [`${sibling}-out`],
  };
  const mkDeps = () => {
    const deleted: string[] = [];
    return {
      deleted,
      deps: {
        listHubs: async (cfg: { namespace: string }) => (fixture[cfg.namespace] ?? []).map((name) => ({ name })),
        deleteHub: async (cfg: { namespace: string }, name: string) => { deleted.push(`${cfg.namespace}/${name}`); },
      },
    };
  };

  it('workspace "abc" deletes its base/-N/-out hubs in main and spill1 and NOT workspace "abcd"\'s', async () => {
    expect(base).toBe('loom-ws-abc');
    expect(sibling).toBe('loom-ws-abcd');
    const { deleted, deps } = mkDeps();
    const out = await teardownWorkspaceSharedHubs('abc', deps);
    // Exact set: a startsWith(base) matcher would also include loom-ws-abcd*, loom-ws-abc-1, loom-ws-abc-02.
    expect(deleted.sort()).toEqual([
      'main-ns-spill1/loom-ws-abc-2',
      'main-ns-spill1/loom-ws-abc-2-out',
      'main-ns/loom-ws-abc',
      'main-ns/loom-ws-abc-out',
    ].sort());
    expect(out.every((r) => r.result === 'deleted')).toBe(true);
  });

  it('workspace "abcd" removes its own hubs, not "abc"\'s', async () => {
    const { deleted, deps } = mkDeps();
    await teardownWorkspaceSharedHubs('abcd', deps);
    expect(deleted.sort()).toEqual([
      'main-ns-spill1/loom-ws-abcd-2',
      'main-ns-spill2/loom-ws-abcd-out',
      'main-ns/loom-ws-abcd',
      'main-ns/loom-ws-abcd-2',
    ].sort());
  });

  it('a hash-suffixed id derives its hubs from sharedWorkspaceEventHubName, and a 404 is not_found', async () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const hub = sharedWorkspaceEventHubName(id);
    const out = await teardownWorkspaceSharedHubs(id, {
      listHubs: async (cfg) => (cfg.namespace === 'main-ns' ? [{ name: hub }, { name: 'loom-ws-abc' }] : []),
      deleteHub: async () => { throw new Error('delete failed 404'); },
    });
    expect(out.map((r) => [r.ref, r.result])).toEqual([[`main-ns/${hub}`, 'not_found']]);
  });

  it('a list failure is reported as an error row and other namespaces are still processed', async () => {
    const { deleted, deps } = mkDeps();
    const out = await teardownWorkspaceSharedHubs('abc', {
      ...deps,
      listHubs: async (cfg) => { if (cfg.namespace === 'main-ns') throw new Error('boom 503'); return deps.listHubs(cfg); },
    });
    expect(out.find((r) => r.result === 'error')?.error).toMatch(/main-ns.*503/);
    expect(deleted.sort()).toEqual(['main-ns-spill1/loom-ws-abc-2', 'main-ns-spill1/loom-ws-abc-2-out']);
  });
});

describe("(e) item teardown deletes only the item's own consumer groups on its own workspace's hub", () => {
  it("a receipt naming ANOTHER workspace's hub issues no delete and says so", async () => {
    // Breaking input: ws-2's shared hub on an item of ws-1. Removing the
    // sharedWorkspaceHubOrdinal(hub, item.workspaceId) check turns not.toHaveBeenCalled RED.
    const other = sharedWorkspaceEventHubName('ws-2');
    expect(other).not.toBe(H);
    const o = await cascade(mk(prov({ shared: true, eventHub: other, eventHubNamespace: 'main-ns', consumerGroups: [CG('i1', 'asa')] })));
    expect(deleteConsumerGroup).not.toHaveBeenCalled();
    expect(deleteEventHub).not.toHaveBeenCalled();
    const r = rows(o, 'event-hub-consumer-group');
    expect(r.map((x) => x.result)).toEqual(['skipped']);
    expect(r[0].error).toBe(`Event Hub '${other}' is not one of this item's own workspace's shared hubs; consumer groups left in place.`);
  });

  it("another item's consumer group on the item's own hub is left in place; its own is deleted", async () => {
    // Breaking input: CG('i2','asa') in item i1's receipt. Removing the slice check deletes it -> RED.
    const mine = CG('i1', 'asa');
    const theirs = CG('i2', 'asa');
    expect(theirs.startsWith(eventstreamConsumerGroupSlice('i1'))).toBe(false);
    const o = await cascade(mk(prov({ shared: true, eventHub: H, eventHubNamespace: 'main-ns', consumerGroups: [theirs, mine] })));
    expect(deleteConsumerGroup.mock.calls).toEqual([[H, mine]]);
    const r = rows(o, 'event-hub-consumer-group');
    expect(r.map((x) => [x.ref, x.result])).toEqual([[`${H}/${theirs}`, 'skipped'], [`${H}/${mine}`, 'deleted']]);
    expect(r[0].error).toBe(`Consumer group '${theirs}' does not belong to this item; left in place.`);
  });
});
