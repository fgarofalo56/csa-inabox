/**
 * #5614 (item 6g) - a dashboard tile with no data source runs in the dashboard's
 * OWN workspace database, never the platform default.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - no-source tile, unbound dashboard in workspace `w` with no KQL item:
 *     `tiles[0].resolvedDatabase`, top-level `database` and the executeQuery
 *     argument must all be `loomws_...`. Pre-fix all three were `loomdb_default`.
 *   - POSITIVE: the same dashboard with a bound KQL database item in its
 *     workspace runs on that item's database (breaks if the item preference is lost).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
vi.mock('@/lib/azure/kusto-client', async () => {
  const actual: any = await vi.importActual('@/lib/azure/kusto-client');
  return {
    ...actual,
    executeQuery: vi.fn(),
    loadKustoItem: vi.fn(),
    saveItemState: vi.fn(),
    defaultDatabase: vi.fn(() => 'loomdb_default'),
  };
});

const cosmos = vi.hoisted(() => ({ items: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (spec: any) => ({
        fetchAll: async () => {
          const param = (n: string) => (spec?.parameters || []).find((p: any) => p.name === n)?.value;
          return {
            resources: cosmos.items.filter((x) =>
              (param('@id') === undefined || x.id === param('@id'))
              && (param('@w') === undefined || x.workspaceId === param('@w'))),
          };
        },
      }),
    },
  }),
}));
const guard = vi.hoisted(() => ({
  authorizeItemWorkspace: vi.fn(async () => null as any),
  authorizeWorkspace: vi.fn(async () => null as any),
}));
vi.mock('@/lib/auth/workspace-guard', () => guard);

import { getSession } from '@/lib/auth/session';
import { executeQuery, loadKustoItem } from '@/lib/azure/kusto-client';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';
import { POST as RUN } from '../[id]/run/route';
import { POST as PARAM_VALUES } from '../[id]/param-values/route';

const ctx = { params: Promise.resolve({ id: 'dash-1' }) };
const jsonReq = (body: any) => ({ json: async () => body }) as any;
const RESULT = { columns: ['c'], columnTypes: ['long'], rows: [[1]], rowCount: 1, executionMs: 3, truncated: false };
const DASH = { id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} };
const NO_SOURCE_TILE = { tiles: [{ title: 'T', kql: 'print 1', viz: 'table' }], dataSources: [] };

beforeEach(() => {
  vi.resetAllMocks();
  (getSession as any).mockReturnValue({ claims: { oid: 'o', upn: 'u' } });
  (executeQuery as any).mockResolvedValue(RESULT);
  (loadKustoItem as any).mockResolvedValue(DASH);
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  guard.authorizeWorkspace.mockResolvedValue(null as any);
  cosmos.items = [];
});

describe('a tile with no data source', () => {
  it('runs in the dashboard\'s workspace database, not the platform default', async () => {
    const own = workspaceDatabaseName('w');
    const res = await RUN(jsonReq(NO_SOURCE_TILE), ctx);
    const j = await res.json();
    expect(res.status).toBe(200);
    expect((executeQuery as any).mock.calls[0][0]).toBe(own);
    expect(j.tiles[0].resolvedDatabase).toBe(own);
    expect(j.database).toBe(own);
    expect(j.tiles[0].resolvedDatabase).not.toBe('loomdb_default');
  });

  it('POSITIVE: a bound KQL database item in the workspace is still preferred', async () => {
    cosmos.items = [{
      id: 'k1', itemType: 'kql-database', workspaceId: 'w', displayName: 'Alpha',
      state: { databaseName: 'db_a', provisioning: { status: 'created', secondaryIds: { database: 'db_a' } } },
    }];
    const res = await RUN(jsonReq(NO_SOURCE_TILE), ctx);
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(j.tiles[0].resolvedDatabase).toBe('db_a');
    expect((executeQuery as any).mock.calls[0][0]).toBe('db_a');
  });
});

describe('an UNSAVED (/new) dashboard has no workspace to resolve', () => {
  const ctxNew = { params: Promise.resolve({ id: 'new' }) };

  it('run: a no-source tile is a guided re-pick and executeQuery is NEVER called', async () => {
    const res = await RUN(jsonReq({ tiles: [{ title: 'T', kql: 'Node_Person | take 100', viz: 'table' }], dataSources: [] }), ctxNew);
    const j = await res.json();
    // Breaks if `/new` falls back to the platform default again (executeQuery('loomdb_default', ...)).
    expect((executeQuery as any).mock.calls.map((c: any[]) => c[0])).toEqual([]);
    expect(JSON.stringify(j)).not.toContain('"loomdb_default"');
    expect(j.tiles?.[0]?.error ?? j.error).toBeTruthy();
  });

  it('param-values: a no-source query on /new is refused, executeQuery never called', async () => {
    const res = await PARAM_VALUES(jsonReq({ query: 'Node_Person | distinct id' }), ctxNew);
    expect(res.status).toBe(409);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('POSITIVE: an item-id data source on /new still resolves per item and runs', async () => {
    cosmos.items = [{
      id: 'k1', itemType: 'kql-database', workspaceId: 'w', displayName: 'Alpha',
      state: { databaseName: 'db_a', provisioning: { status: 'created', secondaryIds: { database: 'db_a' } } },
    }];
    const res = await RUN(jsonReq({
      tiles: [{ title: 'T', kql: 'print 1', viz: 'table', dataSourceId: 's' }],
      dataSources: [{ id: 's', name: 'S', itemId: 'k1' }],
    }), ctxNew);
    expect(res.status).toBe(200);
    expect((executeQuery as any).mock.calls[0][0]).toBe('db_a');
  });
});
