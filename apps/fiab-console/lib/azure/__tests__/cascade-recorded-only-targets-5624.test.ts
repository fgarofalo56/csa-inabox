/**
 * #5624 - the CASCADE (non-recordedOnly) deletes only what provisioning
 * RECORDED in the server-owned `state.provisioning` receipt. Never a name
 * derived from the display name, never a user-editable top-level state key.
 *
 * REAL `teardownWorkspaceBackends`; only the Azure clients are fakes. Each
 * NEGATIVE test's breaking value is "the delete fake was called with the derived
 * or user-edited target" and goes RED if that fallback is restored. Each is
 * paired with a POSITIVE control: the RECORDED target IS deleted, so removing
 * the delete path altogether cannot satisfy the negative.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const deletePath = vi.fn(async (..._a: any[]) => undefined);
const deleteKustoDatabase = vi.fn(async (..._a: any[]) => undefined);
const deleteEventHub = vi.fn(async (..._a: any[]) => undefined);
const deleteMonitorActivatorRule = vi.fn(async (..._a: any[]) => undefined);
const synapseDeletePipeline = vi.fn(async (..._a: any[]) => undefined);
const adfDeletePipeline = vi.fn(async (..._a: any[]) => undefined);
const deleteAdfCdc = vi.fn(async (..._a: any[]) => undefined);
const deleteWarehouse = vi.fn(async (..._a: any[]) => undefined);
const permanentDeleteCluster = vi.fn(async (..._a: any[]) => undefined);
const deleteWorkspaceObject = vi.fn(async (..._a: any[]) => undefined);
const deleteRegisteredModel = vi.fn(async (..._a: any[]) => undefined);
const deleteServingEndpoint = vi.fn(async (..._a: any[]) => undefined);
const deleteIndex = vi.fn(async (..._a: any[]) => undefined);
const synapseDeleteNotebook = vi.fn(async (..._a: any[]) => undefined);

vi.mock('@/lib/azure/cosmos-client', () => ({ itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }) }));
vi.mock('@/lib/azure/adls-client', () => ({ deletePath: (...a: any[]) => deletePath(...a) }));
vi.mock('@/lib/azure/synapse-dev-client', () => ({
  deleteDedicatedSqlPool: vi.fn(),
  deletePipeline: (...a: any[]) => synapseDeletePipeline(...a),
}));
vi.mock('@/lib/azure/kusto-arm-client', () => ({ deleteKustoDatabase: (...a: any[]) => deleteKustoDatabase(...a) }));
vi.mock('@/lib/azure/eventhubs-client', () => ({ deleteEventHub: (...a: any[]) => deleteEventHub(...a) }));
vi.mock('@/lib/azure/stream-analytics-client', () => ({
  deleteStreamingJob: vi.fn(),
  getJobTags: vi.fn(async () => null),
  readAsaConfig: () => { throw new Error('ASA not configured'); },
}));
vi.mock('@/lib/azure/activator-monitor', () => ({
  deleteMonitorActivatorRule: (...a: any[]) => deleteMonitorActivatorRule(...a),
  LOOM_RULE_TAG_ITEM_ID: 'loom-item-id',
}));
let liveRules: Array<{ name: string; tags?: Record<string, string> }> = [];
vi.mock('@/lib/azure/monitor-client', () => ({ listScheduledQueryRules: async () => liveRules }));
vi.mock('@/lib/azure/adf-client', () => ({
  deletePipeline: (...a: any[]) => adfDeletePipeline(...a),
  deleteAdfCdc: (...a: any[]) => deleteAdfCdc(...a),
}));
vi.mock('@/lib/azure/databricks-client', () => ({
  deleteJob: vi.fn(),
  deleteWarehouse: (...a: any[]) => deleteWarehouse(...a),
  permanentDeleteCluster: (...a: any[]) => permanentDeleteCluster(...a),
  deleteWorkspaceObject: (...a: any[]) => deleteWorkspaceObject(...a),
  deleteRegisteredModel: (...a: any[]) => deleteRegisteredModel(...a),
  deleteServingEndpoint: (...a: any[]) => deleteServingEndpoint(...a),
}));
vi.mock('@/lib/azure/synapse-artifacts-client', () => ({
  deleteNotebook: (...a: any[]) => synapseDeleteNotebook(...a),
}));
vi.mock('@/lib/azure/search-index-client', () => ({ deleteIndex: (...a: any[]) => deleteIndex(...a) }));
vi.mock('@/lib/azure/foundry-client', () => ({ deletePromptFlow: vi.fn() }));
vi.mock('@/lib/azure/synapse-sql-client', () => ({ executeQuery: vi.fn(), serverlessTarget: vi.fn() }));

import { teardownWorkspaceBackends } from '../resource-teardown';

const prov = (secondaryIds: Record<string, string>, resourceId?: string) => ({
  provisioning: { status: 'created', ...(resourceId ? { resourceId } : {}), secondaryIds },
});
const mk = (itemType: string, state: Record<string, unknown> | null, id = 'item-1', displayName = 'Sales') =>
  ({ id, workspaceId: 'ws-1', itemType, displayName, state });
const cascade = (...items: ReturnType<typeof mk>[]) => teardownWorkspaceBackends(items, 't');
const rows = (o: Awaited<ReturnType<typeof cascade>>) => o.flatMap((x) => x.resources);

beforeEach(() => {
  vi.clearAllMocks();
  liveRules = [];
});

describe('lakehouse: no recorded root => never lakehouses/<displayName>', () => {
  it('NEGATIVE: legacy lakehouse (container but no rootPath) is not deleted at the derived path', async () => {
    const out = await cascade(mk('lakehouse', prov({ container: 'lake' })));
    expect(deletePath).not.toHaveBeenCalled();
    const r = rows(out).find((x) => x.kind === 'adls-path');
    expect(r?.result).toBe('skipped');
    expect(r?.error).toMatch(/No ADLS root path is recorded/);
  });
  it('POSITIVE: the recorded root IS deleted', async () => {
    const out = await cascade(mk('lakehouse', prov({ container: 'lake', rootPath: 'lakehouses/ws-1/item-1' })));
    expect(deletePath).toHaveBeenCalledWith('lake', 'lakehouses/ws-1/item-1/', true);
    expect(rows(out).find((x) => x.kind === 'adls-path')?.result).toBe('deleted');
  });
});

describe('ml-model: no recorded modelName => display name is never a delete target', () => {
  it('NEGATIVE', async () => {
    const out = await cascade(mk('ml-model', prov({}), 'item-1', 'churn'));
    expect(deleteRegisteredModel).not.toHaveBeenCalled();
    expect(deleteServingEndpoint).not.toHaveBeenCalled();
    expect(rows(out)[0].result).toBe('skipped');
  });
  it('POSITIVE', async () => {
    const both = ['dbx-model:ws1_churn', 'dbx-endpoint:ws1_churn'];
    await cascade(mk('ml-model', { ...prov({ modelName: 'ws1_churn' }), sharedObjectsCreated: both }, 'item-1', 'churn'));
    expect(deleteRegisteredModel).toHaveBeenCalledWith('ws1_churn');
    expect(deleteServingEndpoint).toHaveBeenCalledWith('ws1_churn');
  });
  it('NEGATIVE: a named model or endpoint without a record that the item created it is retained', async () => {
    const out = await cascade(mk('ml-model', { ...prov({ modelName: 'ws1_churn' }), sharedObjectsCreated: ['dbx-model:other'] }, 'item-1', 'churn'));
    expect(deleteRegisteredModel).not.toHaveBeenCalled();
    expect(deleteServingEndpoint).not.toHaveBeenCalled();
    expect(rows(out).map((x) => x.result)).toEqual(['skipped', 'skipped']);
  });
});

describe('user-editable top-level state is never a delete target', () => {
  it('eventstream transportHub: NEGATIVE edited hub ignored / POSITIVE recorded hub deleted', async () => {
    await cascade(mk('eventstream', { transportHub: 'other-ws-hub' }));
    expect(deleteEventHub).not.toHaveBeenCalled();
    await cascade(mk('eventstream', { transportHub: 'other-ws-hub', sharedObjectsCreated: ['hub:mine'], ...prov({ eventHub: 'mine' }) }));
    expect(deleteEventHub).toHaveBeenCalledTimes(1);
    expect(deleteEventHub).toHaveBeenCalledWith('mine');
  });
  it('databricks-sql-warehouse warehouseId and id', async () => {
    await cascade(mk('databricks-sql-warehouse', { warehouseId: 'victim', id: 'victim2' }));
    expect(deleteWarehouse).not.toHaveBeenCalled();
    await cascade(mk('databricks-sql-warehouse', { warehouseId: 'victim', ...prov({ warehouseId: 'mine' }) }));
    expect(deleteWarehouse).toHaveBeenCalledTimes(1);
    expect(deleteWarehouse).toHaveBeenCalledWith('mine');
  });
  it('kql-database databaseName', async () => {
    await cascade(mk('kql-database', { databaseName: 'victimdb' }));
    expect(deleteKustoDatabase).not.toHaveBeenCalled();
    await cascade(mk('kql-database', { databaseName: 'victimdb', ...prov({ database: 'mine' }) }));
    expect(deleteKustoDatabase).toHaveBeenCalledTimes(1);
    expect(deleteKustoDatabase).toHaveBeenCalledWith('mine');
  });
  it('activator rules[].azureRuleName', async () => {
    const rules = [{ azureRuleName: 'victim-rule' }];
    await cascade(mk('activator', { rules }));
    expect(deleteMonitorActivatorRule).not.toHaveBeenCalled();
    await cascade(mk('activator', { rules, ...prov({}, 'mine-rule') }));
    expect(deleteMonitorActivatorRule).toHaveBeenCalledTimes(1);
    expect(deleteMonitorActivatorRule).toHaveBeenCalledWith('mine-rule');
  });
  it('pipelines pipelineName', async () => {
    await cascade(mk('synapse-pipeline', { pipelineName: 'victim' }), mk('adf-pipeline', { pipelineName: 'victim' }),
      mk('data-pipeline', { pipelineName: 'victim' }));
    expect(synapseDeletePipeline).not.toHaveBeenCalled();
    expect(adfDeletePipeline).not.toHaveBeenCalled();
    await cascade(mk('synapse-pipeline', { pipelineName: 'victim', ...prov({ backend: 'synapse', pipelineName: 'mine' }) }));
    expect(synapseDeletePipeline).toHaveBeenCalledTimes(1);
    expect(synapseDeletePipeline).toHaveBeenCalledWith('mine');
  });
  it('data-pipeline routing ignores user-editable state.backend (the receipt records Synapse)', async () => {
    await cascade(mk('data-pipeline', { backend: 'adf', ...prov({ backend: 'synapse', pipelineName: 'mine' }) }));
    expect(synapseDeletePipeline).toHaveBeenCalledWith('mine');
    expect(adfDeletePipeline).not.toHaveBeenCalled();
  });
  it('databricks-cluster / databricks-notebook / ai-search-index', async () => {
    await cascade(
      mk('databricks-cluster', { clusterId: 'victim' }),
      mk('databricks-notebook', { notebookPath: '/Shared/victim' }),
      mk('ai-search-index', { indexName: 'victim' }),
    );
    expect(permanentDeleteCluster).not.toHaveBeenCalled();
    expect(deleteWorkspaceObject).not.toHaveBeenCalled();
    expect(deleteIndex).not.toHaveBeenCalled();
    await cascade(
      mk('databricks-cluster', { clusterId: 'victim', ...prov({ clusterId: 'mine' }) }),
      mk('databricks-notebook', { notebookPath: '/Shared/victim', ...prov({ notebookPath: '/Shared/mine' }) }),
      mk('ai-search-index', { indexName: 'victim', ...prov({}, 'mine-idx') }),
    );
    expect(permanentDeleteCluster).toHaveBeenCalledWith('mine');
    expect(deleteWorkspaceObject).toHaveBeenCalledWith('/Shared/mine', true);
    expect(deleteIndex).toHaveBeenCalledWith('mine-idx', undefined);
  });
});

describe('activator: live rules are deleted only on a loom-item-id TAG match', () => {
  it('NEGATIVE: a rule tagged for another item (named like a user-edited rules[] entry) is not deleted', async () => {
    liveRules = [{ name: 'victim-rule', tags: { 'loom-item-id': 'other-item' } }, { name: 'untagged-rule' }];
    await cascade(mk('activator', { rules: [{ azureRuleName: 'victim-rule' }, { azureRuleName: 'untagged-rule' }] }));
    expect(deleteMonitorActivatorRule).not.toHaveBeenCalled();
  });
  it('POSITIVE: rules tagged with THIS item id are deleted, and only those', async () => {
    liveRules = [
      { name: 'mine-a', tags: { 'loom-item-id': 'item-1' } },
      { name: 'mine-b', tags: { 'loom-item-id': 'item-1' } },
      { name: 'theirs', tags: { 'loom-item-id': 'other-item' } },
    ];
    await cascade(mk('activator', {}));
    expect(deleteMonitorActivatorRule.mock.calls.map((c) => c[0]).sort()).toEqual(['mine-a', 'mine-b']);
  });
});

describe('mirrored-database: no recorded adlsRoot => no derived bronze/mirrors path', () => {
  it('NEGATIVE then POSITIVE', async () => {
    await cascade(mk('mirrored-database', prov({ pipeline: 'cdc1' })));
    expect(deletePath).not.toHaveBeenCalled();
    await cascade(mk('mirrored-database', prov({ pipeline: 'cdc1', adlsRoot: 'abfss://bronze@a.dfs.core.windows.net/mirrors/ws-1/item-1' })));
    expect(deletePath).toHaveBeenCalledWith('bronze', 'mirrors/ws-1/item-1/', true);
  });
});
