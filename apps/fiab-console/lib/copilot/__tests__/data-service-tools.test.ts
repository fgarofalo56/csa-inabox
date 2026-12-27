/**
 * Copilot tools over Synapse, API Management, the lake and Databricks apply the
 * rule of the matching route. The tools are the registered ones, called as the
 * invoke route calls them; the clients are spies, so a refusal is "no call".
 *
 * What breaks a refused row: calling the client without the check.
 * What breaks an allowed row: a check that refuses the role that owns the work.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    LOOM_TENANT_ADMIN_GROUP_ID: 'admins', LOOM_SYNAPSE_WORKSPACE: 'syn', LOOM_SYNAPSE_DEDICATED_POOL: 'pool1', LOOM_SUBSCRIPTION_ID: 's', LOOM_DLZ_RG: 'r',
    LOOM_KUSTO_CLUSTER_URI: 'https://adx1.eastus2.kusto.windows.net',
  });
  delete process.env.LOOM_TENANT_ADMIN_OID;
  const spy = (value: unknown = {}) => vi.fn(async () => value);
  return {
    oid: 'user', groups: [] as string[], dlz: false, item: null as string | null, mode: 'service', readOnly: false,
    clients: {
      runPipeline: spy({ runId: 'r1' }), resumePool: spy(), upsertApi: spy(), executeQuery: spy({ columns: [], rows: [], rowCount: 0 }),
      explainQuery: spy('<x/>'), listPaths: spy([]), getMetadata: spy(), uploadFile: spy(), executeStatement: spy({ columns: [], rows: [] }), runNotebook: spy({ run_id: 1 }),
      executeMgmt: spy({ columns: [], rows: [], rowCount: 0 }),
      executeKql: spy({ columns: [], rows: [], rowCount: 0 }), listWarehouses: spy([]), listJobs: spy([]),
      createNotebook: spy({ id: 'n' }), runFabricNotebook: spy({}), getOperationState: spy({}), listFabricWorkspaces: spy([]),
      triggerRule: spy({}), refreshDataset: spy({}), listWorkspaces: spy([]), listReports: spy([]),
      applyFix: spy({ ok: true }), upsertPipeline: spy(), deletePipeline: spy(), deleteTrigger: spy(),
    } as Record<string, ReturnType<typeof vi.fn>>,
    items: {} as Record<string, any>,
  };
});
const mix = vi.hoisted(() => async (orig: () => Promise<object>, ...names: string[]) => ({ ...(await orig()), ...Object.fromEntries(names.map((n) => [n, h.clients[n]])) }));
vi.mock('@/lib/azure/synapse-dev-client', async (o) => mix(o as any, 'runPipeline', 'upsertPipeline', 'deletePipeline', 'deleteTrigger'));
vi.mock('@/lib/admin/self-audit', async (o) => mix(o as any, 'applyFix'));
vi.mock('@/lib/azure/synapse-pool-arm', async (o) => mix(o as any, 'resumePool'));
vi.mock('@/lib/azure/apim-client', async (o) => mix(o as any, 'upsertApi'));
vi.mock('@/lib/azure/synapse-sql-client', async (o) => mix(o as any, 'executeQuery', 'explainQuery'));
vi.mock('@/lib/azure/adls-client', async (o) => mix(o as any, 'listPaths', 'getMetadata', 'uploadFile'));
vi.mock('@/lib/azure/databricks-client', async (o) => mix(o as any, 'executeStatement', 'runNotebook', 'listWarehouses', 'listJobs'));
vi.mock('@/lib/azure/kusto-client', async (o) => ({ ...(await o<object>()), executeQuery: h.clients.executeKql, executeMgmtCommand: h.clients.executeMgmt }));
vi.mock('@/lib/azure/fabric-client', async (o) => ({ ...(await mix(o as any, 'createNotebook', 'getOperationState', 'listFabricWorkspaces')), runNotebook: h.clients.runFabricNotebook }));
vi.mock('@/lib/azure/activator-client', async (o) => mix(o as any, 'triggerRule'));
vi.mock('@/lib/azure/powerbi-client', async (o) => mix(o as any, 'refreshDataset', 'listWorkspaces', 'listReports'));
vi.mock('@/lib/azure/synapse-artifacts-client', async (o) => ({ ...(await o<object>()), synapseArtifactExists: async () => true, listWholeCollection: async () => [], getSynapseArtifact: async (_c: string, name: string) => ({ name, properties: { activities: [] } }) }));
vi.mock('@/lib/azure/sql-access-mode', async (o) => ({ ...(await o<object>()), resolveAccessMode: async () => h.mode }));
vi.mock('next/headers', () => ({ cookies: () => ({ get: () => undefined }), headers: () => new Headers(h.item ? { 'x-loom-item': h.item } : {}) }));
vi.mock('@/lib/auth/session', async (o) => ({ ...(await o<object>()), getSession: () => ({ claims: { oid: h.oid, tid: 't', groups: h.groups }, exp: 9e9 }) }));
vi.mock('@/lib/auth/dlz-gate', async (o) => {
  const { NextResponse } = await import('next/server');
  return { ...(await o<object>()), denyIfNoDlzAccess: async () => (h.dlz ? null : NextResponse.json({ ok: false, reason: 'The scaling pane needs an admin.' }, { status: 403 })) };
});
const doc = (key: string) => ({ id: key.split('/')[1], itemType: key.split('/')[0], workspaceId: 'ws', displayName: key, state: h.items[key] });
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: async (s: any, id: string, type: string) =>
    (h.items[`${type}/${id}`] && s.claims.oid === 'user' ? { item: doc(`${type}/${id}`), role: 'x', via: 'workspace-acl', canWrite: true } : null),
}));
vi.mock('@/lib/auth/workspace-guard', async (o) => {
  const { NextResponse } = await import('next/server');
  return {
    ...(await o<object>()),
    authorizeItemWorkspace: async (s: any, a: any, opts?: any) =>
      (s.claims.oid === 'user' && h.items[`${a.itemType}/${a.itemId}`] && (!h.readOnly || opts?.allowReadRoles || a.allowReadRoles) ? null : NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 })),
  };
});
vi.mock('@/lib/azure/object-claims', () => ({ withObjectClaim: async (_ref: string, work: (held: () => Promise<void>) => Promise<unknown>) => ({ busy: false, value: await work(async () => undefined) }) }));
vi.mock('@/lib/azure/cosmos-client', async (o) => ({
  ...(await o<object>()),
  itemsContainer: async () => ({
    items: {
      query: (q: any) => ({
        fetchAll: async () => {
          const arg = (n: string) => q.parameters?.find((p: any) => p.name === n)?.value;
          const all = Object.keys(h.items).map(doc);
          if (arg('@e')) return { resources: all.filter((i) => i.state.sharedObjectsCreated?.includes(arg('@e'))) };
          if (arg('@p')) return { resources: [] };
          return { resources: all.filter((i) => i.id === arg('@id')) };
        },
      }),
    },
    item: (id: string) => {
      const key = Object.keys(h.items).find((k) => k.endsWith(`/${id}`))!;
      return { read: async () => ({ resource: doc(key) }), replace: async (n: any) => { h.items[key] = n.state; return { resource: n }; } };
    },
  }),
}));

import { POST as invokeRoute } from '@/app/api/copilot/tools/[name]/invoke/route';

const invoke = async (name: string, args: object) => {
  const res = await invokeRoute(new NextRequest('https://loom.test/x', { method: 'POST', body: JSON.stringify({ args }) }), { params: Promise.resolve({ name }) } as any);
  return (await res.json()).result;
};
const called = () => Object.entries(h.clients).filter(([, f]) => f.mock.calls.length).map(([n]) => n);

beforeEach(() => {
  for (const f of Object.values(h.clients)) f.mockClear();
  Object.assign(h, { oid: 'user', groups: [], dlz: false, item: null, mode: 'service', readOnly: false });
  h.items = {
    'data-pipeline/dp': { sharedObjectsCreated: ['synapse-pipeline:mine'] },
    'apim-api/api1': {}, 'warehouse/wh': {}, 'databricks-sql-warehouse/dbw': {}, 'synapse-serverless-sql-pool/sl': {},
  };
});

/** tool, arguments on something the caller does not own, the client call it makes. */
const TOOLS: [string, Record<string, unknown>, string][] = [
  ['loom_heal', { fixId: 'ensure-eventhubs' }, 'applyFix'],
  ['synapse_pool_resume', {}, 'resumePool'],
  ['synapse_run_pipeline', { name: 'payroll' }, 'runPipeline'],
  ['synapse_serverless_query', { sql: 'SELECT 1' }, 'executeQuery'],
  ['synapse_dedicated_query', { sql: 'DROP TABLE t' }, 'executeQuery'],
  ['warehouse_run_query', { sql: 'DROP TABLE t' }, 'executeQuery'],
  ['warehouse_explain_plan', { sql: 'SELECT 1' }, 'explainQuery'],
  ['lakehouse_list', { container: 'bronze' }, 'listPaths'],
  ['lakehouse_read', { container: 'bronze', path: 'a/b' }, 'getMetadata'],
  ['lakehouse_write', { container: 'bronze', path: 'a/b', content: 'x' }, 'uploadFile'],
  ['databricks_run_warehouse_query', { warehouseId: 'w', sql: 'DROP TABLE t' }, 'executeStatement'],
  ['databricks_run_notebook', { path: '/Shared/x', clusterId: 'c' }, 'runNotebook'],
  ['apim_publish_api', { apiId: 'petstore', displayName: 'x', path: 'x' }, 'upsertApi'],
  ['adx_query', { database: 'loomdb', kql: 'T | take 1' }, 'executeKql'],
  ['kql_execute', { database: 'loomdb', kql: 'T | take 1' }, 'executeKql'],
  ['kql_execute', { database: 'loomdb', kql: '.show tables' }, 'executeMgmt'],
  ['fabric_create_notebook', { workspaceId: 'w', displayName: 'n', code: 'x' }, 'createNotebook'],
  ['fabric_run_notebook', { workspaceId: 'w', notebookId: 'n' }, 'runFabricNotebook'],
  ['fabric_poll_job', { location: 'https://x.example/operations/1' }, 'getOperationState'],
  ['activator_trigger_rule', { workspaceId: 'w', activatorId: 'a', ruleId: 'r' }, 'triggerRule'],
  ['powerbi_refresh_dataset', { workspaceId: 'w', datasetId: 'd' }, 'refreshDataset'],
];

describe('tools that run or change something in a shared service', () => {
  it.each(TOOLS)('%s refuses a caller without the right, and calls nothing', async (name, args) => {
    for (const item of [null, 'data-pipeline/dp']) {
      h.item = item;
      const r = await invoke(name, args);
      expect(r).toMatchObject({ ok: false });
      expect(r.error.length).toBeGreaterThan(20);
      expect(called()).toEqual([]);
    }
  });
  it.each(TOOLS)('%s runs for a tenant admin known by group', async (name, args, client) => {
    // Breaking input: rebuild the session from the oid alone.
    h.groups = ['admins'];
    h.dlz = true;
    await invoke(name, args);
    expect(called()).toEqual([client]);
  });
});

describe('the caller\'s own work', () => {
  it('the Scale role resumes the pool', async () => {
    h.dlz = true;
    expect(await invoke('synapse_pool_resume', {})).toEqual({ ok: true });
  });
  it('a pipeline and an API of an item the caller can edit', async () => {
    expect(await invoke('synapse_run_pipeline', { name: 'mine' })).toEqual({ runId: 'r1' });
    await invoke('apim_publish_api', { apiId: 'api1', displayName: 'x', path: 'x' });
    expect(called()).toEqual(['runPipeline', 'upsertApi']);
  });
  it('dedicated SQL runs in the database of the warehouse item, for the Scale role', async () => {
    // Breaking input: run it for an editor of the item.
    expect(await invoke('warehouse_run_query', { sql: 'SELECT 1', item: 'warehouse/wh' })).toMatchObject({ ok: false });
    expect(called()).toEqual([]);
    h.dlz = true;
    await invoke('warehouse_run_query', { sql: 'SELECT 1', item: 'warehouse/wh' });
    h.item = 'warehouse/wh';
    await invoke('synapse_dedicated_query', { sql: 'SELECT 1' });
    expect(h.clients.executeQuery.mock.calls.map((c: any[]) => c[0].database)).toEqual(['pool1', 'pool1']);
  });
  it('serverless SQL that reads outside the workspace is refused', async () => {
    const r = await invoke('synapse_serverless_query', {
      item: 'synapse-serverless-sql-pool/sl', sql: "SELECT * FROM OPENROWSET(BULK 'https://x.example/bronze/other/*', FORMAT='PARQUET') r",
    });
    expect(r).toMatchObject({ ok: false });
    expect(called()).toEqual([]);
    await invoke('synapse_serverless_query', { item: 'synapse-serverless-sql-pool/sl', sql: 'SELECT 1 AS n' });
    expect(called()).toEqual(['executeQuery']);
  });
  it('an item that runs queries as its user is left to the editor', async () => {
    h.mode = 'user';
    h.dlz = true;
    expect(await invoke('warehouse_run_query', { sql: 'SELECT 1', item: 'warehouse/wh' })).toMatchObject({ code: 'user_identity_mode' });
    expect(called()).toEqual([]);
  });
  it.each(['adx_query', 'kql_execute'])('%s: KQL runs in the database of the caller\'s item only', async (tool) => {
    // Breaking inputs: run on the database the arguments name; let the text name another one.
    vi.stubEnv('LOOM_KUSTO_CLUSTER_URI', 'https://adx.example');
    h.items['kql-database/kq'] = {};
    const item = 'kql-database/kq';
    for (const args of [{ database: 'payroll', kql: 'T | take 1', item }, { database: '', kql: "database('payroll').T | take 1", item }]) {
      expect(await invoke(tool, args)).toMatchObject({ ok: false });
    }
    expect(called()).toEqual([]);
    await invoke(tool, { database: '', kql: 'T | take 1', item });
    expect(called()).toEqual(['executeKql']);
  });
  it('kql_execute: a management command needs edit access, and only the listed ones run', async () => {
    h.items['kql-database/kq'] = {};
    const item = 'kql-database/kq';
    // A comment in front does not turn a command into a query.
    await invoke('kql_execute', { database: '', kql: '// c\n.show tables', item });
    expect(called()).toEqual(['executeMgmt']);
    h.clients.executeMgmt.mockClear();
    // Breaking inputs: run any command; run one that names another database.
    for (const kql of ['.show queries', ".add database kq admins ('aaduser=x')", '.drop database payroll ifexists']) {
      expect(await invoke('kql_execute', { database: '', kql, item }).catch(() => ({ ok: false })) ?? { ok: false }).toMatchObject({ ok: false });
    }
    h.readOnly = true;
    expect(await invoke('kql_execute', { database: '', kql: '// c\n.show tables', item })).toMatchObject({ ok: false });
    expect(called()).toEqual([]);
    await invoke('kql_execute', { database: '', kql: 'T | take 1', item });
    expect(called()).toEqual(['executeKql']);
  });
  it.each([
    ['databricks_list_warehouses', {}, 'listWarehouses'], ['databricks_list_jobs', {}, 'listJobs'], ['fabric_list_workspaces', {}, 'listFabricWorkspaces'],
    ['powerbi_list_workspaces', {}, 'listWorkspaces'], ['powerbi_list_reports', { workspaceId: 'w' }, 'listReports'],
  ])('%s lists for a signed-in user, and not without a session', async (name, args, client) => {
    h.oid = 'other';
    await invoke(name, args);
    expect(called()).toEqual([client]);
    h.clients[client].mockClear();
    const { buildDefaultRegistry } = await import('@/lib/azure/copilot-orchestrator');
    expect(await buildDefaultRegistry().get(name)!.handler(args, undefined as any).catch((e: Error) => ({ ok: false, error: e.message }))).toMatchObject({ ok: false });
    expect(called()).toEqual([]);
  });
  it('Databricks SQL runs from a SQL warehouse item', async () => {
    await invoke('databricks_run_warehouse_query', { warehouseId: 'w', sql: 'SELECT 1', item: 'databricks-sql-warehouse/dbw' });
    expect(called()).toEqual(['executeStatement']);
  });
});

describe('the Synapse pipeline editor\'s Copilot', () => {
  const run = async (bound: string, tool: string, args: object = {}, oid = 'user') => {
    const { buildPipelineRegistry } = await import('@/lib/azure/copilot-personas-pipeline');
    const reg = buildPipelineRegistry('synapse', bound, {} as any, oid, doc('data-pipeline/dp') as any);
    return (await reg.get(tool)!.handler(args, { userOid: oid, session: { claims: { oid } } })) as any;
  };
  const spec = { properties: { activities: [] } };
  it.each([
    ['pipeline_run', 'payroll', {}],
    ['pipeline_apply_canvas', 'payroll', { spec }],
    ['pipeline_delete_pipeline', 'mine', { name: 'payroll', confirm: true }],
    ['pipeline_remove_factory_object', 'mine', { objectType: 'trigger', name: 'nightly', confirm: true }],
  ])('%s refuses an object that is not the item\'s', async (tool, bound, args) => {
    expect(await run(bound, tool, args)).toMatchObject({ ok: false });
    expect(called()).toEqual([]);
  });
  it('works on the item\'s own pipeline, and a delete drops the record', async () => {
    await run('mine', 'pipeline_run');
    await run('mine', 'pipeline_apply_canvas', { spec });
    expect(called()).toEqual(['runPipeline', 'upsertPipeline']);
    expect(await run('mine', 'pipeline_delete_pipeline', { name: 'mine', confirm: true })).toMatchObject({ deleted: true });
    expect(h.clients.deletePipeline).toHaveBeenCalledWith('mine');
    expect(h.items['data-pipeline/dp'].sharedObjectsCreated).toEqual([]);
  });
});
