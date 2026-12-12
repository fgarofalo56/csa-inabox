/**
 * #5614 item 6 - AC6: KQL isolation stays DATABASE-granular, at the WORKSPACE
 * boundary. The shared workspace database `loomws_<ws>` is the access boundary,
 * so another workspace's `loomws_*` database must be unreachable through every
 * existing guard (`resolveItemDatabase`, `scopeAdxDatabase`,
 * `crossDatabaseReference`, GHSA-v2g8) and through the new KQL-reference guard.
 * There is deliberately NO table-scope guard between items of one workspace
 * (`temp/shared-by-default/kql-scope-research.md`): the same-workspace controls
 * below assert that sharing is ALLOWED, so a "guard" that blocked everything
 * could not pass.
 *
 * Breaking inputs are named per `.claude/rules/assertion-design.md`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({ getSession: () => SESSION }));

const guard = vi.hoisted(() => ({ authorizeItemWorkspace: vi.fn(async () => null as any) }));
vi.mock('@/lib/auth/workspace-guard', () => guard);
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));

const kusto = vi.hoisted(() => ({
  tables: [] as Array<{ name: string; folder?: string }>,
  saved: [] as Array<Record<string, unknown>>,
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  defaultDatabase: () => 'loomdb_default',
  KustoError: class extends Error { status = 502; },
  listTables: vi.fn(async () => kusto.tables),
  saveItemState: vi.fn(async (_item: unknown, patch: Record<string, unknown>) => { kusto.saved.push(patch); return {}; }),
}));

const cosmos = vi.hoisted(() => ({ byId: [] as any[], byWorkspace: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (spec: any) => ({
        fetchAll: async () => ({
          resources: String(spec?.query || '').includes('c.workspaceId') ? cosmos.byWorkspace : cosmos.byId,
        }),
      }),
    },
  }),
}));

import {
  guardAdxItemRequest, resolveItemDatabase, scopeAdxDatabase, workspaceAdxScope,
  crossDatabaseReference, foreignWorkspaceDatabaseReference, declaredForeignWorkspaceDatabase,
} from '../adx-item-scope';
import { GET as KQL_DEDICATED_GET, POST as KQL_DEDICATED_POST } from '../../kql-database/[id]/dedicated-db/route';
import { GET as EH_DEDICATED_GET, POST as EH_DEDICATED_POST } from '../../eventhouse/[id]/dedicated-db/route';
import { NextResponse } from 'next/server';
import { assertNoServerDerivedScopeChange } from '../server-derived-scope';
import { kqlTablePrefix } from '@/lib/azure/kql-workspace-db';
import { scopeTablesToItem, scopeTableNames, friendlyTableLabel } from '@/lib/editors/kql/table-scope';

const WS_A = 'ws-A';
const DB_A = 'loomws_ws_A';
const DB_B = 'loomws_ws_B';

function item(id: string, state: Record<string, unknown> = {}, workspaceId = WS_A, itemType = 'kql-database'): any {
  return { id, itemType, workspaceId, displayName: `Item ${id}`, state };
}

beforeEach(() => {
  vi.clearAllMocks();
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  kusto.tables = [];
  kusto.saved = [];
  cosmos.byId = [];
  cosmos.byWorkspace = [];
});

describe('AC6 - another workspace\'s database is unreachable', () => {
  it("scopeAdxDatabase refuses 'loomws_ws_B' for an item in workspace A (403) and ADMITS its own 'loomws_ws_A' (positive control)", async () => {
    const a = item('a', { kqlDatabase: DB_A });
    cosmos.byWorkspace = [a];
    const foreign = await scopeAdxDatabase(a, DB_B);
    // Breaks if the scope check is removed: DB_B would be admitted.
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.status).toBe(403);
    // Breaks if the guard simply refused everything.
    const own = await scopeAdxDatabase(a, DB_A);
    expect(own).toMatchObject({ ok: true, database: DB_A });
  });

  it("a workspace-A SIBLING whose `state.database` names workspace B's database never puts it in A's scope", async () => {
    const a = item('a', { kqlDatabase: DB_A });
    const sibling = item('sib', { database: DB_B }, WS_A, 'kql-dashboard');
    cosmos.byWorkspace = [a, sibling];
    const scope = await workspaceAdxScope(a);
    // Breaks if the foreign filter in resolveItemDatabase is removed: the sibling resolves to DB_B and DB_B enters the scope.
    expect(scope.has(DB_B)).toBe(false);
    expect(scope.has(DB_A)).toBe(true);
    const asked = await scopeAdxDatabase(a, DB_B);
    expect(asked.ok).toBe(false);
  });

  it("a user-writable `state.databases` naming workspace B's database never enters workspace A's scope", async () => {
    const a = item('a', { kqlDatabase: DB_A, databases: [DB_B, { name: 'legacy_db' }] }, WS_A, 'eventhouse');
    cosmos.byWorkspace = [a];
    const scope = await workspaceAdxScope(a);
    // Breaks if declaredDatabases() stops filtering foreign workspace databases.
    expect(scope.has(DB_B)).toBe(false);
    expect(scope.has(DB_A)).toBe(true);
    expect(scope.has('legacy_db')).toBe(true); // an own legacy DB is still declarable
  });

  it("crossDatabaseReference refuses database('loomws_ws_B') and cluster('x').database('loomws_ws_B'); a plain query passes", () => {
    // Breaks if the existing GHSA-v2g8 guard is removed / loosened.
    expect(crossDatabaseReference("database('loomws_ws_B').Orders | take 1")).toBe('database');
    expect(crossDatabaseReference("cluster('https://x.kusto.windows.net').database('loomws_ws_B').T | take 1")).toBe('cluster');
    expect(crossDatabaseReference('t2a2c17aaaf66_Orders | take 1')).toBeNull();
  });

  it('foreignWorkspaceDatabaseReference: another workspace refused (every spelling); the SAME workspace and plain queries allowed', () => {
    const q = (s: string) => foreignWorkspaceDatabaseReference(s, WS_A);
    // Breaks if the guard is removed.
    expect(q("database('loomws_ws_B').Orders | take 1")).toBe(DB_B);
    expect(q('database("loomws_ws_B").Orders')).toBe(DB_B);
    expect(q("cluster('c').database('loomws_ws_B').Orders")).toBe(DB_B);
    expect(q("database // note\n('loomws_ws_B').Orders")).toBe(DB_B); // comment between keyword and paren
    expect(q("database('LOOMWS_WS_B').Orders")).toBe('LOOMWS_WS_B'); // case variant
    expect(q("database(strcat('loomws_', 'ws_B')).Orders")).not.toBeNull(); // cannot be verified -> refused
    // Positive controls: sharing inside the workspace is ALLOWED.
    expect(q(`database('${DB_A}').Orders | take 1`)).toBeNull();
    expect(q('database().Orders | take 1')).toBeNull();
    expect(q('t2a2c17aaaf66_Orders | take 1')).toBeNull();
    // An item with no workspace id has no own database: every loomws_ reference is foreign.
    expect(foreignWorkspaceDatabaseReference(`database('${DB_A}').T`, '')).toBe(DB_A);
  });

  it('an item that DECLARES workspace B\'s database is refused by the guard with a TRUE 403, not silently re-pointed', async () => {
    const bad = item('bad', { database: DB_B });
    cosmos.byId = [bad];
    const r = await guardAdxItemRequest({ itemId: 'bad', itemType: 'kql-database', notFound: 'nf' });
    expect(r.res?.status).toBe(403);
    const body = await r.res!.json();
    expect(body.error).toContain(DB_B);
    expect(declaredForeignWorkspaceDatabase(bad)).toBe(DB_B);
    // Positive control: an item on its own workspace database gets a ctx.
    cosmos.byId = [item('ok', { kqlDatabase: DB_A })];
    const ok = await guardAdxItemRequest({ itemId: 'ok', itemType: 'kql-database', notFound: 'nf' });
    expect(ok.ctx?.database).toBe(DB_A);
  });
});

describe('resolveItemDatabase reads the recorded database (Gotcha 9)', () => {
  it('reads `kqlDatabase` (the key auto-bind stamps) - it used to fall through to the default database', () => {
    // Breaks on today's resolver: it ignores kqlDatabase and returns 'loomdb_default'.
    expect(resolveItemDatabase(item('a', { kqlDatabase: DB_A }))).toBe(DB_A);
  });

  it('the receipt outranks a user-writable declared key; a foreign workspace database is skipped, not resolved', () => {
    const withReceipt = item('a', {
      database: 'attacker_db',
      provisioning: { status: 'created', secondaryIds: { database: DB_A } },
    });
    expect(resolveItemDatabase(withReceipt)).toBe(DB_A);
    // Breaks if a foreign loomws_ name in a declared key resolves.
    expect(resolveItemDatabase(item('a', { database: DB_B }))).toBe('loomdb_default');
    expect(resolveItemDatabase(item('a', { provisioning: { status: 'created', secondaryIds: { database: DB_B } } }))).toBe('loomdb_default');
  });
});

describe('kusto-client: the default database is loomdb_default (bicep), not loomdb-default', () => {
  it('defaultDatabase() with LOOM_KUSTO_DEFAULT_DB unset, and resolveDatabase honours kqlDatabase + the workspace boundary', async () => {
    delete process.env.LOOM_KUSTO_DEFAULT_DB;
    vi.resetModules();
    const real = await vi.importActual<typeof import('@/lib/azure/kusto-client')>('@/lib/azure/kusto-client');
    // Breaks on the hyphen default ('loomdb-default'): a database that bicep never creates.
    expect(real.defaultDatabase()).toBe('loomdb_default');
    expect(real.resolveDatabase(null)).toBe('loomdb_default');
    expect(real.resolveDatabase({ id: 'a', workspaceId: WS_A, itemType: 'kql-database', displayName: 'A', state: { kqlDatabase: DB_A } })).toBe(DB_A);
    expect(real.resolveDatabase({ id: 'a', workspaceId: WS_A, itemType: 'kql-database', displayName: 'A', state: { databaseName: DB_B } })).toBe('loomdb_default');
  });
});

describe('AC9 - Dedicated KQL database is server-owned', () => {
  it('PATCH cannot set provisioning.dedicatedKqlDatabase (server-derived scope refuses it)', () => {
    const cur = { provisioning: { status: 'created', secondaryIds: { database: DB_A } } };
    // Breaks if `provisioning` is removed from SERVER_DERIVED_SCOPE_KEYS.
    expect(() => assertNoServerDerivedScopeChange({ provisioning: { status: 'created', dedicatedKqlDatabase: true } }, cur)).toThrow();
    // Positive control: an unrelated state change is not refused.
    expect(() => assertNoServerDerivedScopeChange({ note: 'x' }, cur)).not.toThrow();
  });

  const post = (id: string, body: unknown, family: 'kql-database' | 'eventhouse' = 'kql-database') =>
    (family === 'eventhouse' ? EH_DEDICATED_POST : KQL_DEDICATED_POST)(
      { json: async () => body, headers: new Headers(), nextUrl: new URL('http://x') } as unknown as NextRequest,
      { params: Promise.resolve({ id }) },
    );
  const get = (id: string, family: 'kql-database' | 'eventhouse' = 'kql-database') =>
    (family === 'eventhouse' ? EH_DEDICATED_GET : KQL_DEDICATED_GET)(
      { headers: new Headers(), nextUrl: new URL('http://x') } as unknown as NextRequest,
      { params: Promise.resolve({ id }) },
    );

  it.each(['kql-database', 'eventhouse'] as const)(
    '%s dedicated-db: a caller who is NOT authorized on the item gets 403 on GET and POST and nothing is saved; the owner gets 200',
    async (family) => {
      cosmos.byId = [item('own1', { kqlDatabase: DB_A }, WS_A, family)];
      // The non-owner: authorizeItemWorkspace answers with its refusal response.
      guard.authorizeItemWorkspace.mockResolvedValue(NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 }) as any);
      const g = await get('own1', family);
      const p = await post('own1', { dedicated: true }, family);
      // Breaks if the route stops calling the item guard (a session alone would reach 200).
      expect(g.status).toBe(403);
      expect(p.status).toBe(403);
      expect(kusto.saved).toHaveLength(0);
      // Positive control: the owner (guard returns null) is served, and the guard was asked about THIS item type.
      guard.authorizeItemWorkspace.mockResolvedValue(null as any);
      const ok = await get('own1', family);
      expect(ok.status).toBe(200);
      expect((await ok.json()).ok).toBe(true);
      expect(guard.authorizeItemWorkspace).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ itemId: 'own1', itemType: family }));
    },
  );

  it('the dedicated route works on an EMPTY item (200) and records the flag in state.provisioning only', async () => {
    cosmos.byId = [item('e1', { kqlDatabase: DB_A, provisioning: { status: 'created', secondaryIds: { shared: 'true', database: DB_A, tablePrefix: kqlTablePrefix('e1'), folder: 'F' } } })];
    kusto.tables = [{ name: `${kqlTablePrefix('other')}Theirs` }]; // a SIBLING's table: not this item's
    const res = await post('e1', { dedicated: true });
    expect(res.status).toBe(200);
    expect(kusto.saved).toHaveLength(1);
    const patch = kusto.saved[0] as any;
    expect(patch.provisioning.dedicatedKqlDatabase).toBe(true);
    expect(patch.provisioning.secondaryIds.shared).toBe('false');
    expect(patch.provisioning.secondaryIds.database).toBeUndefined(); // un-bound from the shared database
    expect(patch.kqlDatabase).toBeNull();
    expect(patch.autoBind).toBeNull();
  });

  it('...and returns 409 once the item HAS tables in the shared database: nothing is moved or deleted, nothing saved', async () => {
    cosmos.byId = [item('e2', { kqlDatabase: DB_A, provisioning: { status: 'created', secondaryIds: { shared: 'true', database: DB_A } } })];
    kusto.tables = [{ name: `${kqlTablePrefix('e2')}Orders` }, { name: `${kqlTablePrefix('other')}Theirs` }];
    const res = await post('e2', { dedicated: true });
    const body = await res.json();
    // Breaks if the table check is dropped: 200 and the item's tables are left behind.
    expect(res.status).toBe(409);
    expect(body.code).toBe('dedicated_kql_has_tables');
    expect(body.error).toMatch(/move the data first/);
    expect(body.error).toContain('1 table(s)'); // only THIS item's table counted, not the sibling's
    expect(kusto.saved).toHaveLength(0);
  });

  it('works through the eventhouse family too, and a non-boolean body is a 400', async () => {
    cosmos.byId = [item('h1', {}, WS_A, 'eventhouse')];
    expect((await post('h1', { dedicated: true }, 'eventhouse')).status).toBe(200);
    expect((await post('h1', { dedicated: 'yes' }, 'eventhouse')).status).toBe(400);
  });
});

describe('tables of the shared database are listed per item, friendly names, real names kept', () => {
  const a = kqlTablePrefix('item-a');
  const b = kqlTablePrefix('item-b');
  const scope = { mode: 'shared' as const, tablePrefix: a, folder: 'Item A' };

  it("an item sees ITS prefixed tables and not a sibling's; `name` stays the real queryable name", () => {
    const out = scopeTablesToItem([{ name: `${a}Orders` }, { name: `${b}Orders` }, { name: `${b}Mine`, folder: 'Item A' }], scope);
    // Breaks if the filter is dropped (sibling's table listed) or applied by folder alone (b's table in A's folder).
    expect(out.map((t) => t.name)).toEqual([`${a}Orders`]);
    expect(out[0].displayName).toBe('Orders');
  });

  it('hand-made tables with no prefix are kept for the item (not lost); another item\'s folder is not', () => {
    const out = scopeTablesToItem([{ name: 'ScratchT' }, { name: 'InMine', folder: 'Item A' }, { name: 'InTheirs', folder: 'Item B' }], scope);
    expect(out.map((t) => t.name)).toEqual(['ScratchT', 'InMine']);
  });

  it('a dedicated/legacy database is not filtered', () => {
    expect(scopeTablesToItem([{ name: 'X' }, { name: `${b}Y` }], { mode: 'dedicated', tablePrefix: '', folder: '' }).map((t) => t.name)).toEqual(['X', `${b}Y`]);
    expect(scopeTableNames(['X', `${b}Y`], { mode: 'legacy', tablePrefix: '', folder: '' })).toEqual(['X', `${b}Y`]);
    expect(friendlyTableLabel(scope, `${a}Orders`)).toBe('Orders');
    expect(friendlyTableLabel(scope, `${b}Orders`)).toBe(`${b}Orders`); // a sibling's name is never stripped
  });
});
