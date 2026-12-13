/**
 * #5614 item 6f - a new KQL item records its workspace database even when ADX
 * is still creating it.
 *
 * Runs the REAL create-time entry point (`autoBindOnCreate`), the REAL engine and
 * the REAL provider; only ADX (an in-memory fake behind `kusto-client`) and the
 * Cosmos item store are replaced.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - 'Accepted' / 'Creating' tests: `createDatabase` answers that state and the
 *     database is NOT listed yet. On the pre-fix provider `create` threw a 202
 *     "still provisioning", the engine returned `retry`, and NOTHING was persisted,
 *     so the stored item has no `provisioning` / `kqlDatabase` -> both assertions
 *     on the stored state fail.
 *   - deferred-seed test: an item that authors a table, created while the database
 *     is Accepted, must make ZERO table-creating commands (the database cannot take
 *     them yet). A provider that seeds anyway fails the command-count assertion.
 *   - positive control: a Succeeded create still seeds the table, so the deferral
 *     is not "never seed".
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const adx = vi.hoisted(() => ({
  dbs: new Set<string>(),
  createState: 'Accepted' as string,
  /** Does the created database appear in listDatabases straight away? */
  listedAfterCreate: false,
  cmds: [] as string[],
  tables: new Map<string, Set<string>>(),
}));

vi.mock('@/lib/azure/kusto-client', async (orig) => {
  const real = await orig<typeof import('@/lib/azure/kusto-client')>();
  return {
    ...real,
    kustoConfigGate: () => null,
    listDatabases: vi.fn(async () => [...adx.dbs].map((name) => ({ name }))),
    createDatabase: vi.fn(async (name: string) => {
      if (adx.listedAfterCreate) adx.dbs.add(name);
      return { provisioningState: adx.createState, id: `/dbs/${name}`, created: true };
    }),
    loadKustoItemUnscoped: vi.fn(async (id: string) => cosmos.docs.get(id) ?? null),
    listTables: vi.fn(async (db: string) => [...(adx.tables.get(db) ?? [])].map((name) => ({ name }))),
    executeQuery: vi.fn(async () => ({ columns: ['Count'], rows: [[0]], truncated: false })),
    ingestInline: vi.fn(async () => ({})),
    executeMgmtCommand: vi.fn(async (db: string, cmd: string) => {
      adx.cmds.push(cmd);
      const m = /^\.create table (\S+) /.exec(cmd);
      if (m) adx.tables.set(db, (adx.tables.get(db) ?? new Set()).add(m[1]));
      return { columns: [], rows: [], truncated: false };
    }),
  };
});

const cosmos = vi.hoisted(() => ({ docs: new Map<string, any>() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    item: (id: string) => ({
      read: async () => ({ resource: cosmos.docs.get(id) }),
      replace: async (next: any) => { cosmos.docs.set(id, next); return { resource: next }; },
    }),
  }),
}));

const guard = vi.hoisted(() => ({ denyWrite: false }));
vi.mock('@/lib/auth/workspace-guard', () => ({
  authorizeItemWorkspace: vi.fn(async (_s: unknown, o: { allowReadRoles?: boolean }) =>
    (!o.allowReadRoles && guard.denyWrite ? ({ status: 403 } as any) : null)),
}));

process.env.LOOM_KUSTO_CLUSTER_URI = 'https://adx.test';

import { autoBindOnCreate } from '@/lib/azure/auto-bind';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';
import { resolveItemDatabase } from '@/app/api/items/_lib/adx-item-scope';

const WS = 'ws-1';
const SHARED = workspaceDatabaseName(WS);

function newItem(id: string, state: Record<string, unknown> = {}, itemType = 'kql-database'): any {
  const doc = { id, itemType, workspaceId: WS, displayName: `KQL ${id}`, state };
  cosmos.docs.set(id, JSON.parse(JSON.stringify(doc)));
  return doc;
}

beforeEach(() => {
  adx.dbs.clear();
  adx.cmds.length = 0;
  adx.tables.clear();
  adx.createState = 'Accepted';
  adx.listedAfterCreate = false;
  cosmos.docs.clear();
  vi.clearAllMocks();
});

describe.each(['Accepted', 'Creating'])('create while ARM reports %s', (state) => {
  it(`a new kql-database is recorded against ${'loomws_<ws>'} (stored receipt + kqlDatabase), not left without a record`, async () => {
    adx.createState = state;
    const item = newItem('item-a');
    const outcome = await autoBindOnCreate(item, { timeoutMs: 5000 });
    // Breaks on the pre-fix provider: it threw 202 -> outcome 'retry', nothing persisted.
    expect(outcome?.status).toBe('bound');
    const stored = cosmos.docs.get('item-a').state;
    expect(stored.kqlDatabase).toBe(SHARED);
    expect(stored.provisioning.secondaryIds).toMatchObject({ database: SHARED, shared: 'true' });
    // The loaded item resolves to its own workspace database from the stored record.
    expect(resolveItemDatabase({ ...cosmos.docs.get('item-a') })).toBe(SHARED);
  });
});

describe('table seeding waits for a database that cannot take commands yet', () => {
  const BUNDLE = { kind: 'kql-database', tables: [{ name: 'Orders', columns: [{ name: 'id', type: 'string' }] }] };

  it('an item that authors a table, created while Accepted, is recorded and runs ZERO table commands', async () => {
    adx.createState = 'Accepted';
    const outcome = await autoBindOnCreate(newItem('item-b', { content: BUNDLE }), { timeoutMs: 5000 });
    expect(outcome?.status).toBe('bound');
    expect(cosmos.docs.get('item-b').state.kqlDatabase).toBe(SHARED);
    // Breaks if the provider seeds into a database ARM has only accepted.
    expect(adx.cmds.filter((c) => c.startsWith('.create table'))).toEqual([]);
  });

  describe('deferred seeding is completed when the item is opened', () => {
    const SESSION = { claims: { oid: 'o', tid: 't' } } as any;
    const tableCmds = () => adx.cmds.filter((c) => c.startsWith('.create table'));

    async function createWhileAccepted(id: string) {
      adx.createState = 'Accepted';
      await autoBindOnCreate(newItem(id, { content: BUNDLE }), { timeoutMs: 5000 });
      expect(tableCmds()).toEqual([]);
      // ARM finishes: the database is now Succeeded and listed.
      adx.dbs.add(SHARED);
    }

    it('a contributor opening the item creates the authored table (breaks if a receipt makes the open skip the bind)', async () => {
      const { loadKqlDatabaseForRead } = await import('@/app/api/items/_lib/adx-loaded-item-db');
      await createWhileAccepted('item-d');
      const r = await loadKqlDatabaseForRead(SESSION, 'item-d');
      expect(r.res).toBeUndefined();
      expect(tableCmds().length).toBeGreaterThanOrEqual(1);
      expect([...(adx.tables.get(SHARED) ?? [])].some((t) => t.endsWith('Orders'))).toBe(true);
    });

    it('a reader opening the same item runs NO table command', async () => {
      const { loadKqlDatabaseForRead } = await import('@/app/api/items/_lib/adx-loaded-item-db');
      await createWhileAccepted('item-e');
      guard.denyWrite = true;
      const r = await loadKqlDatabaseForRead(SESSION, 'item-e');
      expect(r.res).toBeUndefined();
      expect(tableCmds()).toEqual([]);
      guard.denyWrite = false;
    });
  });

  it('positive control: the same item created against a Succeeded database DOES create its table', async () => {
    adx.createState = 'Succeeded';
    adx.listedAfterCreate = true;
    const outcome = await autoBindOnCreate(newItem('item-c', { content: BUNDLE }), { timeoutMs: 5000 });
    expect(outcome?.status).toBe('bound');
    expect(adx.cmds.filter((c) => c.startsWith('.create table')).length).toBeGreaterThanOrEqual(1);
  });
});
