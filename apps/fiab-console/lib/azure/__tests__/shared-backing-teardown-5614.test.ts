/**
 * #5614 - teardown never deletes a SHARED Event Hub or ADX database; a
 * `shared: true` receipt deletes only the item's slice (its consumer groups /
 * its prefixed tables).
 *
 * REAL `teardownWorkspaceBackends` / `teardownItemBackend` and REAL
 * `ensureAutoBinding`; only the Azure clients are fakes.
 *
 * Breaking inputs, per describe block:
 *   (a) shared hub: a teardown that ignores `shared: true` calls
 *       deleteEventHub('loom-ws-abc') -> the `not.toHaveBeenCalled` goes RED;
 *       a teardown that skips the slice leaves deleteConsumerGroup uncalled ->
 *       the exact-calls assertion goes RED.
 *   (b) shared DB names: restoring the monitor-only check calls
 *       deleteKustoDatabase('loomdb_default' | 'loomdb-default' | 'loomdb_finance').
 *   (c) dedicated positive controls: a guard that retains EVERYTHING leaves the
 *       delete fakes uncalled -> RED. These are what keep (a)/(b) honest.
 *   (d) prefix: a drop that ignores the prefix also drops 'other_table'; a blank
 *       prefix that is not refused drops all three tables.
 *   (e) engine: keeping the owned-only stamping rule leaves an `attached`
 *       shared receipt unstamped -> statePatch.provisioning is undefined -> RED.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const deleteEventHub = vi.fn(async (..._a: any[]) => undefined);
const deleteConsumerGroup = vi.fn(async (..._a: any[]) => undefined);
const deleteKustoDatabase = vi.fn(async (..._a: any[]) => undefined);
const executeMgmtCommand = vi.fn(async (..._a: any[]) => ({ columns: [], rows: [] }));
const listTables = vi.fn(async (..._a: any[]) => [] as Array<{ name: string }>);
const liveHubs = new Set<string>();

vi.mock('@/lib/azure/cosmos-client', () => ({ itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }) }));
vi.mock('@/lib/azure/eventhubs-client', () => ({
  eventhubsConfigGate: () => null,
  readEventHubsConfig: () => ({ namespace: 'ns', subscriptionId: 's', resourceGroup: 'rg' }),
  listEventHubsIn: async () => [...liveHubs].map((name) => ({ name })),
  ensureEventHub: async (_c: any, o: { name: string }) => { liveHubs.add(o.name); },
  deleteEventHub: (...a: any[]) => deleteEventHub(...a),
  deleteConsumerGroup: (...a: any[]) => deleteConsumerGroup(...a),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  kustoConfigGate: () => null,
  listTables: (...a: any[]) => listTables(...a),
  executeMgmtCommand: (...a: any[]) => executeMgmtCommand(...a),
  qName: (n: string) => `["${n}"]`,
}));
vi.mock('@/lib/azure/kusto-arm-client', () => ({ deleteKustoDatabase: (...a: any[]) => deleteKustoDatabase(...a) }));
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

import { teardownWorkspaceBackends, isSharedBacking } from '../resource-teardown';
import { sharedWorkspaceEventHubName, eventstreamConsumerGroupSlice } from '../backing-name';
import { ensureAutoBinding, autoBindContextFromItem, type AutoBindProvider } from '../auto-bind';

const H = sharedWorkspaceEventHubName('ws-1');
const CG = (itemId: string, suffix: string) => `${eventstreamConsumerGroupSlice(itemId)}${suffix}`;
const prov = (secondaryIds: Record<string, unknown>) => ({ provisioning: { status: 'created', secondaryIds } });
const mk = (itemType: string, state: Record<string, unknown>, id = 'i1') =>
  ({ id, workspaceId: 'ws-1', itemType, displayName: 'My Item', state });
const cascade = (...items: ReturnType<typeof mk>[]) => teardownWorkspaceBackends(items, 't');
const rows = (o: Awaited<ReturnType<typeof cascade>>, kind: string) =>
  o.flatMap((x) => x.resources).filter((r) => r.kind === kind);

beforeEach(() => {
  vi.clearAllMocks();
  liveHubs.clear();
  delete process.env.LOOM_KUSTO_DEFAULT_DB;
  delete process.env.LOOM_WORKSPACE_MONITOR_DB;
  delete process.env.LOOM_EVENTHUB_NAMESPACE;
});

describe('(a) shared Event Hub: only the item\'s consumer groups are deleted', () => {
  it('shared receipt -> deleteConsumerGroup for exactly i1-asa + i1-dest, deleteEventHub never', async () => {
    const o = await cascade(mk('eventstream', prov({
      shared: true, eventHub: H, eventHubNamespace: 'ns', consumerGroups: [CG('i1', 'asa'), CG('i1', 'dest')],
    })));
    // Breaks if the shared marker is ignored (hub deleted) ...
    expect(deleteEventHub, 'shared hub loom-ws-abc must be retained').not.toHaveBeenCalled();
    // ... and, paired positive, if the slice is not torn down or a CG is dropped/added.
    expect(deleteConsumerGroup.mock.calls).toEqual([[H, CG('i1', 'asa')], [H, CG('i1', 'dest')]]);
    expect(rows(o, 'event-hub').map((r) => r.result)).toEqual(['skipped']);
    expect(rows(o, 'event-hub-consumer-group').map((r) => r.result)).toEqual(['deleted', 'deleted']);
  });

  it('the engine-encoded form (shared:\'true\', JSON-array consumerGroups) is read the same way', async () => {
    await cascade(mk('eventstream', prov({
      shared: 'true', eventHub: H, eventHubNamespace: 'ns', consumerGroups: JSON.stringify([CG('i1', 'asa')]),
    })));
    expect(deleteEventHub).not.toHaveBeenCalled();
    expect(deleteConsumerGroup.mock.calls).toEqual([[H, CG('i1', 'asa')]]);
  });

  it('a receipt naming a different namespace than the configured one deletes nothing', async () => {
    process.env.LOOM_EVENTHUB_NAMESPACE = 'ns-configured';
    const o = await cascade(mk('eventstream', prov({
      shared: true, eventHub: 'loom-ws-abc', eventHubNamespace: 'ns-other', consumerGroups: ['i1-asa'],
    })));
    expect(deleteConsumerGroup).not.toHaveBeenCalled();
    expect(deleteEventHub).not.toHaveBeenCalled();
    // Positive pin: the refusal is reported, not silent.
    expect(rows(o, 'event-hub-consumer-group')[0].error).toMatch(/ns-other.*ns-configured/);
  });
});

describe('(b) known shared ADX databases are retained on a legacy receipt', () => {
  it.each([
    ['loomdb_default', 'loomdb_default'],
    ['loomdb_default', 'loomdb-default'],
    [undefined, 'loomdb_finance'],
  ])('LOOM_KUSTO_DEFAULT_DB=%s, legacy {database:%s} -> deleteKustoDatabase never', async (env, db) => {
    if (env) process.env.LOOM_KUSTO_DEFAULT_DB = env;
    const o = await cascade(mk('kql-database', prov({ database: db })));
    expect(deleteKustoDatabase, `${db} is shared and must be retained`).not.toHaveBeenCalled();
    expect(rows(o, 'adx-database').map((r) => [r.ref, r.result])).toEqual([[db, 'skipped']]);
  });

  it('LOOM_KUSTO_DEFAULT_DB set to a non-loomdb name is retained by env, not by pattern', async () => {
    process.env.LOOM_KUSTO_DEFAULT_DB = 'PlatformDefault';
    await cascade(mk('eventhouse', prov({ database: 'PlatformDefault' })));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    // Paired positive: the same name with the env unset is per-item and deleted.
    delete process.env.LOOM_KUSTO_DEFAULT_DB;
    await cascade(mk('eventhouse', prov({ database: 'PlatformDefault' })));
    expect(deleteKustoDatabase.mock.calls).toEqual([['PlatformDefault']]);
  });

  it('isSharedBacking: an event hub is shared ONLY by the receipt marker, never by name', () => {
    // Breaks if a name pattern (e.g. loom-ws-*) were applied to hubs.
    expect(isSharedBacking('event-hub', 'loom-ws-abc')).toBe(false);
    expect(isSharedBacking('event-hub', 'loom-ws-abc', { shared: true })).toBe(true);
    expect(isSharedBacking('adx-database', 'orders_db')).toBe(false);
    expect(isSharedBacking('adx-database', 'loomdb_finance')).toBe(true);
  });
});

describe('(c) dedicated receipts: what the item created is deleted', () => {
  const CREATED = { sharedObjectsCreated: ['hub:es-my-stream'] };
  it('{shared:false, eventHub:es-my-stream} -> deleteEventHub once, no consumer-group deletes', async () => {
    await cascade(mk('eventstream', { ...CREATED, ...prov({ shared: false, eventHub: 'es-my-stream' }) }));
    expect(deleteEventHub.mock.calls).toEqual([['es-my-stream']]);
    expect(deleteConsumerGroup).not.toHaveBeenCalled();
  });
  it('legacy {eventHub:es-my-stream} (no shared key) -> deleteEventHub once', async () => {
    await cascade(mk('eventstream', { ...CREATED, ...prov({ eventHub: 'es-my-stream' }) }));
    expect(deleteEventHub.mock.calls).toEqual([['es-my-stream']]);
  });
  it('a hub in the receipt that the item does not record creating is retained, and says so', async () => {
    // Breaking input: delete on the receipt alone.
    const o = await cascade(mk('eventstream', prov({ shared: false, eventHub: 'es-my-stream' })));
    expect(deleteEventHub).not.toHaveBeenCalled();
    expect(rows(o, 'event-hub').map((r) => r.result)).toEqual(['skipped']);
  });
  it('{shared:false, database:orders_db} -> deleteKustoDatabase once, no table drops', async () => {
    await cascade(mk('kql-database', prov({ shared: false, database: 'orders_db' })));
    expect(deleteKustoDatabase.mock.calls).toEqual([['orders_db']]);
    expect(executeMgmtCommand).not.toHaveBeenCalled();
  });
  it('{shared:false} on a known shared name is STILL retained (name beats the flag)', async () => {
    await cascade(mk('kql-database', prov({ shared: false, database: 'loomdb_finance' })));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
  });
});

describe('(d) shared ADX receipt: only the item\'s prefixed tables are dropped', () => {
  beforeEach(() => {
    listTables.mockResolvedValue([{ name: 't_ab12_events' }, { name: 't_ab12_alerts' }, { name: 'other_table' }]);
  });
  it('tablePrefix t_ab12_ -> drops t_ab12_events + t_ab12_alerts, keeps other_table, retains the DB', async () => {
    const o = await cascade(mk('kql-database', prov({
      shared: true, database: 'loomdb_finance', tablePrefix: 't_ab12_', folder: 'i1',
    })));
    expect(deleteKustoDatabase, 'shared DB must be retained').not.toHaveBeenCalled();
    expect(executeMgmtCommand.mock.calls).toEqual([
      ['loomdb_finance', '.drop table ["t_ab12_events"] ifexists'],
      ['loomdb_finance', '.drop table ["t_ab12_alerts"] ifexists'],
    ]);
    expect(rows(o, 'adx-table').map((r) => r.result)).toEqual(['deleted', 'deleted']);
  });
  it.each(['', '  ', 't_'])('tablePrefix %j (blank / < 3 chars) -> nothing dropped, refusal reported', async (prefix) => {
    const o = await cascade(mk('kql-database', prov({
      shared: true, database: 'loomdb_finance', tablePrefix: prefix, folder: 'i1',
    })));
    expect(executeMgmtCommand).not.toHaveBeenCalled();
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    // Positive pin: an explicit refusal row exists (deleting the slice code
    // entirely would leave no adx-table row at all).
    expect(rows(o, 'adx-table').map((r) => r.result)).toEqual(['skipped']);
  });
});

describe('(e) auto-bind engine stamps a shared receipt on attached', () => {
  const baseProvider = (receiptIds: AutoBindProvider['receiptIds']): AutoBindProvider => ({
    provider: 'test-shared-hub',
    itemTypes: ['eventstream'],
    backingNameFor: () => ({ name: 'loom-ws-abc', sanitized: true }),
    preflight: async () => ({ ok: true, coords: {} }),
    probe: async () => true, // the shared hub already exists -> attached, never created
    create: async () => { throw new Error('must not create'); },
    stateKeys: (name) => ({ transportHub: name }),
    receiptIds,
  });
  const ctx = () => autoBindContextFromItem({ id: 'i2', workspaceId: 'ws-1', itemType: 'eventstream', displayName: 'Second', state: {} } as any);

  it('shared receipt on attached -> stamped (encoded), and teardown then deletes only i2\'s CGs', async () => {
    const p = baseProvider(() => ({ shared: true, eventHub: H, eventHubNamespace: 'ns', consumerGroups: [CG('i2', 'asa')] }));
    const out: any = await ensureAutoBinding(ctx(), { providers: [p] });
    expect(out.record.via).toBe('attached');
    expect(out.statePatch.provisioning?.secondaryIds).toEqual({
      shared: 'true', eventHub: H, eventHubNamespace: 'ns', consumerGroups: JSON.stringify([CG('i2', 'asa')]),
    });
    await cascade(mk('eventstream', { ...out.statePatch }, 'i2'));
    expect(deleteEventHub).not.toHaveBeenCalled();
    expect(deleteConsumerGroup.mock.calls).toEqual([[H, CG('i2', 'asa')]]);
  });

  it('a FLAT receipt on attached is still NOT stamped (backward compatible)', async () => {
    // Breaks if the engine stamped every receipt on attached: the adopted hub
    // would then carry {eventHub} and the cascade would delete it.
    const p = baseProvider(() => ({ eventHub: 'loom-ws-abc' }));
    const out: any = await ensureAutoBinding(ctx(), { providers: [p] });
    expect(out.record.via).toBe('attached');
    expect(out.statePatch.provisioning).toBeUndefined();
    // Positive pin: the binding itself still happened.
    expect(out.statePatch.transportHub).toBe('loom-ws-abc');
  });
});

describe('(f) item-3 review fold-ins', () => {
  it('$Default in the receipt is never deleted; the sibling CG still is', async () => {
    // Breaks if the $Default skip is removed: deleteConsumerGroup('loom-ws-abc', '$Default').
    const o = await cascade(mk('eventstream', prov({
      shared: true, eventHub: H, eventHubNamespace: 'ns', consumerGroups: ['$Default', CG('i1', 'asa')],
    })));
    expect(deleteConsumerGroup.mock.calls).toEqual([[H, CG('i1', 'asa')]]);
    expect(rows(o, 'event-hub-consumer-group').map((r) => [r.ref, r.result]))
      .toEqual([[`${H}/$Default`, 'skipped'], [`${H}/${CG('i1', 'asa')}`, 'deleted']]);
  });

  it.each(['LoomDB_Finance', 'LOOMDB_DEFAULT', 'loomdb', 'LoomDB'])('shared name %s is matched case-insensitively', async (db) => {
    // Breaks if the lower-casing is dropped (LoomDB_Finance fails /^loomdb_/) or bare loomdb is not listed.
    expect(isSharedBacking('adx-database', db)).toBe(true);
    await cascade(mk('kql-database', prov({ shared: false, database: db })));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
  });

  it('a near-miss of bare loomdb (loomdbx) is NOT shared (paired positive)', async () => {
    await cascade(mk('kql-database', prov({ shared: false, database: 'loomdbx' })));
    expect(deleteKustoDatabase.mock.calls).toEqual([['loomdbx']]);
  });

  it('listTables error during prefixed-table drop -> error row retained, no drop, no throw', async () => {
    // Breaks if the try/catch is removed (the throw escapes to the outer per-item
    // catch, so no adx-table row exists) or a failed list is reported as not_found.
    listTables.mockRejectedValueOnce(new Error('Kusto 503'));
    const o = await cascade(mk('kql-database', prov({
      shared: true, database: 'loomdb_finance', tablePrefix: 't_ab12_', folder: 'i1',
    })));
    expect(executeMgmtCommand).not.toHaveBeenCalled();
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    const t = rows(o, 'adx-table');
    expect(t.map((r) => [r.ref, r.result])).toEqual([['loomdb_finance.t_ab12_*', 'error']]);
    expect(t[0].error).toMatch(/Could not list tables.*Kusto 503.*no table was dropped/);
  });
});
