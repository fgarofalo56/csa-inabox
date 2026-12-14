/**
 * #5614 (item 6g) - a workspace item that records no database resolves its OWN
 * workspace database (`loomws_<ws>`), never the platform default database.
 *
 * WHAT VALUE WOULD BREAK EACH TEST (the input that turns it red)
 *   - resolveItemDatabase rows: a graph-model / slate-app / semantic-model /
 *     kql-dashboard / kql-queryset with `workspaceId: 'ws-a'` and an EMPTY state.
 *     The pre-fix resolver answered `loomdb_default` for every type except
 *     kql-database / eventhouse, so each row fails with that value.
 *   - positive controls: an item with a provisioning receipt keeps its receipt
 *     database, and an item with NO workspaceId still gets the platform default
 *     (the only case where nothing better exists) - these fail if the fix became
 *     "always the workspace database" and ignored the record.
 *   - resolveDashboardFallback: an unbound dashboard in a workspace with NO KQL
 *     item resolves `loomws_<ws>` (was `loomdb_default`); with a bound KQL item
 *     it still prefers that item's database (positive control).
 *   - resolveContractDatabase: `loomdb_default` named by the caller -> 403 (was
 *     admitted); empty -> the workspace database (was the platform default);
 *     the workspace's own database -> admitted (positive control).
 *   - listContractDatabases: the picker list must not contain `loomdb_default`
 *     (was always present) and must still contain the workspace database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/azure/kusto-client', () => ({ defaultDatabase: () => 'loomdb_default' }));

const sources = vi.hoisted(() => ({
  items: [] as any[],
  resolve: vi.fn(async (_s: any, _id: string, _o?: any): Promise<any> => ({ ok: false, status: 404, error: 'none', itemId: _id })),
}));
vi.mock('../adx-data-source', () => ({
  workspaceDataSourceItems: vi.fn(async () => sources.items),
  resolveDataSourceItem: sources.resolve,
  mapLegacyDatabaseToItem: vi.fn(),
}));

import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';
import { resolveItemDatabase } from '../adx-item-scope';
import { resolveDashboardFallback } from '../kql-dashboard-scope';
import { listContractDatabases, resolveContractDatabase } from '../adx-contract-database';

const WS = 'ws-a';
const OWN = workspaceDatabaseName(WS);
const SESSION = { claims: { oid: 'o', tid: 't', upn: 'u@loom.test', groups: [] } } as any;

beforeEach(() => {
  sources.items = [];
  sources.resolve.mockReset();
  sources.resolve.mockImplementation(async (_s: any, id: string) => ({ ok: false, status: 404, error: 'none', itemId: id }));
});

describe('resolveItemDatabase: an unbound workspace item resolves its own workspace database', () => {
  it('the expected workspace database is a loomws_ name that differs from the platform default (fixture check)', () => {
    expect(OWN.startsWith('loomws_')).toBe(true);
    expect(OWN).not.toBe('loomdb_default');
  });

  it.each(['graph-model', 'slate-app', 'semantic-model', 'kql-dashboard', 'kql-queryset', 'gql-graph', 'tapestry'])(
    '%s with workspaceId and no record -> workspace database',
    (itemType) => {
      // BREAKS IF: the fallback is `defaultDatabase()` for this type (yields 'loomdb_default').
      expect(resolveItemDatabase({ itemType, workspaceId: WS, state: {} })).toBe(OWN);
    },
  );

  it('two workspaces resolve two different databases (never one shared value)', () => {
    const a = resolveItemDatabase({ itemType: 'graph-model', workspaceId: 'ws-a', state: {} });
    const b = resolveItemDatabase({ itemType: 'graph-model', workspaceId: 'ws-b', state: {} });
    expect(a).toBe(workspaceDatabaseName('ws-a'));
    expect(b).toBe(workspaceDatabaseName('ws-b'));
    expect(a).not.toBe(b);
  });

  it('POSITIVE: a recorded receipt database still wins over the workspace database', () => {
    const item = {
      itemType: 'graph-model', workspaceId: WS,
      state: { provisioning: { status: 'created', secondaryIds: { database: 'graphdb' } } },
    };
    expect(resolveItemDatabase(item)).toBe('graphdb');
  });

  it('POSITIVE: an item with no workspace at all is the only case that gets the platform default', () => {
    expect(resolveItemDatabase({ itemType: 'graph-model', state: {} })).toBe('loomdb_default');
  });

  it('a user-written platform database name in state is never resolved (unchanged guard)', () => {
    expect(resolveItemDatabase({ itemType: 'graph-model', workspaceId: WS, state: { database: 'loomdb_default' } })).toBe(OWN);
  });
});

describe('resolveDashboardFallback: no platform default for a workspace dashboard', () => {
  const dash = { id: 'd1', workspaceId: WS, state: {} };

  it('unbound dashboard, no KQL item in the workspace -> workspace database', async () => {
    // BREAKS IF: the last-resort return is the platform default.
    const r = await resolveDashboardFallback(SESSION, dash);
    expect(r).toEqual({ ok: true, database: OWN });
  });

  it('POSITIVE: unbound dashboard prefers a bound KQL database item of its workspace', async () => {
    sources.items = [{ id: 'k1', itemType: 'kql-database', workspaceId: WS, state: {} }];
    sources.resolve.mockResolvedValue({ ok: true, database: 'bound_db', item: sources.items[0] });
    const r = await resolveDashboardFallback(SESSION, dash);
    expect(r).toEqual({ ok: true, database: 'bound_db' });
  });

  it('POSITIVE: a dashboard that records its own database keeps it', async () => {
    const own = { ...dash, state: { provisioning: { status: 'created', secondaryIds: { database: 'dash_db' } } } };
    expect(await resolveDashboardFallback(SESSION, own)).toEqual({ ok: true, database: 'dash_db' });
  });
});

describe('resolveContractDatabase / listContractDatabases: the platform database is not a contract source', () => {
  it('a caller naming the platform default is refused 403 (was admitted)', async () => {
    // BREAKS IF: `name === defaultDatabase()` is admitted again.
    const r = await resolveContractDatabase(SESSION, WS, 'loomdb_default');
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(sources.resolve).not.toHaveBeenCalled();
  });

  it('an empty database resolves the workspace database (was the platform default)', async () => {
    expect(await resolveContractDatabase(SESSION, WS, '')).toEqual({ ok: true, database: OWN });
  });

  it('an empty database with no workspace is refused 409, never the platform default', async () => {
    expect(await resolveContractDatabase(SESSION, undefined, '')).toMatchObject({ ok: false, status: 409 });
  });

  it('POSITIVE: the workspace\'s own database is admitted', async () => {
    expect(await resolveContractDatabase(SESSION, WS, OWN)).toEqual({ ok: true, database: OWN });
  });

  it('the picker list holds the workspace database and not the platform default', async () => {
    const list = await listContractDatabases(SESSION, WS);
    expect(list).toContain(OWN);
    expect(list).not.toContain('loomdb_default');
  });
});
