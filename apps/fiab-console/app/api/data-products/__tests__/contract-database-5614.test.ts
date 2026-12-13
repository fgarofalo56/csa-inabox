/**
 * #5614 (item 6e-b) - data-contract, data-product contract quality, and the
 * .pbids export resolve their database from the workspace's recorded KQL items.
 *
 * THE SEAM UNDER TEST. The real `PATCH /api/cosmos-items/[type]/[id]` handler
 * writes `state.databaseName` onto an item; the real data-contract introspect /
 * quality routes, the data-product contract-quality route and the .pbids route
 * then read that SAME in-memory store. Only the Azure edges are faked: Cosmos
 * (an in-memory store with a query filter honouring the `@id/@t/@types/@w`
 * parameters the real resolvers send), the workspace ladder (admits the caller)
 * and Kusto / the quality engine (spies that count calls). The resolvers under
 * test are the real ones.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - refusal tests: a stored / requested name no KQL item of the workspace
 *     records (`kql_unrecorded_db`) or another workspace's `loomws_*` database.
 *     If a route went back to using the name as given, `getTableSchema` /
 *     `runContractQuality` / `listTables` would be called with it and the
 *     `toHaveBeenCalledTimes(0)` assertions fail.
 *   - the cross-workspace arm: `otherdb` IS recorded, but by a KQL item of ANOTHER
 *     workspace; a resolver that searched every workspace would admit it.
 *   - positive controls: a name recorded by an authorized same-workspace KQL item
 *     (`ownerdb`), and the workspace's own `loomws_<ws>` database, still run. An
 *     over-broad refusal fails the call-count / database-name assertions.
 *   - the PATCH precondition (200 + the name read back) fails if the write path
 *     starts refusing the name, which would make the refusals vacuous.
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
          const p: Record<string, any> = {};
          for (const x of q.parameters || []) p[x.name] = x.value;
          let r = [...store.items.values()];
          if (p['@id'] !== undefined) r = r.filter((i) => i.id === p['@id']);
          if (p['@t'] !== undefined) r = r.filter((i) => i.itemType === p['@t']);
          if (p['@types']) r = r.filter((i) => (p['@types'] as string[]).includes(i.itemType));
          if (p['@w'] !== undefined) r = r.filter((i) => i.workspaceId === p['@w']);
          return { resources: r };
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
vi.mock('@/lib/auth/workspace-guard', () => ({
  authorizeItemWorkspace: vi.fn(async () => null),
  authorizeWorkspace: vi.fn(async () => null),
}));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<any>()),
  loadOwnedItem: async (id: string, type: string) => {
    const i = store.items.get(id);
    return i && i.itemType === type ? i : null;
  },
  updateOwnedItem: async () => null,
}));
vi.mock('@/lib/azure/dq-run-store', () => ({ appendDqRun: vi.fn(async () => {}), listDqRuns: vi.fn(async () => []) }));

const quality = vi.hoisted(() => ({
  runContractQuality: vi.fn(async (_db: string, _t: string, _e: unknown[]) => ({
    results: [], passed: 0, failed: 0, warnings: 0, errored: 0, evaluated: 0, score: null, computedAt: 'now',
  })),
}));
vi.mock('@/lib/azure/data-quality-client', () => ({
  adxConfigGate: () => null,
  runContractQuality: quality.runContractQuality,
}));
const kusto = vi.hoisted(() => ({
  getTableSchema: vi.fn(async (_db: string, _t: string) => ({ OrderedColumns: [{ Name: 'c', CslType: 'string' }] })),
  listTables: vi.fn(async (_db: string) => [{ name: 'T' }]),
  listDatabases: vi.fn(async () => [{ name: 'ownerdb' }, { name: 'kql_unrecorded_db' }, { name: 'loomws_someone_else' }]),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  KustoError: class extends Error { status = 502; },
  defaultDatabase: () => 'loomdb-default',
  clusterUri: () => 'https://adx.example.net',
  normalizeClusterUri: (u: string) => u || '',
  getTableSchema: kusto.getTableSchema,
  listTables: kusto.listTables,
  listDatabases: kusto.listDatabases,
}));
vi.mock('@/lib/azure/synapse-sql-client', () => ({ serverlessEndpoint: () => 'x', dedicatedTarget: () => ({}) }));

import { PATCH } from '../../cosmos-items/[type]/[id]/route';
import { POST as introspectPOST } from '../../items/data-contract/[id]/introspect/route';
import { GET as qualityGET, POST as qualityPOST } from '../../items/data-contract/[id]/quality/route';
import { POST as contractQualityPOST } from '../[id]/contract-quality/route';
import { GET as pbidsGET } from '../../items/[type]/[id]/pbids/route';

const req = (url: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://console.test${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });

const KQL_OWNER = { status: 'created', secondaryIds: { database: 'ownerdb' } };
const CONTRACT_STATE = {
  databaseTable: 'T',
  contract: { quality: [{ id: 'e1', rule: 'not_null', column: 'c', severity: 'error' }] },
};

function seedKql(id: string, workspaceId: string, db: string, itemType = 'kql-database') {
  store.items.set(id, {
    id, itemType, workspaceId, displayName: `kql ${id}`, createdAt: 'x', updatedAt: 'x',
    state: { provisioning: { status: 'created', secondaryIds: { database: db } } },
  });
}
function seed(id: string, itemType: string, state: Record<string, unknown> = {}) {
  store.items.set(id, { id, itemType, workspaceId: WS, displayName: 'Item', state, createdAt: 'x', updatedAt: 'x' });
}
/** The writer: the real cosmos-items PATCH, replacing `state` wholesale. */
async function patchState(itemType: string, id: string, state: Record<string, unknown>) {
  const res = await PATCH(req(`/api/cosmos-items/${itemType}/${id}`, 'PATCH', { state }), { params: { type: itemType, id } } as any);
  // Precondition: the write really lands, so a refusal is about the READER.
  expect(res.status).toBe(200);
  expect(store.items.get(id).state.databaseName).toBe(state.databaseName);
}

const UNENTITLED = 'kql_unrecorded_db';
/** Another workspace's shared database, built by the real naming function (not transcribed). */
const FOREIGN = workspaceDatabaseName('ws-someone-else');

const callIntrospect = (body: unknown = {}) =>
  introspectPOST(req('/api/items/data-contract/dc-1/introspect', 'POST', body), { params: Promise.resolve({ id: 'dc-1' }) } as any);
const callQualityPost = () =>
  qualityPOST(req('/api/items/data-contract/dc-1/quality', 'POST', {}), { params: Promise.resolve({ id: 'dc-1' }) } as any);
const callQualityGet = (qs = '') =>
  qualityGET(req(`/api/items/data-contract/dc-1/quality${qs}`), { params: Promise.resolve({ id: 'dc-1' }) } as any);
const callContractQuality = () =>
  contractQualityPOST(req('/api/data-products/dp-1/contract-quality', 'POST', {}), { params: Promise.resolve({ id: 'dp-1' }) } as any);
const callPbids = () =>
  pbidsGET(req('/api/items/kql-database/kq-1/pbids'), { params: Promise.resolve({ type: 'kql-database', id: 'kq-1' }) } as any);

beforeEach(() => {
  vi.clearAllMocks();
  store.items.clear();
  session.current = SESSION;
  seedKql('kql-owner', WS, 'ownerdb');
  // Recorded, but by ANOTHER workspace's item: must never entitle ws-1.
  seedKql('kql-other-ws', 'ws-2', 'otherdb');
});

describe.each([
  ['an unrecorded dedicated database', UNENTITLED, 409],
  ["another workspace's shared database", FOREIGN, 403],
  ["a database recorded only by another workspace's KQL item", 'otherdb', 409],
] as const)('a contract naming %s', (_label, stored, expectedStatus) => {
  beforeEach(async () => {
    seed('dc-1', 'data-contract', { ...CONTRACT_STATE });
    await patchState('data-contract', 'dc-1', { ...CONTRACT_STATE, databaseName: stored });
    seed('dp-1', 'data-product', { ...CONTRACT_STATE });
    await patchState('data-product', 'dp-1', { ...CONTRACT_STATE, databaseName: stored });
  });

  it('introspect (stored name) is refused with ZERO Kusto calls', async () => {
    const res = await callIntrospect({});
    expect(res.status).toBe(expectedStatus);
    expect((await res.json()).ok).toBe(false);
    expect(kusto.getTableSchema).toHaveBeenCalledTimes(0);
  });

  it('quality POST is refused with ZERO quality-engine calls', async () => {
    const res = await callQualityPost();
    expect(res.status).toBe(expectedStatus);
    expect((await res.json()).ok).toBe(false);
    expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
  });

  it('quality GET (meta) is refused', async () => {
    expect((await callQualityGet()).status).toBe(expectedStatus);
  });

  it('data-product contract-quality POST is refused with ZERO quality-engine calls', async () => {
    const res = await callContractQuality();
    expect(res.status).toBe(expectedStatus);
    expect((await res.json()).ok).toBe(false);
    expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
  });

  it('.pbids export for a KQL item naming it is refused', async () => {
    seed('kq-1', 'kql-database', {});
    await patchState('kql-database', 'kq-1', { databaseName: stored });
    const res = await callPbids();
    expect(res.status).toBe(expectedStatus);
    expect(kusto.getTableSchema).toHaveBeenCalledTimes(0);
  });
});

describe('a database named in the request body', () => {
  beforeEach(() => { seed('dc-1', 'data-contract', { ...CONTRACT_STATE }); });

  it.each([[UNENTITLED, 409], [FOREIGN, 403]] as const)('introspect body.database=%s is refused with ZERO Kusto calls', async (name, status) => {
    const res = await callIntrospect({ database: name });
    expect(res.status).toBe(status);
    expect(kusto.getTableSchema).toHaveBeenCalledTimes(0);
  });

  it('quality ?browse=tables&database=<unrecorded> lists no tables and issues no Kusto call', async () => {
    const res = await callQualityGet(`?browse=tables&database=${UNENTITLED}`);
    expect(res.status).toBe(409);
    expect(kusto.listTables).toHaveBeenCalledTimes(0);
  });

  it('quality ?browse=databases offers ONLY the workspace database + recorded ones', async () => {
    const res = await callQualityGet('?browse=databases');
    expect(res.status).toBe(200);
    const { databases } = await res.json();
    // Exact set: the workspace's own database + the one ws-1's KQL item records.
    expect([...databases].sort()).toEqual([workspaceDatabaseName(WS), 'ownerdb'].sort());
    expect(databases).not.toContain(UNENTITLED);
    expect(databases).not.toContain('otherdb');
  });
});

describe('positive controls: an entitled database still works', () => {
  it.each([['a database a same-workspace KQL item records', 'ownerdb'], ["the workspace's own database", workspaceDatabaseName(WS)]])(
    'introspect, quality and data-product quality run against %s',
    async (_l, name) => {
      seed('dc-1', 'data-contract', { ...CONTRACT_STATE });
      await patchState('data-contract', 'dc-1', { ...CONTRACT_STATE, databaseName: name });
      seed('dp-1', 'data-product', { ...CONTRACT_STATE });
      await patchState('data-product', 'dp-1', { ...CONTRACT_STATE, databaseName: name });

      expect((await callIntrospect({})).status).toBe(200);
      expect(kusto.getTableSchema).toHaveBeenCalledTimes(1);
      expect(kusto.getTableSchema.mock.calls[0].slice(0, 2)).toEqual([name, 'T']);

      expect((await callQualityPost()).status).toBe(200);
      expect((await callContractQuality()).status).toBe(200);
      expect(quality.runContractQuality).toHaveBeenCalledTimes(2);
      expect(quality.runContractQuality.mock.calls.map((c) => c[0])).toEqual([name, name]);
    },
  );

  it('a contract naming no database still runs against the platform default', async () => {
    seed('dc-1', 'data-contract', { ...CONTRACT_STATE });
    expect((await callQualityPost()).status).toBe(200);
    expect(quality.runContractQuality.mock.calls[0][0]).toBe('loomdb-default');
  });

  it('.pbids export for a KQL item with a recorded database names that database', async () => {
    seed('kq-1', 'kql-database', { provisioning: KQL_OWNER });
    const res = await callPbids();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('ownerdb');
  });
});
