/**
 * #5614 (item 6e-c) - a follower attach is confirmed and recorded server-side.
 *
 * THE SEAM UNDER TEST. The real `PATCH /api/cosmos-items/[type]/[id]` handler, the
 * real follower route and the real item routes share ONE in-memory item store. Only
 * the Azure edges are faked: Cosmos, the workspace ladder, and Kusto / ARM. The fake
 * ARM keeps a map of attach configurations whose state the test advances, which is
 * what a minutes-long attach looks like to the platform.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - deferred confirm: a config that is `Accepted` at POST and `Succeeded` later.
 *     Without the read-time confirm the tables route stays 409 and `listTables` is
 *     never called with `leaderdb`.
 *   - Failed: a config that ends `Failed`. A record that is never cleared leaves
 *     `followerAttach` set and `detachFollowerDatabase` uncalled.
 *   - PATCH: `followerAttach` / `followerConfigName` / `followerDatabaseName` pointed
 *     at another config. If any of them steers DELETE or the confirm, `detach` is
 *     called with `attcfg-elsewhere` or `elsewhere-db` is recorded.
 *   - ARM-reported names: a Succeeded config reporting `[leaderdb, elsewhere-db]` or
 *     only `[other]`. Taking the requested or stored name instead of ARM's report
 *     records `elsewhere-db` or `leaderdb` respectively.
 *   - leader fence: a leader in another subscription. Without the fence the attach
 *     is made (`attachFollowerDatabase` called once instead of 0).
 *   - re-POST: a second POST while pending. A 409 (name now exists) or a second PUT
 *     fails the status / call-count assertions.
 *   - cost guard: an item with no pending attach. Any listAttached call fails `0`.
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
import { POST as followerPOST, DELETE as followerDELETE } from '../../kql-database/[id]/follower/route';

const req = (url: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://console.test${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) } as any);
const seed = (id: string, state: Record<string, unknown> = {}) => {
  const item = { id, itemType: 'kql-database', workspaceId: WS, displayName: 'Telemetry', state, createdAt: 'x', updatedAt: 'x' };
  store.items.set(id, item);
  return item;
};
const patchState = (id: string, state: Record<string, unknown>) =>
  PATCH(req(`/api/cosmos-items/kql-database/${id}`, 'PATCH', { state }), { params: { type: 'kql-database', id } } as any);

const LEADER = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg/providers/Microsoft.Kusto/clusters/leader1';
const OTHER_SUB_LEADER = '/subscriptions/00000000-0000-0000-0000-0000000000ff/resourceGroups/rg/providers/Microsoft.Kusto/clusters/leader9';
const OTHER_RG_LEADER = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-x/providers/Microsoft.Kusto/clusters/leader8';

/** The fake cluster: attach configurations by name, advanced by the test. */
const arm = { configs: new Map<string, { state: string; names: string[] }>() };
const finish = (name: string, state: string, names: string[]) => arm.configs.set(name, { state, names });
const attach = (id: string, databaseName = 'leaderdb', leader = LEADER) =>
  followerPOST(req(`/api/items/kql-database/${id}/follower`, 'POST', { leaderClusterResourceId: leader, databaseName }), params(id));
const rec = (id: string) => store.items.get(id).state.followerAttach;

beforeEach(() => {
  vi.clearAllMocks();
  store.items.clear();
  arm.configs.clear();
  session.current = SESSION;
  autobind.calls.length = 0;
  autobind.impl = async () => ({ bound: null, outcome: { status: 'skipped' }, persisted: false });
  authz.denyRead = false;
  authz.denyWrite = false;
  kusto.listDatabases.mockImplementation(async () => []);
  kusto.attachFollowerDatabase.mockImplementation(async (a: any) => {
    arm.configs.set(a.configName, { state: 'Accepted', names: [] });
    return { provisioningState: 'Accepted', id: 'arm-id' };
  });
  kusto.listAttached.mockImplementation(async () =>
    [...arm.configs].map(([name, c]) => ({ name, provisioningState: c.state, attachedDatabaseNames: c.names })) as any);
  kusto.detachFollowerDatabase.mockImplementation(async (n: string) => { arm.configs.delete(n); });
});

describe('a pending follower attach is confirmed when the item is read', () => {
  it('202 at POST, Succeeded later: the next read records the database and the tables route serves it (positive control)', async () => {
    // Breaking input: no read-time confirm. The tables route then stays 409 and never lists leaderdb.
    seed('kdb-1');
    const res = await attach('kdb-1');
    expect(res.status).toBe(202);
    expect(store.items.get('kdb-1').state.adxCreatedDatabases).toBeUndefined();
    expect(rec('kdb-1')).toMatchObject({ status: 'pending', databaseName: 'leaderdb', leaderClusterResourceId: LEADER });
    finish(rec('kdb-1').configName, 'Succeeded', ['leaderdb']);
    const t = await tablesGET(req('/api/items/kql-database/kdb-1/tables'), params('kdb-1'));
    expect(t.status).toBe(200);
    expect(kusto.listTables.mock.calls.map((c) => c[0])).toEqual(['leaderdb']);
    const st = store.items.get('kdb-1').state;
    expect(st.adxCreatedDatabases).toEqual(['leaderdb']);
    expect(st.databaseName).toBe('leaderdb');
    expect(rec('kdb-1').status).toBe('attached');
  });

  it('a read while still Creating records nothing and keeps the attach pending (one ARM read)', async () => {
    seed('kdb-1');
    await attach('kdb-1');
    kusto.listAttached.mockClear();
    const res = await dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1'));
    expect((await res.json()).followerAttachStatus).toBe('pending');
    expect(kusto.listAttached).toHaveBeenCalledTimes(1);
    expect(store.items.get('kdb-1').state.adxCreatedDatabases).toBeUndefined();
    expect(rec('kdb-1').status).toBe('pending');
  });

  it('Failed later: the pending record is cleared, nothing is recorded, the unusable config is detached', async () => {
    // Breaking input: a Failed config. A record that is never cleared keeps followerAttach set.
    seed('kdb-1');
    await attach('kdb-1');
    const cfg = rec('kdb-1').configName;
    finish(cfg, 'Failed', []);
    await dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1'));
    const st = store.items.get('kdb-1').state;
    expect(st.followerAttach).toBeNull();
    expect(st.adxCreatedDatabases).toBeUndefined();
    expect(st.isFollower).toBe(false);
    expect(kusto.detachFollowerDatabase.mock.calls.map((c) => c[0])).toEqual([cfg]);
  });

  it('ARM reports a DIFFERENT name than requested: nothing is recorded', async () => {
    // Breaking input: Succeeded with names [other]. Recording the requested name records leaderdb.
    seed('kdb-1');
    await attach('kdb-1');
    finish(rec('kdb-1').configName, 'Succeeded', ['other']);
    await dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1'));
    const st = store.items.get('kdb-1').state;
    expect(st.adxCreatedDatabases).toBeUndefined();
    expect(st.databaseName).toBeUndefined();
    expect(st.followerAttach).toBeNull();
  });

  it('a read with NO pending attach makes ZERO ARM calls', async () => {
    // Breaking input: an item with no followerAttach. An unconditional reconcile calls listAttached.
    seed('kdb-1', { adxCreatedDatabases: ['leaderdb'], databaseName: 'leaderdb' });
    await dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1'));
    await tablesGET(req('/api/items/kql-database/kdb-1/tables'), params('kdb-1'));
    expect(kusto.listAttached).toHaveBeenCalledTimes(0);
    expect(kusto.detachFollowerDatabase).toHaveBeenCalledTimes(0);
  });

  it('a follower recorded before the attach record existed keeps working (no ARM call on read)', async () => {
    seed('kdb-old', { isFollower: true, followerConfigName: 'attcfg-x', adxCreatedDatabases: ['leaderdb'], databaseName: 'leaderdb' });
    const t = await tablesGET(req('/api/items/kql-database/kdb-old/tables'), params('kdb-old'));
    expect(t.status).toBe(200);
    expect(kusto.listTables.mock.calls.map((c) => c[0])).toEqual(['leaderdb']);
    expect(kusto.listAttached).toHaveBeenCalledTimes(0);
  });
});

describe('the follower record cannot be written through the item PATCH', () => {
  it('a PATCH that changes followerAttach is refused and the record is unchanged', async () => {
    // Breaking input: followerAttach.configName = attcfg-elsewhere. Without the key in the protected list the write lands.
    seed('kdb-1');
    await attach('kdb-1');
    const before = JSON.stringify(rec('kdb-1'));
    const cur = store.items.get('kdb-1').state;
    const res = await patchState('kdb-1', { ...cur, followerAttach: { ...cur.followerAttach, configName: 'attcfg-elsewhere' } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(rec('kdb-1'))).toBe(before);
  });

  it('a PATCH that omits followerAttach keeps it', async () => {
    seed('kdb-1');
    await attach('kdb-1');
    const before = JSON.stringify(rec('kdb-1'));
    const { followerAttach: _drop, ...rest } = store.items.get('kdb-1').state;
    expect((await patchState('kdb-1', { ...rest, note: 'x' })).status).toBe(200);
    expect(JSON.stringify(rec('kdb-1'))).toBe(before);
  });

  it('plain followerConfigName / followerDatabaseName written by PATCH steer neither DELETE nor the confirm', async () => {
    // Breaking input: plain keys naming attcfg-elsewhere / elsewhere-db. DELETE detaching the plain name, or the
    // confirm recording the plain database, fails the assertions below.
    seed('kdb-1');
    await attach('kdb-1');
    const cfg = rec('kdb-1').configName;
    const cur = store.items.get('kdb-1').state;
    expect((await patchState('kdb-1', { ...cur, followerConfigName: 'attcfg-elsewhere', followerDatabaseName: 'elsewhere-db' })).status).toBe(200);
    expect(store.items.get('kdb-1').state.followerConfigName).toBe('attcfg-elsewhere'); // the PATCH did land
    finish(cfg, 'Succeeded', ['leaderdb', 'elsewhere-db']);
    await dbGET(req('/api/items/kql-database/kdb-1'), params('kdb-1'));
    expect(store.items.get('kdb-1').state.adxCreatedDatabases).toEqual(['leaderdb']);
    const del = await followerDELETE(req('/api/items/kql-database/kdb-1/follower', 'DELETE'), params('kdb-1'));
    expect(del.status).toBe(200);
    expect(kusto.detachFollowerDatabase.mock.calls.map((c) => c[0])).toEqual([cfg]);
  });

  it('plain followerConfigName alone (no recorded database) detaches nothing', async () => {
    seed('kdb-1', { isFollower: true, followerConfigName: 'attcfg-elsewhere' });
    arm.configs.set('attcfg-elsewhere', { state: 'Succeeded', names: ['their-db'] });
    const del = await followerDELETE(req('/api/items/kql-database/kdb-1/follower', 'DELETE'), params('kdb-1'));
    expect(del.status).toBe(404);
    expect(kusto.detachFollowerDatabase).toHaveBeenCalledTimes(0);
  });
});

describe('the leader cluster must be one the deployment allows', () => {
  it('a leader in another subscription is refused (403) with ZERO attach calls', async () => {
    // Breaking input: OTHER_SUB_LEADER. Without the fence the attach PUT is made.
    seed('kdb-1');
    const res = await attach('kdb-1', 'leaderdb', OTHER_SUB_LEADER);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('not one this deployment allows');
    expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(0);
    expect(store.items.get('kdb-1').state.followerAttach).toBeUndefined();
  });

  it('a leader in the SAME subscription but another resource group is refused (403) with ZERO attach calls', async () => {
    // Breaking input: OTHER_RG_LEADER differs from LEADER only in the resource group
    // (`rg-x` vs `rg`). A fence that compares only the subscription, or matches the RG
    // as a prefix, attaches it.
    seed('kdb-1');
    const res = await attach('kdb-1', 'leaderdb', OTHER_RG_LEADER);
    expect(res.status).toBe(403);
    expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(0);
    expect(store.items.get('kdb-1').state.followerAttach).toBeUndefined();
  });

  it('the same leader listed in LOOM_KUSTO_FOLLOWER_LEADERS (any case) is attached (positive control)', async () => {
    seed('kdb-1');
    process.env.LOOM_KUSTO_FOLLOWER_LEADERS = `x, ${OTHER_SUB_LEADER.toUpperCase()}`;
    try {
      const res = await attach('kdb-1', 'leaderdb', OTHER_SUB_LEADER);
      expect(res.status).toBe(202);
      expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.LOOM_KUSTO_FOLLOWER_LEADERS;
    }
  });
});

describe('a second POST while the attach is pending', () => {
  it('reports the pending attach: no 409, no second attach', async () => {
    // Breaking input: re-POST of the same name. The name now exists on the cluster, so a pre-flight-first order gives 409.
    seed('kdb-1');
    expect((await attach('kdb-1')).status).toBe(202);
    kusto.listDatabases.mockImplementation(async () => [{ name: 'leaderdb' }]);
    const again = await attach('kdb-1');
    expect(again.status).toBe(202);
    const json = await again.json();
    expect(json.pending).toBe(true);
    expect(json.message).toContain('No second attach');
    expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(1);
  });

  it('a different database while one is pending is refused (409), still one attach', async () => {
    seed('kdb-1');
    await attach('kdb-1');
    expect((await attach('kdb-1', 'otherdb')).status).toBe(409);
    expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(1);
  });

  it('a POST once the attach has completed records it and answers 200', async () => {
    seed('kdb-1');
    await attach('kdb-1');
    finish(rec('kdb-1').configName, 'Succeeded', ['leaderdb']);
    const res = await attach('kdb-1');
    expect(res.status).toBe(200);
    expect((await res.json()).recorded).toBe(true);
    expect(kusto.attachFollowerDatabase).toHaveBeenCalledTimes(1);
  });
});
