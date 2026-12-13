/**
 * #5614 (item 6d, KQL item routes) - the KQL item routes resolve an item's
 * database SERVER-SIDE from the item's own records.
 *
 * THE SEAM UNDER TEST. The real `PATCH /api/cosmos-items/[type]/[id]` handler
 * writes `state.databaseName` (or, for an operations-agent, `state.eventhouse`)
 * onto an item, and the real item routes then read that SAME in-memory store.
 * Only the Azure edges are faked: Cosmos, the workspace ladder, Kusto (call
 * spies), AOAI and the agent runtime.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - refusal tests: a stored name no record on the item backs
 *     (`kql_unrecorded_db`). If a route went back to honouring the stored name, the
 *     Kusto spy would be called with it and the `toHaveBeenCalledTimes(0)` fails.
 *   - positive controls: an item whose provisioning receipt names `ownerdb`, after a
 *     different `databaseName` is PATCHed in, still queries `ownerdb` (>= 1 call
 *     with that name). An over-broad refusal fails the call-count assertion.
 *   - the PATCH precondition (status 200 + the stored name read back) fails if the
 *     write path starts refusing the name, which would make the refusals vacuous.
 *
 * DISCLOSURE: the kql-queryset `run` case was already scoped before this change (it
 * authorizes through `guardAdxItemRequest`), so it is a regression guard and is NOT
 * counted as a RED-able case.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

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
      // Honours the two predicates the routes use: `c.id = @id` plus an item type
      // (`@t`) or a list of types (`@types`). Anything else matches nothing.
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
vi.mock('@/lib/auth/workspace-guard', () => ({ authorizeItemWorkspace: vi.fn(async () => null) }));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
vi.mock('@/lib/items/record-open', () => ({ recordItemOpen: async () => {} }));
vi.mock('@/app/api/items/_lib/item-crud', async (importOriginal) => ({
  ...(await importOriginal() as any),
  loadOwnedItem: async (id: string, type: string) => {
    const i = store.items.get(id);
    return i && i.itemType === type ? i : null;
  },
}));

const kusto = vi.hoisted(() => ({
  listTables: vi.fn(async (_db: string) => [{ name: 'Events' }]),
  getDatabaseSchemaJson: vi.fn(async (_db: string) => ({ Databases: {} })),
  executeQueryCached: vi.fn(async (_db: string, _kql: string) => ({ columns: [], rows: [], rowCount: 0 })),
  chatGrounded: vi.fn(async (_cfg: any, _h: any, _q: string) => ({ answer: 'ok', citations: [] })),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  KustoError: class extends Error { status = 502; },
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
  getDatabaseDetails: async () => null,
  listTables: kusto.listTables,
  listFunctions: async () => [],
  listMaterializedViews: async () => [],
  getTableSchema: async () => null,
  getDatabaseSchemaJson: kusto.getDatabaseSchemaJson,
  executeQueryCached: kusto.executeQueryCached,
  executeMgmtCommand: async () => ({ columns: [], rows: [], rowCount: 0 }),
}));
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
import { GET as tablesGET } from '../../kql-database/[id]/tables/route';
import { GET as querysetGET } from '../../kql-queryset/[id]/route';
import { POST as querysetAssistPOST } from '../../kql-queryset/[id]/assist/route';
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
/** The writer: the real cosmos-items PATCH, replacing `state` wholesale. */
const patchState = (itemType: string, id: string, state: Record<string, unknown>) =>
  PATCH(req(`/api/cosmos-items/${itemType}/${id}`, 'PATCH', { state }), { params: { type: itemType, id } } as any);

/** A name no record on the item backs. */
const UNENTITLED = 'kql_unrecorded_db';
const RECEIPT = { status: 'created', secondaryIds: { database: 'ownerdb' } };

beforeEach(() => {
  vi.clearAllMocks();
  store.items.clear();
  session.current = SESSION;
});

describe('kql-database/[id]/tables', () => {
  it('refuses a stored name the item has no record of, with ZERO Kusto calls', async () => {
    seed('kdb-1', 'kql-database');
    expect((await patchState('kql-database', 'kdb-1', { databaseName: UNENTITLED })).status).toBe(200);
    expect(store.items.get('kdb-1').state.databaseName).toBe(UNENTITLED);
    const res = await tablesGET(req('/api/items/kql-database/kdb-1/tables'), params('kdb-1'));
    expect(res.status).toBe(409);
    expect((await res.json()).needsRepick).toBe(true);
    expect(kusto.listTables).toHaveBeenCalledTimes(0);
  });

  it('positive control: the recorded database is still listed, even after another name is PATCHed in', async () => {
    seed('kdb-1', 'kql-database', { provisioning: RECEIPT });
    expect((await patchState('kql-database', 'kdb-1', { provisioning: RECEIPT, databaseName: UNENTITLED })).status).toBe(200);
    const res = await tablesGET(req('/api/items/kql-database/kdb-1/tables'), params('kdb-1'));
    expect(res.status).toBe(200);
    expect(kusto.listTables).toHaveBeenCalledTimes(1);
    expect(kusto.listTables.mock.calls[0][0]).toBe('ownerdb');
  });
});

describe('kql-queryset/[id]', () => {
  it('GET opens the editor for a stored name the item has no record of, without echoing it as the database', async () => {
    seed('qs-1', 'kql-queryset', { queries: [{ title: 'q', kql: 'T | take 1' }] });
    expect((await patchState('kql-queryset', 'qs-1', { queries: [{ title: 'q', kql: 'T | take 1' }], databaseName: UNENTITLED })).status).toBe(200);
    const res = await querysetGET(req('/api/items/kql-queryset/qs-1'), params('qs-1'));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.needsRepick).toBe(true);
    expect(json.database).toBeUndefined();
    expect(json.queries).toHaveLength(1);
    expect(JSON.stringify(json)).not.toContain('"database":"' + UNENTITLED + '"');
  });

  it('assist refuses a stored name the item has no record of: ZERO schema reads', async () => {
    seed('qs-1', 'kql-queryset');
    expect((await patchState('kql-queryset', 'qs-1', { databaseName: UNENTITLED })).status).toBe(200);
    const res = await querysetAssistPOST(req('/api/items/kql-queryset/qs-1/assist', 'POST', { mode: 'generate', prompt: 'x' }), params('qs-1'));
    expect(res.status).toBe(409);
    expect(kusto.getDatabaseSchemaJson).toHaveBeenCalledTimes(0);
  });

  it('assist refuses a CALLER-NAMED database that is not the item\'s own: ZERO schema reads', async () => {
    seed('qs-1', 'kql-queryset', { provisioning: RECEIPT });
    const res = await querysetAssistPOST(
      req('/api/items/kql-queryset/qs-1/assist', 'POST', { mode: 'generate', prompt: 'x', database: UNENTITLED }), params('qs-1'));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(kusto.getDatabaseSchemaJson).toHaveBeenCalledTimes(0);
  });

  it('positive control: assist grounds on the item\'s recorded database', async () => {
    seed('qs-1', 'kql-queryset', { provisioning: RECEIPT });
    expect((await patchState('kql-queryset', 'qs-1', { provisioning: RECEIPT, databaseName: UNENTITLED })).status).toBe(200);
    const res = await querysetAssistPOST(req('/api/items/kql-queryset/qs-1/assist', 'POST', { mode: 'generate', prompt: 'x' }), params('qs-1'));
    expect(res.status).toBe(200);
    expect(kusto.getDatabaseSchemaJson).toHaveBeenCalledTimes(1);
    expect(kusto.getDatabaseSchemaJson.mock.calls[0][0]).toBe('ownerdb');
  });

  it('run (regression guard, already scoped before this change): refuses the stored name with ZERO queries', async () => {
    seed('qs-1', 'kql-queryset');
    expect((await patchState('kql-queryset', 'qs-1', { databaseName: UNENTITLED })).status).toBe(200);
    const res = await querysetRunPOST(req('/api/items/kql-queryset/qs-1/run', 'POST', { kql: 'Events | take 1' }), params('qs-1'));
    expect(res.status).toBe(409);
    expect(kusto.executeQueryCached).toHaveBeenCalledTimes(0);
  });
});

describe('operations-agent/[id]/run: the bound eventhouse', () => {
  const run = () => opsAgentRunPOST(req('/api/items/operations-agent/oa-1/run', 'POST', { question: 'status?' }), params('oa-1'));

  it('refuses a bare database name (state.eventhouse is writable): chatGrounded is never called', async () => {
    seed('oa-1', 'operations-agent');
    expect((await patchState('operations-agent', 'oa-1', { eventhouse: UNENTITLED })).status).toBe(200);
    expect(store.items.get('oa-1').state.eventhouse).toBe(UNENTITLED);
    const res = await run();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(0);
  });

  it('refuses a bound kql-database item whose stored name has no record: chatGrounded is never called', async () => {
    seed('kdb-1', 'kql-database');
    expect((await patchState('kql-database', 'kdb-1', { databaseName: UNENTITLED })).status).toBe(200);
    seed('oa-1', 'operations-agent', { eventhouse: 'kdb-1' });
    const res = await run();
    expect(res.status).toBe(409);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(0);
  });

  it('refuses a bound item that lives in ANOTHER workspace: chatGrounded is never called', async () => {
    store.items.set('kdb-x', { id: 'kdb-x', itemType: 'kql-database', workspaceId: 'ws-other', displayName: 'X', state: { provisioning: RECEIPT } });
    seed('oa-1', 'operations-agent', { eventhouse: 'kdb-x' });
    const res = await run();
    expect(res.status).toBe(403);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(0);
  });

  it('positive control: a bound kql-database item with a recorded database grounds on it', async () => {
    seed('kdb-1', 'kql-database', { provisioning: RECEIPT });
    seed('oa-1', 'operations-agent', { eventhouse: 'kdb-1' });
    const res = await run();
    expect(res.status).toBe(200);
    expect(kusto.chatGrounded).toHaveBeenCalledTimes(1);
    expect(kusto.chatGrounded.mock.calls[0][0].sources[0].name).toBe('ownerdb');
  });
});
