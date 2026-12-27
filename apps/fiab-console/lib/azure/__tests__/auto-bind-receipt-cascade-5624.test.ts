/**
 * #5624 - an object auto-bind CREATES is recorded in the server-owned
 * `state.provisioning` receipt, so the workspace cascade deletes it; an object
 * auto-bind ADOPTS (it already existed) gets no receipt and is never deleted.
 *
 * REAL `ensureAutoBinding` + the REAL provider objects + REAL
 * `teardownWorkspaceBackends`; only the Azure clients are fakes. Each positive
 * test's breaking value is "the receipt was not written" (the delete fake is then
 * never called, so the test goes RED); each negative test's is "an adopted object
 * got a receipt" (the delete fake is then called with the adopted name).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const live = { hubs: new Set<string>(), dbs: new Set<string>(), pipes: new Set<string>(), roots: new Set<string>(), cgs: new Map<string, Set<string>>() };
const deleteEventHub = vi.fn(async (..._a: any[]) => undefined);
const deleteConsumerGroup = vi.fn(async (..._a: any[]) => undefined);
/** #5614 - eventstreams are SHARED by default; the per-item hub is the dedicated opt-in. */
const DEDICATED = { provisioning: { dedicatedEventHub: true } };
// #5614: a KQL item binds the shared WORKSPACE database by default (which teardown retains);
// these cascade cases exercise the per-item path, which only the dedicated opt-in takes.
const DEDICATED_KQL = { provisioning: { dedicatedKqlDatabase: true } };
const deleteKustoDatabase = vi.fn(async (..._a: any[]) => undefined);
const synapseDeletePipeline = vi.fn(async (..._a: any[]) => undefined);
const adfDeletePipeline = vi.fn(async (..._a: any[]) => undefined);
const deletePath = vi.fn(async (..._a: any[]) => undefined);

const nf = () => Object.assign(new Error('404 not found'), { status: 404 });

vi.mock('@/lib/azure/object-claims', () => ({ withObjectClaim: async (_ref: string, work: (held: () => Promise<void>) => Promise<unknown>) => ({ busy: false, value: await work(async () => undefined) }) }));
/** What `recordCreatedObject` saved on the item under test. */
const saved = vi.hoisted(() => ({ id: '', state: {} as Record<string, any> }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: { query: (q: any) => ({ fetchAll: async () => ({ resources: saved.state.sharedObjectsCreated?.includes(q.parameters[0].value) ? [{ id: saved.id, state: saved.state }] : [] }) }) },
    item: (id: string) => ({ read: async () => { saved.id = id; return { resource: { id, state: saved.state } }; } }),
  }),
}));
vi.mock('@/lib/azure/eventhubs-client', () => ({
  eventhubsConfigGate: () => null,
  readEventHubsConfig: () => ({ namespace: 'ns', subscriptionId: 's', resourceGroup: 'rg' }),
  listEventHubsIn: async () => [...live.hubs].map((name) => ({ name })),
  ensureEventHub: async (_c: any, o: { name: string }) => { live.hubs.add(o.name); },
  ensureEventHubReport: async (_c: any, o: { name: string }) => {
    const created = !live.hubs.has(o.name);
    live.hubs.add(o.name);
    return { hub: { name: o.name }, created };
  },
  deleteEventHub: (...a: any[]) => deleteEventHub(...a),
  // #5614 - the shared workspace hub path (ensureSharedHubSlice) + slice teardown.
  EVENT_HUBS_STANDARD_MAX_CONSUMER_GROUPS_PER_HUB: 20,
  SHARED_WORKSPACE_HUB_SPEC: { partitionCount: 4, messageRetentionInDays: 1 },
  EventHubConsumerGroupCapError: class extends Error {},
  isConsumerGroupQuotaFailure: () => false,
  createEventHubIn: async (_c: any, o: { name: string }) => { live.hubs.add(o.name); return { name: o.name }; },
  listConsumerGroupsIn: async (_c: any, hub: string) => [...(live.cgs.get(hub) ?? [])].map((name) => ({ name })),
  createConsumerGroupIn: async (_c: any, hub: string, name: string) => {
    live.cgs.set(hub, new Set([...(live.cgs.get(hub) ?? []), name]));
    return { name };
  },
  deleteConsumerGroup: (...a: any[]) => deleteConsumerGroup(...a),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  saveItemState: async (_i: any, patch: object) => { Object.assign(saved.state, patch); },
  kustoConfigGate: () => null,
  listDatabases: async () => [...live.dbs].map((name) => ({ name })),
  createDatabase: async (name: string) => { live.dbs.add(name); return { provisioningState: 'Succeeded', created: true }; },
}));
vi.mock('@/lib/azure/kusto-arm-client', () => ({ deleteKustoDatabase: (...a: any[]) => deleteKustoDatabase(...a) }));
vi.mock('@/lib/azure/synapse-dev-client', () => ({
  synapseConfigGate: () => null,
  getPipeline: async (n: string) => { if (!live.pipes.has(n)) throw nf(); return { properties: { activities: [] } }; },
  upsertPipeline: async (n: string) => { live.pipes.add(n); },
  deletePipeline: (...a: any[]) => synapseDeletePipeline(...a),
  deleteDedicatedSqlPool: vi.fn(),
}));
vi.mock('@/lib/azure/adf-client', () => ({
  adfConfigGate: () => null,
  resolveFactoryCoords: () => ({ factoryName: 'f1', subscriptionId: 's1', resourceGroup: 'rg1' }),
  getPipeline: async (n: string) => { if (!live.pipes.has(n)) throw nf(); return { properties: { activities: [] } }; },
  upsertPipeline: async (n: string) => { live.pipes.add(n); },
  deletePipeline: (...a: any[]) => adfDeletePipeline(...a),
  deleteAdfCdc: vi.fn(),
}));
vi.mock('@/lib/azure/adls-client', () => ({
  configuredContainerNames: () => ['landing'],
  deletePath: (...a: any[]) => deletePath(...a),
}));
vi.mock('@/lib/azure/lakehouse-abfss', () => ({
  readLakehouseRootOwner: async (_c: string, root: string) => ({ exists: live.roots.has(root), owner: null }),
  stampLakehouseRootOwner: vi.fn(),
  createOwnedLakehouseRoot: async (_c: string, root: string) => { live.roots.add(root); },
}));
vi.mock('@/lib/azure/stream-analytics-client', () => ({
  deleteStreamingJob: vi.fn(), getJobTags: vi.fn(async () => null),
  readAsaConfig: () => { throw new Error('ASA not configured'); },
}));
vi.mock('@/lib/azure/activator-monitor', () => ({ deleteMonitorActivatorRule: vi.fn(), LOOM_RULE_TAG_ITEM_ID: 'loom-item-id' }));
vi.mock('@/lib/azure/databricks-client', () => ({
  deleteJob: vi.fn(), deleteWarehouse: vi.fn(), permanentDeleteCluster: vi.fn(),
  deleteWorkspaceObject: vi.fn(), deleteRegisteredModel: vi.fn(), deleteServingEndpoint: vi.fn(),
}));
vi.mock('@/lib/azure/synapse-artifacts-client', () => ({ deleteNotebook: vi.fn(), synapseArtifactExists: async (_c: string, name: string) => live.pipes.has(name) }));
vi.mock('@/lib/azure/search-index-client', () => ({ deleteIndex: vi.fn() }));
vi.mock('@/lib/azure/foundry-client', () => ({ deletePromptFlow: vi.fn() }));
vi.mock('@/lib/azure/synapse-sql-client', () => ({ executeQuery: vi.fn(), serverlessTarget: vi.fn() }));

import { ensureAutoBinding, autoBindContextFromItem } from '../auto-bind';
import {
  eventstreamAutoBind, adxDatabaseAutoBind, synapsePipelineAutoBind, adfPipelineAutoBind, lakehouseAutoBind,
} from '../auto-bind-providers';
import { teardownWorkspaceBackends } from '../resource-teardown';

const item = (itemType: string, state: Record<string, unknown> = {}, id = 'item-1', displayName = 'Sales') =>
  ({ id, workspaceId: 'ws-1', itemType, displayName, state }) as any;

/** auto-bind the item (persisting the patch in memory exactly as autoBindOnOpen does), then cascade-delete it. */
async function bindThenCascade(it: any, provider: any, slugHint?: string) {
  const out = await ensureAutoBinding(autoBindContextFromItem(it, slugHint), { providers: [provider] });
  if (out.status !== 'bound') throw new Error(`not bound: ${JSON.stringify(out)}`);
  it.state = { ...it.state, ...out.statePatch, ...saved.state };
  await teardownWorkspaceBackends([it], 't');
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  saved.state = {};
  live.hubs.clear(); live.dbs.clear(); live.pipes.clear(); live.roots.clear(); live.cgs.clear();
});

describe('auto-bound items: created object is recorded and cascade-deleted', () => {
  it('eventstream (dedicated opt-in): hub created -> receipt.eventHub -> deleteEventHub(hub)', async () => {
    const out: any = await bindThenCascade(item('eventstream', { ...DEDICATED }), eventstreamAutoBind);
    expect(out.record.via).toBe('created');
    expect(out.statePatch.provisioning.secondaryIds.eventHub).toBe('sales');
    expect(out.statePatch.provisioning.secondaryIds.shared).toBe('false');
    expect(deleteEventHub).toHaveBeenCalledWith('sales');
  });
  it('eventstream (shared default, #5614): slice recorded -> only its consumer group deleted, never the shared hub', async () => {
    const out: any = await bindThenCascade(item('eventstream'), eventstreamAutoBind);
    expect(out.statePatch.provisioning.secondaryIds.shared).toBe('true');
    expect(out.statePatch.provisioning.secondaryIds.eventHub).toBe('loom-ws-ws-1');
    // Breaks if the shared receipt is lost (teardown would then delete the shared hub).
    expect(deleteEventHub).not.toHaveBeenCalled();
    expect(deleteConsumerGroup).toHaveBeenCalledTimes(1);
    expect(deleteConsumerGroup.mock.calls[0][0]).toBe('loom-ws-ws-1');
  });
  it('kql-database: db created -> receipt.database -> deleteKustoDatabase(db)', async () => {
    const out: any = await bindThenCascade(item('kql-database', { ...DEDICATED_KQL }), adxDatabaseAutoBind);
    expect(out.statePatch.provisioning.secondaryIds.database).toBe('Sales');
    expect(deleteKustoDatabase).toHaveBeenCalledWith('Sales');
  });
  it('data-pipeline (synapse): receipt.backend=synapse -> synapse delete, never ADF', async () => {
    const out: any = await bindThenCascade(item('data-pipeline'), synapsePipelineAutoBind);
    expect(out.statePatch.provisioning.secondaryIds).toMatchObject({ pipelineName: 'Sales', backend: 'synapse' });
    expect(synapseDeletePipeline).toHaveBeenCalledWith('Sales');
    expect(adfDeletePipeline).not.toHaveBeenCalled();
  });
  it('data-pipeline (adf): receipt.backend=adf -> ADF delete, never Synapse', async () => {
    const out: any = await bindThenCascade(item('data-pipeline'), adfPipelineAutoBind);
    expect(out.statePatch.provisioning.secondaryIds).toMatchObject({ pipelineName: 'Sales', backend: 'adf', factoryName: 'f1' });
    expect(adfDeletePipeline).toHaveBeenCalledWith('Sales');
    expect(synapseDeletePipeline).not.toHaveBeenCalled();
  });
  it('lakehouse: item root created -> receipt container+rootPath -> deletePath(root/)', async () => {
    const out: any = await bindThenCascade(item('lakehouse'), lakehouseAutoBind);
    expect(out.statePatch.provisioning.secondaryIds).toEqual({ container: 'landing', rootPath: 'lakehouses/Sales--item-1' });
    expect(deletePath).toHaveBeenCalledWith('landing', 'lakehouses/Sales--item-1/', true);
  });
});

describe('auto-bound items: an ADOPTED object gets no receipt and is never deleted', () => {
  it('eventstream (dedicated opt-in): a hub of that name already exists -> refused, nothing recorded or deleted', async () => {
    live.hubs.add('sales');
    const it = item('eventstream', { ...DEDICATED });
    const out: any = await ensureAutoBinding(autoBindContextFromItem(it), { providers: [eventstreamAutoBind] });
    expect(out.status).toBe('unavailable');
    expect(out.statePatch).toBeUndefined();
    await teardownWorkspaceBackends([it], 't');
    expect(deleteEventHub).not.toHaveBeenCalled();
  });
  it('eventstream: a hub named in editable state opens as it is, with no receipt -> not deleted', async () => {
    live.hubs.add('sales');
    const out: any = await bindThenCascade(item('eventstream', { ...DEDICATED, transportHub: 'sales' }), eventstreamAutoBind);
    expect(out.record.via).toBe('existing');
    expect(out.statePatch.provisioning).toBeUndefined();
    expect(deleteEventHub).not.toHaveBeenCalled();
  });
  it('kql-database: a dedicated first create onto a db that already existed is REFUSED (never adopted) -> nothing recorded, nothing deleted', async () => {
    // Breaks on the old attach (via:\'attached\' + a recorded binding to someone else's database).
    live.dbs.add('Sales');
    const it = item('kql-database', { ...DEDICATED_KQL });
    const out: any = await ensureAutoBinding(autoBindContextFromItem(it), { providers: [adxDatabaseAutoBind] });
    expect(out.status).toBe('unavailable');
    expect(out.statePatch).toBeUndefined();
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
  });
  it('synapse pipeline: the name is another object\'s -> the item gets its own suffixed pipeline, and only that is deleted', async () => {
    live.pipes.add('Sales');
    const out: any = await bindThenCascade(item('data-pipeline'), synapsePipelineAutoBind);
    expect(out.record.backingName).toBe('Sales-item1');
    expect(synapseDeletePipeline.mock.calls).toEqual([['Sales-item1']]);
  });
  it('adf pipeline: the name is another object\'s -> the item gets its own suffixed pipeline, and only that is deleted', async () => {
    live.pipes.add('Sales');
    const out: any = await bindThenCascade(item('data-pipeline'), adfPipelineAutoBind);
    expect(out.record.backingName).toBe('Sales-item1');
    expect(adfDeletePipeline.mock.calls).toEqual([['Sales-item1']]);
  });
  it('adf pipeline the item was bound to before -> stays bound, and is not deleted', async () => {
    live.pipes.add('Sales');
    const out: any = await bindThenCascade(item('data-pipeline', { pipelineName: 'Sales' }), adfPipelineAutoBind);
    expect(out.record.backingName).toBe('Sales');
    expect(out.statePatch.provisioning).toBeUndefined(); // a receipt would make the pipeline the item's
    expect(adfDeletePipeline).not.toHaveBeenCalled();
  });
  it('lakehouse: a legacy name-only root (state.lakehouseRoot, not this item\'s id root) -> not deleted', async () => {
    live.roots.add('lakehouses/Sales');
    const out: any = await bindThenCascade(item('lakehouse', { lakehouseRoot: 'lakehouses/Sales' }), lakehouseAutoBind);
    expect(out.statePatch.provisioning).toBeUndefined();
    expect(deletePath).not.toHaveBeenCalled();
  });
  it('a user-edited state.pipelineName pointing at an existing pipeline is adopted, not deleted', async () => {
    live.pipes.add('victim');
    await bindThenCascade(item('data-pipeline', { pipelineName: 'victim' }), synapsePipelineAutoBind);
    expect(synapseDeletePipeline).not.toHaveBeenCalled();
  });
});
