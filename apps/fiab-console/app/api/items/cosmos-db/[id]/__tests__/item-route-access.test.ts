/**
 * Who may call the Cosmos item, graph query and vector store routes.
 *
 * The session wrapper, the tenant-admin check and the item loader are REAL; only
 * the session, the item store, the workspace role and the two backends are
 * replaced, so "the backend was not called" is measured where it matters.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: null as any,
  access: null as null | { canWrite: boolean },
  item: null as any,
  executeGremlin: vi.fn(),
  fetchMetrics: vi.fn(),
  vcore: vi.fn(),
  search: vi.fn(),
  embed: vi.fn(),
}));

vi.mock('@/lib/auth/session', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getSession: () => h.session,
}));
vi.mock('@/lib/azure/cosmos-client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  itemsContainer: async () => ({
    items: {
      query: (spec: { parameters: { name: string; value: string }[] }) => ({
        fetchAll: async () => {
          const p = Object.fromEntries(spec.parameters.map((x) => [x.name, x.value]));
          const hit = h.item && h.item.id === p['@id'] && h.item.itemType === p['@t'];
          return { resources: hit ? [h.item] : [] };
        },
      }),
    },
  }),
}));
vi.mock('@/lib/auth/workspace-access', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  resolveWorkspaceAccessByOid: async () => h.access,
}));
vi.mock('@/lib/azure/gremlin-client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  executeGremlin: h.executeGremlin,
}));
vi.mock('@/lib/azure/monitor-client', () => ({ fetchMetrics: h.fetchMetrics }));
vi.mock('@/lib/azure/aoai-chat-client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  aoaiEmbed: h.embed,
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
vi.mock('@/lib/azure/cosmos-vcore-vector-client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  cosmosVcoreGate: () => null,
  getVcoreVectorIndex: h.vcore,
  createVcoreVectorIndex: h.vcore,
  upsertVcoreDocs: h.vcore,
  vcoreVectorSearch: h.vcore,
}));
vi.mock('@/lib/azure/foundry-client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getIndex: h.search,
  vectorSearch: h.search,
}));

import { POST as gremlin } from '../gremlin/route';
import { GET as metrics } from '../metrics/route';
import { POST as graphQuery } from '../../../cosmos-gremlin-graph/[id]/query/route';
import * as vectorIndex from '../../../vector-store/[id]/index/route';
import { POST as vectorSearchRoute } from '../../../vector-store/[id]/search/route';
import * as vectorSync from '../../../vector-store/[id]/sync/route';

const USER = { claims: { oid: 'user-oid', groups: [] }, exp: 9_999_999_999 };
const ADMIN = { claims: { oid: 'admin-oid', groups: [] }, exp: 9_999_999_999 };
const ITEM = { id: 'item-1', itemType: 'azure-cosmos-account', workspaceId: 'w1' };

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const traverse = (query: string) => gremlin(
  new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ query }) }) as any,
  ctx('item-1') as any,
);
const readMetrics = (id = 'item-1') =>
  metrics(new Request('http://localhost/x?timespan=PT1H') as any, ctx(id) as any);

beforeEach(() => {
  h.session = USER;
  h.access = null;
  h.item = ITEM;
  h.executeGremlin.mockReset().mockResolvedValue({ rows: [], rowCount: 0, executionMs: 1, truncated: false });
  h.fetchMetrics.mockReset().mockResolvedValue([]);
  h.vcore.mockReset().mockResolvedValue({ fields: [], value: [], uploaded: 1, results: [] });
  h.search.mockReset().mockResolvedValue({ value: [] });
  h.embed.mockReset().mockResolvedValue({ vectors: [[1, 0, 0]] });
  vi.stubEnv('LOOM_COSMOS_ENDPOINT', 'https://loom-store.documents.azure.com:443/');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT_ENDPOINT', '');
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
  vi.stubEnv('LOOM_SUBSCRIPTION_ID', 'sub');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT_RG', 'rg');
  vi.stubEnv('LOOM_COSMOS_GREMLIN_ENDPOINT', 'wss://acct.gremlin.cosmos.azure.com:443/');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('gremlin', () => {
  // Breaks on: a check weaker than tenant admin, such as item write access
  // (this caller has it, so the call would answer 200).
  it.each(['g.V().limit(1)', "g.addV('x')", 'g.V().drop()'])(
    'refuses %s from a non-admin who may write the item',
    async (query) => {
      h.access = { canWrite: true };
      const res = await traverse(query);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('admin_only');
      expect(h.executeGremlin).not.toHaveBeenCalled();
    },
  );

  it('runs for a tenant admin', async () => {
    h.session = ADMIN;
    expect((await traverse('g.V().limit(1)')).status).toBe(200);
    expect(h.executeGremlin).toHaveBeenCalledWith('g.V().limit(1)');
  });

  it('answers 401 without a session', async () => {
    h.session = null;
    expect((await traverse('g.V()')).status).toBe(401);
    expect(h.executeGremlin).not.toHaveBeenCalled();
  });
});

describe('metrics', () => {
  // Breaks on: dropping the item check (200 and four metric reads).
  it('answers 404 to a caller with no role on the item', async () => {
    expect((await readMetrics()).status).toBe(404);
    expect(h.fetchMetrics).not.toHaveBeenCalled();
  });

  // Breaks on: a write-scoped check (404 for a read role).
  it('serves a read-only role', async () => {
    h.access = { canWrite: false };
    expect((await readMetrics()).status).toBe(200);
    expect(h.fetchMetrics).toHaveBeenCalledTimes(4);
  });

  // Breaks on: a check that ignores the item type (200).
  it('does not accept an item of another type', async () => {
    h.access = { canWrite: true };
    h.item = { ...ITEM, itemType: 'lakehouse' };
    expect((await readMetrics()).status).toBe(404);
    expect(h.fetchMetrics).not.toHaveBeenCalled();
  });

  // Breaks on: dropping the admin branch (404 on an item that is not saved yet).
  it('serves a tenant admin before the item is saved', async () => {
    h.session = ADMIN;
    expect((await readMetrics('new')).status).toBe(200);
  });

  it('answers 401 without a session', async () => {
    h.session = null;
    expect((await readMetrics()).status).toBe(401);
  });
});

describe('metrics on the account CSA Loom stores its own data in', () => {
  beforeEach(() => { vi.stubEnv('LOOM_COSMOS_ENDPOINT', 'https://acct.documents.azure.com:443/'); });

  // Breaks on: applying the item rule to this account (200 for a writer).
  it('refuses a non-admin who may write the item', async () => {
    h.access = { canWrite: true };
    const res = await readMetrics();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('admin_only');
    expect(h.fetchMetrics).not.toHaveBeenCalled();
  });

  it('serves a tenant admin', async () => {
    h.session = ADMIN;
    expect((await readMetrics()).status).toBe(200);
  });
});

describe('graph query route', () => {
  const query = () => graphQuery(
    new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ query: 'g.V()' }) }) as any,
    ctx('item-1') as any,
  );

  // Breaks on: a check weaker than tenant admin (200, one call).
  it('refuses a non-admin who may write the item', async () => {
    h.access = { canWrite: true };
    expect((await query()).status).toBe(403);
    expect(h.executeGremlin).not.toHaveBeenCalled();
  });

  it('runs for a tenant admin', async () => {
    h.session = ADMIN;
    expect((await query()).status).toBe(200);
    expect(h.executeGremlin).toHaveBeenCalledWith('g.V()');
  });

  it('answers 401 without a session', async () => {
    h.session = null;
    expect((await query()).status).toBe(401);
  });
});

describe('vector store actions are tenant-admin only', () => {
  const send = (body: unknown) => ({ json: async () => body }) as any;
  const url = (backend: string) => ({ nextUrl: new URL(`http://localhost/x?name=c&backend=${backend}`) }) as any;
  const sync = { indexName: 'c', deltaUri: 'u', keyColumn: 'k', contentColumns: ['c'] };
  const CALLS: [string, (backend: string) => Response | Promise<Response>][] = [
    ['read schema', (backend) => vectorIndex.GET(url(backend), ctx('item-1') as any)],
    ['create index', (backend) => vectorIndex.POST(send({ indexName: 'c', dim: 3, backend }), ctx('item-1') as any)],
    ['upsert documents', (backend) => vectorIndex.PUT(send({ indexName: 'c', documents: [{ id: '1' }], backend }), ctx('item-1') as any)],
    ['search', (backend) => vectorSearchRoute(send({ indexName: 'c', vector: [1, 0, 0], backend }), ctx('item-1') as any)],
    ['search by text', (backend) => vectorSearchRoute(send({ indexName: 'c', queryText: 'q', backend }), ctx('item-1') as any)],
    ['sync status', (backend) => vectorSync.GET(url(backend), ctx('item-1') as any)],
    ['sync', (backend) => vectorSync.POST(send({ ...sync, backend }), ctx('item-1') as any)],
  ];
  const EACH = CALLS.flatMap(([label, call]) =>
    ['ai-search', 'pgvector', 'cosmos-vcore', 'cosmos-nosql'].map((b) => [label, b, call] as const));

  // Breaks on: any handler left on the session wrapper, or item write access
  // accepted (this caller has it).
  it.each(EACH)('%s on %s refuses a non-admin before any backend', async (_label, backend, call) => {
    h.access = { canWrite: true };
    const res = await call(backend);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('admin_only');
    expect(body.reason).toContain('open and save this item');
    expect(h.search).not.toHaveBeenCalled();
    expect(h.vcore).not.toHaveBeenCalled();
    expect(h.embed).not.toHaveBeenCalled();
  });

  // Positive controls. Break on: refusing every caller.
  it('serves a tenant admin on AI Search, vCore and text search', async () => {
    h.session = ADMIN;
    expect((await CALLS[3][1]('ai-search')).status).toBe(200);
    expect((await CALLS[3][1]('cosmos-vcore')).status).toBe(200);
    expect((await CALLS[4][1]('ai-search')).status).toBe(200);
    expect(h.embed).toHaveBeenCalledTimes(1);
  });
});

describe('vector store, index names Loom builds for itself', () => {
  beforeEach(() => { h.session = ADMIN; });

  const send = (body: unknown) => ({ json: async () => body }) as any;
  const url = (name: string) => ({ nextUrl: new URL(`http://localhost/x?name=${name}`) }) as any;
  const CALLS: [string, (name: string) => Response | Promise<Response>][] = [
    ['read schema', (name) => vectorIndex.GET(url(name), ctx('item-1') as any)],
    ['create index', (indexName) => vectorIndex.POST(send({ indexName, dim: 3 }), ctx('item-1') as any)],
    ['upsert documents', (indexName) => vectorIndex.PUT(send({ indexName, documents: [{ id: '1' }] }), ctx('item-1') as any)],
    ['search', (indexName) => vectorSearchRoute(send({ indexName, vector: [1, 0, 0] }), ctx('item-1') as any)],
    ['sync status', (name) => vectorSync.GET(url(name), ctx('item-1') as any)],
    ['sync', (indexName) => vectorSync.POST(
      send({ indexName, deltaUri: 'u', keyColumn: 'k', contentColumns: ['c'] }), ctx('item-1') as any)],
  ];

  // Breaks on: the refusal missing from that handler, or applied to non-admins only.
  it.each(CALLS)('%s refuses one, a tenant admin included', async (_label, call) => {
    h.session = ADMIN;
    const res = await call('loom-docs');
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('loom_internal_index');
    expect(h.search).not.toHaveBeenCalled();
  });

  // Breaks on: a list that lacks one owner's name, or a case-sensitive match.
  it.each([
    'loom-docs', 'loom-items', 'loom-governance-items', 'loom-data-products',
    'loom-object-instances', 'copilot-memory-vec', 'LOOM-ITEMS',
  ])('refuses %s', async (name) => {
    expect((await CALLS[3][1](name)).status).toBe(403);
  });

  // Breaks on: ignoring the configured memory index name.
  it('refuses the configured memory index', async () => {
    vi.stubEnv('LOOM_COPILOT_MEMORY_VEC_INDEX', 'my-memory');
    expect((await CALLS[3][1]('my-memory')).status).toBe(403);
  });

  it('serves any other name', async () => {
    expect((await CALLS[3][1]('loom-docs-mine')).status).toBe(200);
  });
});
