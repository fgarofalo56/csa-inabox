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
vi.mock('@/lib/auth/session', () => ({ getSession: () => session.current, tenantScopeId: () => 'tid-1' }));

const store = vi.hoisted(() => ({ items: new Map<string, any>() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  // Edges the certify / status routes touch around the code under test.
  workspacesContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: [{ tenantId: 'tid-owner' }] }) }) },
  }),
  tenantSettingsContainer: async () => ({
    item: () => ({ read: async () => { throw Object.assign(new Error('nf'), { code: 404 }); } }),
  }),
  auditLogContainer: async () => ({ items: { create: async () => ({}) } }),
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
/** Item ids whose `authorizeItemWorkspace` is DENIED (every other id is allowed). */
const denied = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock('@/lib/auth/workspace-guard', () => ({
  authorizeItemWorkspace: vi.fn(async (_s: any, o: { itemId?: string }) =>
    (o?.itemId && denied.ids.has(o.itemId) ? new Response('denied', { status: 403 }) : null)),
  authorizeWorkspace: vi.fn(async () => null),
}));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<any>()),
  loadOwnedItem: async (id: string, type: string) => {
    const i = store.items.get(id);
    return i && i.itemType === type ? i : null;
  },
  // Persists like the real one so a test can read back what the route recorded.
  updateOwnedItem: async (id: string, type: string, _oid: string, patch: { state?: Record<string, unknown> }) => {
    const i = store.items.get(id);
    if (!i || i.itemType !== type) return null;
    const next = { ...i, ...(patch.state ? { state: patch.state } : {}) };
    store.items.set(id, next);
    return next;
  },
}));
vi.mock('@/lib/azure/loom-data-products-search', () => ({
  upsertDataProductDoc: vi.fn(async () => {}),
  docForDataProduct: () => ({}),
}));
vi.mock('@/lib/azure/dq-run-store', () => ({ appendDqRun: vi.fn(async () => {}), listDqRuns: vi.fn(async () => []) }));

const quality = vi.hoisted(() => ({
  computeDqScore: vi.fn(async (_tenant: string, _db: string, _tables: string[], _o?: unknown) => ({
    score: 100, ruleCount: 1, passingRules: 1, breakdown: [] as unknown[], computedAt: 'now',
  })),
  runContractQuality: vi.fn(async (_db: string, _t: string, _e: unknown[]) => ({
    results: [], passed: 0, failed: 0, warnings: 0, errored: 0, evaluated: 0, score: null, computedAt: 'now',
  })),
}));
vi.mock('@/lib/azure/data-quality-client', () => ({
  adxConfigGate: () => null,
  computeDqScore: quality.computeDqScore,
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
import { POST as certifyPOST } from '../[id]/certify/route';
import { POST as statusPOST } from '../[id]/status/route';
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
  denied.ids.clear();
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

describe('#5614g: a contract / data product storing the platform default database', () => {
  beforeEach(async () => {
    seed('dc-1', 'data-contract', { ...CONTRACT_STATE });
    await patchState('data-contract', 'dc-1', { ...CONTRACT_STATE, databaseName: 'loomdb-default' });
    seed('dp-1', 'data-product', { ...CONTRACT_STATE });
    await patchState('data-product', 'dp-1', { ...CONTRACT_STATE, databaseName: 'loomdb-default' });
  });

  // Breaks if the platform default is admitted for a workspace item again (each was 200).
  it('introspect, quality and data-product quality are all refused 403 with zero Kusto calls', async () => {
    expect((await callIntrospect({})).status).toBe(403);
    expect((await callQualityPost()).status).toBe(403);
    expect((await callContractQuality()).status).toBe(403);
    expect(kusto.getTableSchema).toHaveBeenCalledTimes(0);
    expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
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

  it('quality ?browse=databases offers the workspace database + recorded ones, and NOT the platform default', async () => {
    const res = await callQualityGet('?browse=databases');
    expect(res.status).toBe(200);
    const { databases, platformDefault } = await res.json();
    // #5614g exact set: the workspace's own database and the one ws-1's KQL item
    // records. Breaks if the platform default is offered again (it was always listed).
    expect([...databases].sort()).toEqual([workspaceDatabaseName(WS), 'ownerdb'].sort());
    expect(databases).not.toContain('loomdb-default');
    expect(platformDefault).toBeUndefined();
    expect(databases).not.toContain(UNENTITLED);
    expect(databases).not.toContain('otherdb');
  });

  it('introspect with a body naming the platform default is refused 403 with zero Kusto calls', async () => {
    seed('dc-1', 'data-contract', { ...CONTRACT_STATE });
    const res = await callIntrospect({ database: 'loomdb-default', table: 'T' });
    // Breaks if the platform default is admitted for a workspace item again (was 200).
    expect(res.status).toBe(403);
    expect(kusto.getTableSchema).toHaveBeenCalledTimes(0);
  });

  it('quality ?browse=tables&database=<platform default> is refused 403 with zero Kusto calls', async () => {
    seed('dc-1', 'data-contract', { ...CONTRACT_STATE });
    const res = await callQualityGet('?browse=tables&database=loomdb-default');
    expect(res.status).toBe(403);
    expect(kusto.listTables).toHaveBeenCalledTimes(0);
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

  it("a contract naming no database runs against the workspace's own database, not the platform default", async () => {
    seed('dc-1', 'data-contract', { ...CONTRACT_STATE });
    expect((await callQualityPost()).status).toBe(200);
    expect(quality.runContractQuality.mock.calls[0][0]).toBe(workspaceDatabaseName(WS));
  });

  it('.pbids export for a KQL item with a recorded database names that database', async () => {
    seed('kq-1', 'kql-database', { provisioning: KQL_OWNER });
    const res = await callPbids();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('ownerdb');
  });
});

// ---------------------------------------------------------------------------
// Certification (measure-dq) and publish (contract gate) drive the REAL routes
// with the REAL `resolveContractDatabase`.
// ---------------------------------------------------------------------------
const PRODUCT_STATE = {
  ...CONTRACT_STATE,
  datasets: [{ name: 'T' }],
  accessModel: 'self-serve',
  domain: 'sales',
};
const callMeasureDq = () =>
  certifyPOST(req('/api/data-products/dp-1/certify', 'POST', { action: 'measure-dq' }), { params: { id: 'dp-1' } } as any);
const callPublish = () =>
  statusPOST(req('/api/data-products/dp-1/status', 'POST', { status: 'PUBLISHED' }), { params: { id: 'dp-1' } } as any);

async function seedProduct(databaseName: string) {
  seed('dp-1', 'data-product', { ...PRODUCT_STATE });
  await patchState('data-product', 'dp-1', { ...PRODUCT_STATE, databaseName });
}

describe('certification measure-dq targets only an entitled database', () => {
  it.each([[UNENTITLED, 'an unrecorded name'], [FOREIGN, "another workspace's database"]])(
    'stored databaseName=%s (%s): the DQ engine is called 0 times and nothing is certified',
    async (stored) => {
      await seedProduct(stored);
      const res = await callMeasureDq();
      const body = await res.json();
      // BREAKS IF: certification-dq.ts measureCertificationDq uses resolveDqTarget
      // (the unchecked shape) -> computeDqScore runs against `stored`.
      expect(quality.computeDqScore).toHaveBeenCalledTimes(0);
      expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
      expect(body.dq.score).toBeNull();
      expect(body.dq.gate).toMatch(/Data quality was not measured/);
      expect(store.items.get('dp-1').state.certificationState).not.toBe('certified');
    },
  );

  it('positive control: an entitled database is measured against that database', async () => {
    await seedProduct('ownerdb');
    const body = await (await callMeasureDq()).json();
    // BREAKS IF: the entitlement gate refuses an entitled name (the arm above would pass by doing nothing).
    expect(quality.computeDqScore).toHaveBeenCalledTimes(1);
    expect(quality.computeDqScore.mock.calls[0][1]).toBe('ownerdb');
    expect(body.dq.score).toBe(100);
  });
});

describe('publish (contract gate) runs the validator only against an entitled database', () => {
  it.each([[UNENTITLED, 'an unrecorded name'], [FOREIGN, "another workspace's database"]])(
    'stored databaseName=%s (%s): 0 Kusto/quality calls; gate skips (database_not_entitled)',
    async (stored) => {
      await seedProduct(stored);
      const res = await callPublish();
      // BREAKS IF: contract-gate.ts runs runContractQuality without resolveContractDatabase.
      expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
      expect(kusto.getTableSchema).toHaveBeenCalledTimes(0);
      expect(kusto.listTables).toHaveBeenCalledTimes(0);
      // Current skip semantics (unchanged by this PR, a separate decision): an
      // unevaluated gate does not block, so publish proceeds. Pinned for disclosure.
      expect(res.status).toBe(200);
      expect((await res.json()).lifecycleStatus).toBe('PUBLISHED');
    },
  );

  it('positive control: an entitled database is validated against that database', async () => {
    await seedProduct('ownerdb');
    const res = await callPublish();
    // BREAKS IF: the gate refuses an entitled name, or never runs the validator.
    expect(quality.runContractQuality).toHaveBeenCalledTimes(1);
    expect(quality.runContractQuality.mock.calls[0][0]).toBe('ownerdb');
    expect(res.status).toBe(200);
  });
});

describe('an owner refusal states its real cause', () => {
  beforeEach(async () => { await seedProduct('db-x'); });

  it('caller denied on the KQL owner item -> 403 "not authorized", 0 engine calls', async () => {
    // The name is recorded by kql-owner's receipt; deny the caller on that item.
    await seedProduct('ownerdb');
    denied.ids.add('kql-owner');
    const res = await callContractQuality();
    const body = await res.json();
    // BREAKS IF: the 403 branch is dropped (the name would then run) or mislabelled.
    expect(res.status).toBe(403);
    expect(body.error).toMatch(/not authorized/);
    expect(body.needsRepick).toBeUndefined();
    expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
  });

  it('owner item names a database it has no record for -> 409 needsRepick, NOT "not authorized"', async () => {
    store.items.set('kql-decl', {
      id: 'kql-decl', itemType: 'kql-database', workspaceId: WS, displayName: 'd', createdAt: 'x', updatedAt: 'x',
      state: { adxCreatedDatabases: ['db-x'], databaseName: 'kql_never_provisioned' },
    });
    const res = await callContractQuality();
    const body = await res.json();
    // BREAKS IF: every owner refusal is reported as "not authorized" (the old message).
    expect(res.status).toBe(409);
    expect(body.needsRepick).toBe(true);
    expect(body.error).toMatch(/no provisioning record/);
    expect(body.error).not.toMatch(/not authorized/);
    expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
  });

  it("owner item names another workspace's database -> 403 'different workspace', NOT 'not authorized'", async () => {
    store.items.set('kql-foreign', {
      id: 'kql-foreign', itemType: 'kql-database', workspaceId: WS, displayName: 'f', createdAt: 'x', updatedAt: 'x',
      state: { adxCreatedDatabases: ['db-x'], databaseName: FOREIGN },
    });
    const res = await callContractQuality();
    const body = await res.json();
    // BREAKS IF: a foreign-workspace refusal is reported as an authorization failure.
    expect(res.status).toBe(403);
    expect(body.error).toMatch(/different workspace/);
    expect(body.error).not.toMatch(/not authorized/);
    expect(quality.runContractQuality).toHaveBeenCalledTimes(0);
  });
});
