/**
 * #5614 (item 6e-a) - recorded databases: follower / queryset / eventhouse items
 * record their database server-side, so they resolve without a stored name; and
 * the KQL item routes that read a database each refuse one the item has no
 * record of.
 *
 * THE SEAM UNDER TEST. The real `PATCH /api/cosmos-items/[type]/[id]` handler
 * writes `state.databaseName` onto an item and the real item routes then read
 * that SAME in-memory store. Only the Azure edges are faked: Cosmos, the
 * workspace ladder, Kusto / ARM (call spies), AOAI and the agent runtime.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - follower: `databaseName: 'leaderdb'` attached through the real follower POST,
 *     then the tables route. Without the recorded-database write the route answers
 *     409 and `listTables` is never called with `leaderdb`.
 *   - queryset GET: a stored `kql_unrecorded_db` with saved queries. Reverting to a
 *     whole-editor 409 fails `status 200` / `queries.length 1`.
 *   - queryset PUT: body `databaseName: kql_unrecorded_db`. Writing it (the old
 *     behaviour) leaves `state.databaseName === 'kql_unrecorded_db'`.
 *   - eventhouse run: an eventhouse with NO receipt. Without the bind-and-resolve step
 *     the run answers 409 and `chatGrounded` is never called with `ownerdb`.
 *   - data-connections: a 409 whose body lacks `needsRepick` fails the flag assertion.
 *   - missing item: 404, and ZERO Kusto calls. The old default-database fall-through
 *     answers 200 and lists tables.
 *   - seam rows (`describe.each`): a stored foreign / unrecorded name per route. Each
 *     route was mutated AT ITS OWN CALL SITE in a sandbox copy (see the PR); the
 *     spies must then be called with the stored name.
 *   - every refusal test first asserts the PATCH landed (status 200 + name read back),
 *     so the refusal is about the READER, never an item that did not carry the name.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

const WS = 'ws-1';
const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
const session = vi.hoisted(() => ({ current: null as any }));
vi.mock('@/lib/auth/session', () => ({ getSession: () => session.current }));

const store = vi.hoisted(() => ({ items: new Map<string, any>() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    item: (id: string) => ({
      replace: async (next: any) => { store.items.set(id, next); return { resource: next }; },
    }),
    items: {
      query: (q: { parameters?: Array<{ name: string; value: any }> }) => ({
        fetchAll: async () => {
          const p = Object.fromEntries((q.parameters ?? []).map((x) => [x.name, x.value]));
          const hit = [...store.items.values()].filter((i) =>
            (p['@id'] === undefined || i.id === p['@id'])
            && (p['@t'] === undefined || i.itemType === p['@t'])
            && (p['@types'] === undefined || p['@types'].includes(i.itemType))
            && (p['@w'] === undefined || i.workspaceId === p['@w']));
          return { resources: p['@id'] === undefined && p['@w'] === undefined ? [] : hit };
        },
      }),
    },
  }),
}));
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: async (_s: any, id: string, type: string) => {
    const item = store.items.get(id);
    return item && item.itemType === type ? { item, canWrite: true, via: 'workspace' } : null;
  },
}));
vi.mock('@/lib/versions/item-version-store', () => ({ recordItemVersion: async () => {} }));
const authz = vi.hoisted(() => ({ denyRead: false, denyWrite: false, calls: [] as any[] }));
vi.mock('@/lib/auth/workspace-guard', () => ({
  authorizeItemWorkspace: vi.fn(async (_s: any, opts: any) => {
    authz.calls.push(opts);
    const deny = opts.allowReadRoles ? authz.denyRead : authz.denyWrite;
    return deny ? new Response(JSON.stringify({ ok: false, error: 'denied' }), { status: 403 }) : null;
  }),
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
vi.mock('@/lib/items/record-open', () => ({ recordItemOpen: async () => {} }));
vi.mock('@/app/api/items/_lib/item-crud', async (importOriginal) => ({
  ...(await importOriginal() as any),
  loadOwnedItem: async (id: string, type: string) => {
    const i = store.items.get(id);
    return i && i.itemType === type ? i : null;
  },
}));

const autobind = vi.hoisted(() => ({
  /** What `autoBindOnOpen` answers; the default stamps a provisioning receipt for `ownerdb`. */
  impl: null as null | ((item: any) => Promise<any>),
  calls: [] as string[],
}));
vi.mock('@/lib/azure/auto-bind', async (importOriginal) => ({
  ...(await importOriginal() as any),
  autoBindOnOpen: async (item: any) => {
    autobind.calls.push(item.id);
    return autobind.impl!(item);
  },
}));

const kusto = vi.hoisted(() => ({
  listTables: vi.fn(async (_db: string) => [{ name: 'Events' }]),
  getDatabaseDetails: vi.fn(async (_db: string) => null),
  listFunctions: vi.fn(async (_db: string) => []),
  listMaterializedViews: vi.fn(async (_db: string) => []),
  getDatabaseSchemaJson: vi.fn(async (_db: string) => ({ Databases: {} })),
  executeQueryCached: vi.fn(async (_db: string, _kql: string) => ({ columns: [], rows: [], rowCount: 0 })),
  chatGrounded: vi.fn(async (_cfg: any, _h: any, _q: string) => ({ answer: 'ok', citations: [] })),
  /** What the fake cluster says about the attach it was just asked to make. */
  attach: { cfg: null as any, state: 'Succeeded', readBackFails: false },
  listDatabases: vi.fn(async (): Promise<Array<{ name: string }>> => []),
  attachFollowerDatabase: vi.fn(async (a: any) => { kusto.attach.cfg = a; return { provisioningState: kusto.attach.state, id: 'arm-id' }; }),
  listAttached: vi.fn(async () => {
    if (kusto.attach.readBackFails) throw new Error('arm read failed');
    const c = kusto.attach.cfg;
    return c ? [{ name: c.configName, provisioningState: kusto.attach.state, attachedDatabaseNames: [c.databaseName] }] : [];
  }),
  detachFollowerDatabase: vi.fn(async (_n: string) => undefined),
  listDataConnections: vi.fn(async (_db: string) => []),
  createOrUpdateDataConnection: vi.fn(async (_db: string, name: string) => ({ name, properties: {} })),
  deleteDataConnection: vi.fn(async (_db: string, _n: string) => undefined),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  KustoError: class extends Error { status = 502; constructor(m?: string, s?: number) { super(m); if (s) this.status = s; } },
  defaultDatabase: () => 'loomdb-default',
  clusterUri: () => 'https://adx.example.net',
  laConfigGate: () => null,
  laProxyClusterUri: () => '',
  laWorkspaceName: () => '',
  parseKqlPage: () => undefined,
  KQL_MAX_ROWS: 5000,
  loadKustoItem: async (id: string, itemType: string) => {
    const i = store.items.get(id);
    return i && i.itemType === itemType ? i : null;
  },
  loadKustoItemUnscoped: async (id: string, itemType: string) => {
    const i = store.items.get(id);
    return i && i.itemType === itemType ? i : null;
  },
  saveItemState: async (item: any, patch: Record<string, unknown>) => {
    const cur = store.items.get(item.id);
    const next = { ...cur, state: { ...(cur.state || {}), ...patch } };
    store.items.set(item.id, next);
    return next;
  },
  listDatabases: kusto.listDatabases,
  getDatabaseDetails: kusto.getDatabaseDetails,
  listTables: kusto.listTables,
  listFunctions: kusto.listFunctions,
  listMaterializedViews: kusto.listMaterializedViews,
  getTableSchema: async () => null,
  getDatabaseSchemaJson: kusto.getDatabaseSchemaJson,
  executeQueryCached: kusto.executeQueryCached,
  executeMgmtCommand: async () => ({ columns: [], rows: [], rowCount: 0 }),
}));
vi.mock('@/lib/azure/kusto-arm-client', () => {
  class KustoArmError extends Error { status = 500; body = ''; }
  class KustoNotConfiguredError extends Error { missing: string[] = []; }
  return {
    KustoArmError,
    KustoNotConfiguredError,
    // The deployment's own Kusto coordinates: the same subscription and resource group as LEADER.
    readKustoArmConfig: () => ({ subscriptionId: '00000000-0000-0000-0000-000000000001', resourceGroup: 'rg', clusterName: 'adx1' }),
    attachFollowerDatabase: kusto.attachFollowerDatabase,
    detachFollowerDatabase: kusto.detachFollowerDatabase,
    listAttachedDatabaseConfigurations: kusto.listAttached,
    listDataConnections: kusto.listDataConnections,
    createOrUpdateDataConnection: kusto.createOrUpdateDataConnection,
    createIotHubDataConnection: async () => ({}),
    deleteDataConnection: kusto.deleteDataConnection,
  };
});
vi.mock('@/lib/azure/eventhubs-client', () => {
  class EventHubsArmError extends Error { status = 500; }
  return {
    EventHubsArmError,
    eventhubsConfigGate: () => ({ missing: 'LOOM_EVENTHUBS_NAMESPACE' }),
    readEventHubsConfig: () => ({ subscriptionId: 'sub-1', resourceGroup: 'rg-1', namespace: 'ns' }),
    listEventHubs: async () => [],
    listConsumerGroups: async () => [],
  };
});
vi.mock('@/lib/azure/copilot-orchestrator', async (importOriginal) => ({
  ...(await importOriginal() as any),
  resolveAoaiTarget: async () => ({ endpoint: 'https://aoai.example.com', deployment: 'chat', apiVersion: '2024-10-21' }),
}));
vi.mock('@/lib/azure/aoai-chat-client', () => ({ aoaiChat: async () => 'KQL' }));
vi.mock('@/lib/azure/data-agent-client', async (importOriginal) => ({
  ...(await importOriginal() as any),
  chatGrounded: kusto.chatGrounded,
}));
vi.mock('@/lib/azure/foundry-agent-client', () => ({
  runAgentAndInspect: async () => ({}),
  FoundryAgentNotConfiguredError: class extends Error {},
  FoundryAgentError: class extends Error {},
}));

import { PATCH } from '../../../cosmos-items/[type]/[id]/route';
import { GET as dbGET } from '../../kql-database/[id]/route';
import { GET as tablesGET } from '../../kql-database/[id]/tables/route';
import { GET as graphGET } from '../../kql-database/[id]/schema-graph/route';
import { POST as dbAssistPOST } from '../../kql-database/[id]/assist/route';
import {
  GET as dcGET, POST as dcPOST, DELETE as dcDELETE,
} from '../../kql-database/[id]/data-connections/route';
import {
  POST as followerPOST, DELETE as followerDELETE,
} from '../../kql-database/[id]/follower/route';
import { GET as querysetGET, PUT as querysetPUT } from '../../kql-queryset/[id]/route';
import { POST as querysetRunPOST } from '../../kql-queryset/[id]/run/route';
import { POST as opsAgentRunPOST } from '../../operations-agent/[id]/run/route';

const req = (url: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://console.test${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) } as any);

const seed = (id: string, itemType: string, state: Record<string, unknown> = {}) => {
  const item = { id, itemType, workspaceId: WS, displayName: 'Telemetry', state, createdAt: 'x', updatedAt: 'x' };
  store.items.set(id, item);
  return item;
};
const patchState = (itemType: string, id: string, state: Record<string, unknown>) =>
  PATCH(req(`/api/cosmos-items/${itemType}/${id}`, 'PATCH', { state }), { params: { type: itemType, id } } as any);

/** A name no record on the item backs. */
const UNENTITLED = 'kql_unrecorded_db';
/** Another workspace's shared database, built by the real naming function. */
const FOREIGN_WS_DB = workspaceDatabaseName('ws-someone-else');
const RECEIPT = { status: 'created', secondaryIds: { database: 'ownerdb' } };
const LEADER = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg/providers/Microsoft.Kusto/clusters/leader1';

/** The bind a create runs: stamps the server-owned receipt for `ownerdb` on the stored item. */
const bindOwnerDb = async (item: any) => {
  const cur = store.items.get(item.id);
  store.items.set(item.id, { ...cur, state: { ...(cur.state || {}), provisioning: RECEIPT } });
  return { bound: 'ownerdb', outcome: { status: 'bound' }, persisted: true };
};

beforeEach(() => {
  vi.clearAllMocks();
  store.items.clear();
  session.current = SESSION;
  autobind.calls.length = 0;
  autobind.impl = bindOwnerDb;
  kusto.attach.cfg = null;
  kusto.attach.state = 'Succeeded';
  kusto.attach.readBackFails = false;
  authz.denyRead = false;
  authz.denyWrite = false;
  authz.calls.length = 0;
});

// ---------------------------------------------------------------------------
// 1. Follower databases
// ---------------------------------------------------------------------------
describe('follower items record their database server-side', () => {
  const attach = (id: string, databaseName: string) =>
    followerPOST(req(`/api/items/kql-database/${id}/follower`, 'POST', { leaderClusterResourceId: LEADER, databaseName }), params(id));

  it('a follower item resolves and lists tables on its follower database (it used to 409)', async () => {
    seed('kdb-f', 'kql-database');
    const a = await attach('kdb-f', 'leaderdb');
    expect(a.status).toBe(200);
    expect(store.items.get('kdb-f').state.adxCreatedDatabases).toEqual(['leaderdb']);
    const res = await tablesGET(req('/api/items/kql-database/kdb-f/tables'), params('kdb-f'));
    expect(res.status).toBe(200);
    expect(kusto.listTables.mock.calls.map((c) => c[0])).toEqual(['leaderdb']);
  });

  // The attach confirmation: names the input that breaks each test.
  it('REFUSES (409) a name that already exists on the cluster and is not this item\'s: nothing attached, nothing recorded', async () => {
    // Breaking input: `salesdb` is another item's database. Without the pre-flight it is attached and recorded.
    kusto.listDatabases.mockResolvedValueOnce([{ name: 'salesdb' }]);
    seed('kdb-f', 'kql-database');
    const res = await attach('kdb-f', 'salesdb');
    expect(res.status).toBe(409);
    expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(0);
    expect(store.items.get('kdb-f').state.adxCreatedDatabases).toBeUndefined();
    expect(store.items.get('kdb-f').state.databaseName).toBeUndefined();
  });

  it('REFUSES when the cluster database list cannot be read: nothing attached, nothing recorded', async () => {
    // Breaking input: a listing that throws. A fail-open pre-flight would attach and record.
    kusto.listDatabases.mockRejectedValueOnce(new Error('kusto 503'));
    seed('kdb-f', 'kql-database');
    const res = await attach('kdb-f', 'leaderdb');
    expect(res.status).toBe(409);
    expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(0);
    expect(store.items.get('kdb-f').state.adxCreatedDatabases).toBeUndefined();
  });

  it('an ARM 202 with no Succeeded read-back records NOTHING (202, honest message, follower config kept for detach)', async () => {
    // Breaking input: provisioningState 'Accepted'. Recording on "the PUT did not throw" would record leaderdb.
    kusto.attach.state = 'Accepted';
    seed('kdb-f', 'kql-database');
    const res = await attach('kdb-f', 'leaderdb');
    expect(res.status).toBe(202);
    const json = await res.json();
    expect(json.recorded).toBe(false);
    expect(json.message).toContain('not recorded');
    const st = store.items.get('kdb-f').state;
    expect(st.adxCreatedDatabases).toBeUndefined();
    expect(st.databaseName).toBeUndefined();
    expect(st.followerAttach).toMatchObject({ configName: kusto.attach.cfg.configName, status: 'pending' });
    expect(st.followerConfigName).toBeUndefined();
  });

  it('Succeeded but the name missing from attachedDatabaseNames records NOTHING', async () => {
    // Breaking input: a Succeeded config that attached a DIFFERENT database. A check on provisioningState alone records leaderdb.
    seed('kdb-f', 'kql-database');
    kusto.listAttached.mockImplementationOnce(async () => [{ name: kusto.attach.cfg.configName, provisioningState: 'Succeeded', attachedDatabaseNames: ['other'] }] as any);
    const res = await attach('kdb-f', 'leaderdb');
    expect(res.status).toBe(409);
    expect(store.items.get('kdb-f').state.adxCreatedDatabases).toBeUndefined();
    expect(store.items.get('kdb-f').state.followerAttach).toBeNull();
  });

  it('a failing read-back records NOTHING', async () => {
    kusto.attach.readBackFails = true;
    seed('kdb-f', 'kql-database');
    expect((await attach('kdb-f', 'leaderdb')).status).toBe(202);
    expect(store.items.get('kdb-f').state.adxCreatedDatabases).toBeUndefined();
  });

  it('positive control: a name new on the cluster, Succeeded and attached, is recorded (200)', async () => {
    kusto.listDatabases.mockResolvedValueOnce([{ name: 'someone-elses-db' }]);
    seed('kdb-f', 'kql-database');
    const res = await attach('kdb-f', 'leaderdb');
    expect(res.status).toBe(200);
    expect((await res.json()).recorded).toBe(true);
    expect(store.items.get('kdb-f').state.adxCreatedDatabases).toEqual(['leaderdb']);
  });

  it('DELETE refuses a configName that is not the one recorded on this item: ZERO detach calls', async () => {
    // Breaking input: another workspace's config on the shared cluster. Detaching the query value would remove it.
    seed('kdb-f', 'kql-database');
    expect((await attach('kdb-f', 'leaderdb')).status).toBe(200);
    const res = await followerDELETE(req('/api/items/kql-database/kdb-f/follower?configName=attcfg-someone-elses-1', 'DELETE'), params('kdb-f'));
    expect(res.status).toBe(409);
    expect(kusto.detachFollowerDatabase).toHaveBeenCalledTimes(0);
    expect(store.items.get('kdb-f').state.isFollower).toBe(true);
  });

  it('DELETE with no configName detaches the recorded one; an item with none recorded is 404 and detaches nothing', async () => {
    seed('kdb-f', 'kql-database');
    expect((await attach('kdb-f', 'leaderdb')).status).toBe(200);
    const cfg = kusto.attach.cfg.configName;
    expect((await followerDELETE(req('/api/items/kql-database/kdb-f/follower', 'DELETE'), params('kdb-f'))).status).toBe(200);
    expect(kusto.detachFollowerDatabase.mock.calls.map((c) => c[0])).toEqual([cfg]);
    seed('kdb-n', 'kql-database');
    const res = await followerDELETE(req('/api/items/kql-database/kdb-n/follower?configName=attcfg-x', 'DELETE'), params('kdb-n'));
    expect(res.status).toBe(404);
    expect(kusto.detachFollowerDatabase).toHaveBeenCalledTimes(1);
  });

  it('the recorded follower database does not make another stored name acceptable', async () => {
    seed('kdb-f', 'kql-database');
    expect((await attach('kdb-f', 'leaderdb')).status).toBe(200);
    const cur = store.items.get('kdb-f').state;
    expect((await patchState('kql-database', 'kdb-f', { ...cur, databaseName: UNENTITLED })).status).toBe(200);
    expect(store.items.get('kdb-f').state.databaseName).toBe(UNENTITLED);
    const res = await tablesGET(req('/api/items/kql-database/kdb-f/tables'), params('kdb-f'));
    expect(res.status).toBe(409);
    expect(kusto.listTables).toHaveBeenCalledTimes(0);
  });

  it('a follow-all attach ("*") records nothing (there is no single database to record)', async () => {
    seed('kdb-f', 'kql-database');
    expect((await attach('kdb-f', '*')).status).toBe(200);
    expect(store.items.get('kdb-f').state.adxCreatedDatabases).toBeUndefined();
  });

  it('a follower attached BEFORE databases were recorded stays a re-pick (ownership of the stored name cannot be verified)', async () => {
    seed('kdb-old', 'kql-database', { isFollower: true, followerConfigName: 'attcfg-leaderdb-x', followerDatabaseName: 'leaderdb', databaseName: 'leaderdb' });
    const res = await tablesGET(req('/api/items/kql-database/kdb-old/tables'), params('kdb-old'));
    expect(res.status).toBe(409);
    expect((await res.json()).needsRepick).toBe(true);
    expect(kusto.listTables).toHaveBeenCalledTimes(0);
  });

  it('detach unrecords the follower database and clears its stored name, so the item can re-attach', async () => {
    seed('kdb-f', 'kql-database');
    expect((await attach('kdb-f', 'leaderdb')).status).toBe(200);
    const cfg = store.items.get('kdb-f').state.followerAttach.configName;
    const d = await followerDELETE(req(`/api/items/kql-database/kdb-f/follower?configName=${cfg}`, 'DELETE'), params('kdb-f'));
    expect(d.status).toBe(200);
    const st = store.items.get('kdb-f').state;
    expect(st.adxCreatedDatabases).toEqual([]);
    expect(st.databaseName).toBeNull();
    expect(st.isFollower).toBe(false);
  });

  it('a follower recorded before the attach record existed detaches only when the cluster shows its config attaching recorded databases', async () => {
    // Breaking input: the same plain keys with NO recorded database. Trusting the plain name detaches it (200).
    seed('kdb-old', 'kql-database', { isFollower: true, followerConfigName: 'attcfg-x', databaseName: 'leaderdb', adxCreatedDatabases: ['leaderdb'] });
    kusto.listAttached.mockImplementationOnce(async () => [{ name: 'attcfg-x', provisioningState: 'Succeeded', attachedDatabaseNames: ['leaderdb'] }] as any);
    const d = await followerDELETE(req('/api/items/kql-database/kdb-old/follower?configName=attcfg-x', 'DELETE'), params('kdb-old'));
    expect(d.status).toBe(200);
    expect(kusto.detachFollowerDatabase.mock.calls.map((c) => c[0])).toEqual(['attcfg-x']);
    expect(store.items.get('kdb-old').state.databaseName).toBeNull();
    seed('kdb-unrec', 'kql-database', { isFollower: true, followerConfigName: 'attcfg-x', databaseName: 'leaderdb' });
    const u = await followerDELETE(req('/api/items/kql-database/kdb-unrec/follower', 'DELETE'), params('kdb-unrec'));
    expect(u.status).toBe(404);
    expect(kusto.detachFollowerDatabase).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 2. kql-queryset editor load + save
// ---------------------------------------------------------------------------
describe('kql-queryset editor', () => {
  const Q = [{ title: 'q1', kql: 'Events | take 1' }];

  it('GET opens with its saved queries, needsRepick and NO database when the stored name has no record', async () => {
    seed('qs-1', 'kql-queryset', { queries: Q });
    expect((await patchState('kql-queryset', 'qs-1', { queries: Q, databaseName: UNENTITLED })).status).toBe(200);
    expect(store.items.get('qs-1').state.databaseName).toBe(UNENTITLED);
    const res = await querysetGET(req('/api/items/kql-queryset/qs-1'), params('qs-1'));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.needsRepick).toBe(true);
    expect('database' in json).toBe(false);
    expect(json.queries).toEqual(Q);
    expect(kusto.executeQueryCached).toHaveBeenCalledTimes(0);
  });

  it("GET still refuses another workspace's database (403): its queries are not served", async () => {
    seed('qs-1', 'kql-queryset', { queries: Q });
    expect((await patchState('kql-queryset', 'qs-1', { queries: Q, databaseName: FOREIGN_WS_DB })).status).toBe(200);
    const res = await querysetGET(req('/api/items/kql-queryset/qs-1'), params('qs-1'));
    expect(res.status).toBe(403);
  });

  it('positive control: a clean queryset opens with a database and no needsRepick', async () => {
    seed('qs-1', 'kql-queryset', { queries: Q });
    const json = await (await querysetGET(req('/api/items/kql-queryset/qs-1'), params('qs-1'))).json();
    expect(json.needsRepick).toBeUndefined();
    expect(json.database).toBe(workspaceDatabaseName(WS)); // #5614g: the queryset's own workspace database, never the platform default
  });

  it('PUT does not store a database name taken from the request body (it used to)', async () => {
    seed('qs-1', 'kql-queryset');
    const res = await querysetPUT(req('/api/items/kql-queryset/qs-1', 'PUT', { queries: Q, databaseName: UNENTITLED }), { params: { id: 'qs-1' } } as any);
    expect(res.status).toBe(200);
    expect(store.items.get('qs-1').state.databaseName).toBeUndefined();
    expect(store.items.get('qs-1').state.queries).toEqual(Q);
  });

  it('PUT clears a stored name the server has no record of, so the editor re-pick completes', async () => {
    seed('qs-1', 'kql-queryset', { queries: Q });
    expect((await patchState('kql-queryset', 'qs-1', { queries: Q, databaseName: UNENTITLED })).status).toBe(200);
    expect((await querysetPUT(req('/api/items/kql-queryset/qs-1', 'PUT', { queries: Q }), { params: { id: 'qs-1' } } as any)).status).toBe(200);
    expect(store.items.get('qs-1').state.databaseName).toBeNull();
    const json = await (await querysetGET(req('/api/items/kql-queryset/qs-1'), params('qs-1'))).json();
    expect(json.needsRepick).toBeUndefined();
    expect(json.database).toBe(workspaceDatabaseName(WS)); // #5614g: the queryset's own workspace database, never the platform default
  });

  it('PUT leaves a recorded database name alone', async () => {
    seed('qs-1', 'kql-queryset', { provisioning: RECEIPT, databaseName: 'ownerdb' });
    expect((await querysetPUT(req('/api/items/kql-queryset/qs-1', 'PUT', { queries: Q }), { params: { id: 'qs-1' } } as any)).status).toBe(200);
    expect(store.items.get('qs-1').state.databaseName).toBe('ownerdb');
  });

  it('positive control: a saved query runs after the re-pick (1 query, on the item database)', async () => {
    seed('qs-1', 'kql-queryset', { queries: Q });
    expect((await patchState('kql-queryset', 'qs-1', { queries: Q, databaseName: UNENTITLED })).status).toBe(200);
    expect((await querysetPUT(req('/api/items/kql-queryset/qs-1', 'PUT', { queries: Q }), { params: { id: 'qs-1' } } as any)).status).toBe(200);
    const res = await querysetRunPOST(req('/api/items/kql-queryset/qs-1/run', 'POST', { queryIdx: 0 }), params('qs-1'));
    expect(res.status).toBe(200);
    expect(kusto.executeQueryCached).toHaveBeenCalledTimes(1);
    expect(kusto.executeQueryCached.mock.calls[0][0]).toBe(workspaceDatabaseName(WS));
  });
});

// ---------------------------------------------------------------------------
// 3. operations-agent bound to an eventhouse
// ---------------------------------------------------------------------------
describe('operations-agent bound to an eventhouse', () => {
  const run = () => opsAgentRunPOST(req('/api/items/operations-agent/oa-1/run', 'POST', { question: 'status?' }), params('oa-1'));

  it('an eventhouse with no database recorded is bound, and the run grounds on its real database', async () => {
    seed('eh-1', 'eventhouse');
    seed('oa-1', 'operations-agent', { eventhouse: 'eh-1' });
    const res = await run();
    expect(res.status).toBe(200);
    expect(autobind.calls).toEqual(['eh-1']);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(1);
    expect(kusto.chatGrounded.mock.calls[0][0].sources[0].name).toBe('ownerdb');
  });

  it('a READ-only caller does NOT trigger provisioning: 409 with an honest message, no bind call, nothing runs', async () => {
    // Breaking input: write authorization denied (reader). Binding without the write check calls autoBindOnOpen.
    authz.denyWrite = true;
    seed('eh-1', 'eventhouse');
    seed('oa-1', 'operations-agent', { eventhouse: 'eh-1' });
    const res = await run();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/edit access/i);
    expect(autobind.calls).toEqual([]);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(0);
  });

  it('positive control: an eventhouse that already has a receipt grounds on it with NO bind', async () => {
    seed('eh-1', 'eventhouse', { provisioning: RECEIPT });
    seed('oa-1', 'operations-agent', { eventhouse: 'eh-1' });
    expect((await run()).status).toBe(200);
    expect(autobind.calls).toEqual([]);
    expect(kusto.chatGrounded.mock.calls[0][0].sources[0].name).toBe('ownerdb');
  });

  it('when binding cannot complete the refusal says so, does not tell the user to open the item, and nothing runs', async () => {
    autobind.impl = async () => ({ bound: null, outcome: { status: 'unavailable', provider: 'adx-database', reason: 'No Azure Data Explorer cluster is wired into the Console (LOOM_KUSTO_CLUSTER_URI).' }, persisted: false });
    seed('eh-1', 'eventhouse');
    seed('oa-1', 'operations-agent', { eventhouse: 'eh-1' });
    const res = await run();
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.needsRepick).toBe(true);
    expect(json.error).toContain('LOOM_KUSTO_CLUSTER_URI');
    expect(json.error).not.toMatch(/open it once/i);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(0);
  });

  it('#5614g: an eventhouse binding that names the platform default database is refused 409, nothing runs', async () => {
    seed('oa-1', 'operations-agent', { eventhouse: 'loomdb-default' });
    const res = await run();
    // Breaks if a bare platform-default name is honoured again (it was: 200 on the platform database).
    expect(res.status).toBe(409);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(0);
  });

  it('a stored database name with no record is NOT bound over: no bind call, 409, nothing runs', async () => {
    seed('eh-1', 'eventhouse');
    expect((await patchState('eventhouse', 'eh-1', { databaseName: UNENTITLED })).status).toBe(200);
    seed('oa-1', 'operations-agent', { eventhouse: 'eh-1' });
    const res = await run();
    expect(res.status).toBe(409);
    expect(autobind.calls).toEqual([]);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(0);
  });
});

// ---------------------------------------------------------------------------
// 4. data-connections keeps `needsRepick` on POST / DELETE
// ---------------------------------------------------------------------------
describe('data-connections refusals', () => {
  const EH = { kind: 'eventhub', eventHubResourceId: '/subscriptions/s/resourceGroups/r/providers/Microsoft.EventHub/namespaces/ns/eventhubs/h', consumerGroup: '$Default', dataFormat: 'JSON', tableName: 'raw' };

  it.each([
    ['POST', () => dcPOST(req('/api/items/kql-database/kdb-1/data-connections', 'POST', EH), params('kdb-1'))],
    ['DELETE', () => dcDELETE(req('/api/items/kql-database/kdb-1/data-connections?name=conn1', 'DELETE'), params('kdb-1'))],
  ])('%s on a stored name with no record: 409 carries needsRepick, and no ARM call is made', async (_m, call) => {
    seed('kdb-1', 'kql-database');
    expect((await patchState('kql-database', 'kdb-1', { databaseName: UNENTITLED })).status).toBe(200);
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).needsRepick).toBe(true);
    expect(kusto.createOrUpdateDataConnection).toHaveBeenCalledTimes(0);
    expect(kusto.deleteDataConnection).toHaveBeenCalledTimes(0);
  });

  it("DELETE on another workspace's database: 403 and no ARM call", async () => {
    seed('kdb-1', 'kql-database');
    expect((await patchState('kql-database', 'kdb-1', { databaseName: FOREIGN_WS_DB })).status).toBe(200);
    const res = await dcDELETE(req('/api/items/kql-database/kdb-1/data-connections?name=conn1', 'DELETE'), params('kdb-1'));
    expect(res.status).toBe(403);
    expect(kusto.deleteDataConnection).toHaveBeenCalledTimes(0);
  });

  it('positive control: DELETE on an item with a receipt deletes on its recorded database', async () => {
    seed('kdb-1', 'kql-database', { provisioning: RECEIPT });
    expect((await patchState('kql-database', 'kdb-1', { provisioning: RECEIPT, databaseName: UNENTITLED })).status).toBe(200);
    const res = await dcDELETE(req('/api/items/kql-database/kdb-1/data-connections?name=conn1', 'DELETE'), params('kdb-1'));
    expect(res.status).toBe(200);
    expect(kusto.deleteDataConnection).toHaveBeenCalledTimes(1);
    expect(kusto.deleteDataConnection.mock.calls[0][0]).toBe('ownerdb');
  });
});

// ---------------------------------------------------------------------------
// 5. A missing item is a 404, never the platform default database
// ---------------------------------------------------------------------------
describe('a kql-database id that names no item for the caller', () => {
  it.each([
    ['GET [id]', () => dbGET(req('/api/items/kql-database/nope'), params('nope'))],
    ['GET tables', () => tablesGET(req('/api/items/kql-database/nope/tables'), params('nope'))],
    ['GET schema-graph', () => graphGET(req('/api/items/kql-database/nope/schema-graph'), params('nope'))],
  ])('%s is 404 and issues ZERO Kusto calls', async (_n, call) => {
    const res = await call();
    expect(res.status).toBe(404);
    expect((await res.json()).ok).toBe(false);
    for (const spy of [kusto.listTables, kusto.getDatabaseDetails, kusto.getDatabaseSchemaJson, kusto.listFunctions, kusto.listMaterializedViews]) {
      expect(spy).toHaveBeenCalledTimes(0);
    }
  });

  it.each([
    ['GET [id]', () => dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1'))],
    ['GET tables', () => tablesGET(req('/api/items/kql-database/kdb-1/tables'), params('kdb-1'))],
    ['GET schema-graph', () => graphGET(req('/api/items/kql-database/kdb-1/schema-graph'), params('kdb-1'))],
  ])('%s: an EXISTING item the caller is not authorized on is 403 with ZERO Kusto calls, and the ladder is asked with read roles', async (_n, call) => {
    // Breaking input: the workspace ladder denies the caller. Reading the item without the ladder answers 200.
    seed('kdb-1', 'kql-database', { provisioning: RECEIPT });
    authz.denyRead = true;
    const res = await call();
    expect(res.status).toBe(403);
    expect(authz.calls.at(-1)).toMatchObject({ itemType: 'kql-database', allowReadRoles: true });
    for (const spy of [kusto.listTables, kusto.getDatabaseDetails, kusto.getDatabaseSchemaJson]) {
      expect(spy).toHaveBeenCalledTimes(0);
    }
  });

  it('positive control: an existing item on the same routes still answers 200', async () => {
    seed('kdb-1', 'kql-database', { provisioning: RECEIPT });
    expect((await dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1'))).status).toBe(200);
    expect((await tablesGET(req('/api/items/kql-database/kdb-1/tables'), params('kdb-1'))).status).toBe(200);
    expect((await graphGET(req('/api/items/kql-database/kdb-1/schema-graph'), params('kdb-1'))).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// 6. Seam rows: each route refuses a stored name the item has no record of
// ---------------------------------------------------------------------------
type Row = {
  name: string;
  call: () => Promise<Response>;
  /** Every spy that would be reached with the stored name if the check were reverted at this site. */
  spies: () => Array<{ mock: { calls: unknown[][] } }>;
  /** The database name the positive control's FIRST call to `spy` carries. */
  hit: () => { mock: { calls: unknown[][] } };
};
const rows: Row[] = [
  {
    name: 'kql-database [id] GET',
    call: () => dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1')),
    spies: () => [kusto.listTables, kusto.getDatabaseDetails],
    hit: () => kusto.listTables,
  },
  {
    name: 'kql-database schema-graph',
    call: () => graphGET(req('/api/items/kql-database/kdb-1/schema-graph'), params('kdb-1')),
    spies: () => [kusto.getDatabaseSchemaJson, kusto.listMaterializedViews],
    hit: () => kusto.getDatabaseSchemaJson,
  },
  {
    name: 'kql-database assist',
    call: () => dbAssistPOST(req('/api/items/kql-database/kdb-1/assist', 'POST', { mode: 'generate', prompt: 'x' }), params('kdb-1')),
    spies: () => [kusto.getDatabaseSchemaJson],
    hit: () => kusto.getDatabaseSchemaJson,
  },
  {
    name: 'kql-database data-connections GET',
    call: () => dcGET(req('/api/items/kql-database/kdb-1/data-connections'), params('kdb-1')),
    spies: () => [kusto.listDataConnections, kusto.listTables],
    hit: () => kusto.listDataConnections,
  },
];

describe.each(rows)('seam: $name', (row) => {
  it.each([
    ['an unrecorded dedicated database', UNENTITLED, 409],
    ["another workspace's shared database", FOREIGN_WS_DB, 403],
  ])('refuses %s with ZERO backend calls', async (_l, stored, status) => {
    seed('kdb-1', 'kql-database');
    expect((await patchState('kql-database', 'kdb-1', { databaseName: stored })).status).toBe(200);
    expect(store.items.get('kdb-1').state.databaseName).toBe(stored);
    const res = await row.call();
    expect(res.status).toBe(status);
    const json = await res.json();
    expect(json.ok).toBe(false);
    if (status === 409) expect(json.needsRepick).toBe(true);
    for (const s of row.spies()) expect(s.mock.calls).toHaveLength(0);
  });

  it('positive control: the recorded database is used, even after another name is PATCHed in', async () => {
    seed('kdb-1', 'kql-database', { provisioning: RECEIPT });
    expect((await patchState('kql-database', 'kdb-1', { provisioning: RECEIPT, databaseName: UNENTITLED })).status).toBe(200);
    const res = await row.call();
    expect(res.status).toBe(200);
    const calls = row.hit().mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0][0]).toBe('ownerdb');
  });
});
