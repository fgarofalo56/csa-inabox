/**
 * Who may call the Cosmos item routes.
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

import { POST as gremlin } from '../gremlin/route';
import { GET as metrics } from '../metrics/route';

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
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
  vi.stubEnv('LOOM_SUBSCRIPTION_ID', 'sub');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT_RG', 'rg');
  vi.stubEnv('LOOM_COSMOS_GREMLIN_ENDPOINT', 'wss://acct.gremlin.cosmos.azure.com:443/');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('gremlin', () => {
  // Breaks on: the session-only check (200, one call), or an item-access check
  // (this caller may write the item, so it would also answer 200).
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
  // Breaks on: the session-only check (200 and four metric reads).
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
