/**
 * #5614 (item 6g) - a graph-model that records no database reads and writes its
 * OWN workspace database, never the platform default.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - materialize, unbound: item `{workspaceId:'ws-g', state:{}}`. The pre-fix
 *     route ran every `.create-merge table` against `loomdb_default`, so the
 *     recorded database arguments would be `loomdb_default`, not `loomws_...`.
 *   - materialize ensure: `ensureWorkspaceDatabase` must be called with that
 *     workspace database (breaks if the write path stops preparing it) and its
 *     failure must stop the run with ZERO DDL (breaks if DDL is issued anyway).
 *   - materialize, bound (positive control): an item with a receipt database
 *     keeps it and never calls ensure.
 *   - query, unbound: reads `loomws_...` and NEVER calls ensure (a reader must
 *     not provision) - breaks if the read path starts creating databases.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({ getSession: () => SESSION }));
vi.mock('@/lib/auth/workspace-guard', () => ({ authorizeItemWorkspace: vi.fn(async () => null) }));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: vi.fn(async () => null) }));

const store = vi.hoisted(() => ({ item: null as any }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: store.item ? [store.item] : [] }) }) },
  }),
}));

const ensure = vi.hoisted(() => ({ ensureWorkspaceDatabase: vi.fn(async (_n: string) => ({ created: true, provisioningState: 'Succeeded' })) }));
vi.mock('@/lib/install/provisioners/kql-db-shared', () => ensure);

const kusto = vi.hoisted(() => {
  class FakeKustoError extends Error { status = 502; }
  return {
    KustoError: FakeKustoError,
    executeMgmtCommand: vi.fn(async (_db: string, _cmd: string) => ({ columns: ['RecordCount'], rows: [[0]] })),
    executeQuery: vi.fn(async (_db: string, _kql: string) => ({ columns: ['a'], rows: [[1]], rowCount: 1, executionMs: 1, truncated: false })),
    listTables: vi.fn(async (_db: string) => [] as any[]),
    kustoConfigGate: vi.fn(() => null as any),
    defaultDatabase: vi.fn(() => 'loomdb_default'),
  };
});
vi.mock('@/lib/azure/kusto-client', () => kusto);

import { POST as materializePOST } from '../materialize/route';
import { POST as queryPOST } from '../query/route';

const WS = 'ws-g';
const OWN = workspaceDatabaseName(WS);
const ctx = { params: Promise.resolve({ id: 'gm-1' }) } as any;
const req = (body: any) => ({ url: 'http://x/', nextUrl: new URL('http://x/'), json: async () => body }) as any;
const unbound = () => ({ id: 'gm-1', itemType: 'graph-model', workspaceId: WS, displayName: 'G', state: {} });
const NODE = { nodes: [{ name: 'Person', properties: [{ name: 'age', type: 'int' }] }] };

beforeEach(() => {
  vi.clearAllMocks();
  store.item = unbound();
  kusto.kustoConfigGate.mockReturnValue(null);
});

describe('graph-model with no recorded database', () => {
  it('materialize writes Node_* DDL to the workspace database, not the platform default', async () => {
    const res = await materializePOST(req(NODE), ctx);
    expect(res.status).toBe(200);
    const dbs = kusto.executeMgmtCommand.mock.calls.map((c: any[]) => c[0]);
    expect(dbs.length).toBeGreaterThan(0);
    expect(dbs.every((d: string) => d === OWN)).toBe(true);
    expect(dbs).not.toContain('loomdb_default');
    expect(String(kusto.executeMgmtCommand.mock.calls[0][1])).toContain('Node_Person');
  });

  it('materialize prepares the workspace database first (write path only)', async () => {
    await materializePOST(req(NODE), ctx);
    expect(ensure.ensureWorkspaceDatabase).toHaveBeenCalledTimes(1);
    expect(ensure.ensureWorkspaceDatabase).toHaveBeenCalledWith(OWN);
  });

  it('a failed preparation stops the run: 502 and ZERO DDL', async () => {
    ensure.ensureWorkspaceDatabase.mockRejectedValueOnce(new Error('ARM 429'));
    const res = await materializePOST(req(NODE), ctx);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain(OWN);
    expect(kusto.executeMgmtCommand).not.toHaveBeenCalled();
  });

  it('POSITIVE: a graph-model with a receipt database keeps it and never calls ensure', async () => {
    store.item = { ...unbound(), state: { provisioning: { status: 'created', secondaryIds: { database: 'graphdb' } } } };
    const res = await materializePOST(req(NODE), ctx);
    expect(res.status).toBe(200);
    expect(kusto.executeMgmtCommand.mock.calls.every((c: any[]) => c[0] === 'graphdb')).toBe(true);
    expect(ensure.ensureWorkspaceDatabase).not.toHaveBeenCalled();
  });

  it('query reads the workspace database and never provisions one', async () => {
    const res = await queryPOST(req({ kql: 'Node_Person | take 1' }), ctx);
    expect(res.status).toBe(200);
    expect(kusto.executeQuery).toHaveBeenCalledTimes(1);
    expect(kusto.executeQuery.mock.calls[0][0]).toBe(OWN);
    expect(ensure.ensureWorkspaceDatabase).not.toHaveBeenCalled();
  });
});
