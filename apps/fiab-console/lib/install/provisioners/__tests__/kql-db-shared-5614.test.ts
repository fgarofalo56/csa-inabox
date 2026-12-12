/**
 * #5614 item 6 - KQL: ONE shared ADX database per Loom WORKSPACE
 * (`loomws_<workspaceId>`), the item's tables in it under an id-derived prefix
 * and a folder, table-level policies, dedicated only on opt-in
 * (`.claude/rules/shared-by-default.md`, ADR 0013).
 *
 * Every load-bearing assertion names the input that breaks it
 * (`.claude/rules/assertion-design.md`). The cluster is an in-memory fake behind
 * the `kusto-client` boundary, so the REAL provider (`adxDatabaseAutoBind`), the
 * REAL engine (`ensureAutoBinding`) and the REAL installer
 * (`kqlDatabaseProvisioner`) run; only ADX is replaced.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

// ── in-memory ADX cluster ───────────────────────────────────────────────────
const adx = vi.hoisted(() => ({
  dbs: new Set<string>(),
  tables: new Map<string, Map<string, { folder?: string }>>(),
  cmds: [] as Array<{ db: string; cmd: string }>,
  gate: null as null | { missing: string },
}));

vi.mock('@/lib/azure/kusto-client', async (orig) => {
  const real = await orig<typeof import('@/lib/azure/kusto-client')>();
  const createDatabase = vi.fn(async (name: string) => {
    adx.dbs.add(name);
    return { provisioningState: 'Succeeded', id: `/dbs/${name}`, created: true };
  });
  return {
    ...real,
    kustoConfigGate: () => adx.gate,
    listDatabases: vi.fn(async () => [...adx.dbs].map((name) => ({ name }))),
    createDatabase,
    listTables: vi.fn(async (db: string) =>
      [...(adx.tables.get(db) ?? new Map()).entries()].map(([name, v]) => ({ name, folder: v.folder }))),
    executeQuery: vi.fn(async () => ({ columns: ['Count'], rows: [[0]], truncated: false })),
    ingestInline: vi.fn(async () => ({})),
    executeMgmtCommand: vi.fn(async (db: string, cmd: string) => {
      adx.cmds.push({ db, cmd });
      const m = /^\.create table (\S+) \(.*?\)(?: with \(folder="([^"]*)"\))?$/s.exec(cmd);
      if (m) {
        const t = adx.tables.get(db) ?? new Map<string, { folder?: string }>();
        t.set(m[1], { folder: m[2] });
        adx.tables.set(db, t);
      }
      return { columns: [], rows: [], truncated: false };
    }),
  };
});

process.env.LOOM_KUSTO_CLUSTER_URI = 'https://adx.test';

import * as kusto from '@/lib/azure/kusto-client';
import { createHash } from 'node:crypto';
import { ensureAutoBinding, type AutoBindContext } from '@/lib/azure/auto-bind';
import { adxDatabaseAutoBind } from '@/lib/azure/auto-bind-providers';
import { kqlDatabaseProvisioner } from '../kql-db';
import {
  kqlTablePrefix,
  workspaceDatabaseName,
  resolveKqlPlacement,
} from '@/lib/azure/kql-workspace-db';
import { prefixEntityRefs, withFunctionFolder } from '../_seed-kql-bundle';

const createDatabase = kusto.createDatabase as unknown as ReturnType<typeof vi.fn>;

const BUNDLE = {
  kind: 'kql-database',
  tables: [
    { name: 'RawOrders', columns: [{ name: 'id', type: 'string' }] },
    { name: 'Orders', columns: [{ name: 'id', type: 'string' }] },
  ],
  functions: [{ name: 'CountOrders', body: '.create-or-alter function with (docstring = \'n (orders)\', folder = \'Old\') CountOrders() { Orders | count }' }],
  ingestionPolicies: [
    {
      table: 'Orders',
      policy: '.alter-merge table Orders policy retention softdelete = 30d\n'
        + ".alter table Orders policy update @'[{\"IsEnabled\":true,\"Source\":\"RawOrders\",\"Query\":\"RawOrders | project id\"}]'\n"
        + '.alter database loomdb policy retention softdelete = 1d',
    },
  ],
};

function ctx(itemId: string, workspaceId: string, state: Record<string, unknown> = {}, displayName = `KQL ${itemId}`): AutoBindContext {
  return { itemId, itemType: 'kql-database', displayName, workspaceId, state };
}
function bind(c: AutoBindContext) {
  return ensureAutoBinding(c, { providers: [adxDatabaseAutoBind], now: () => new Date('2026-12-10T00:00:00Z') });
}
function receiptOf(o: Awaited<ReturnType<typeof bind>>): Record<string, string> {
  if (o.status !== 'bound') throw new Error(`expected bound, got ${o.status}: ${JSON.stringify(o)}`);
  return ((o.statePatch.provisioning as any)?.secondaryIds ?? {}) as Record<string, string>;
}
/** The state an item carries after a bind (what the next open would read). */
function after(c: AutoBindContext, o: Awaited<ReturnType<typeof bind>>): Record<string, unknown> {
  if (o.status !== 'bound') throw new Error('not bound');
  return { ...c.state, ...(o.statePatch as Record<string, unknown>) };
}

beforeEach(() => {
  adx.dbs.clear();
  adx.tables.clear();
  adx.cmds.length = 0;
  adx.gate = null;
  vi.clearAllMocks();
});

describe('AC5 - the shared WORKSPACE database', () => {
  it('the 1st item in a workspace creates exactly loomws_<ws>; the 2nd makes ZERO createDatabase calls', async () => {
    const o1 = await bind(ctx('item-a', 'ws-1'));
    expect(o1.status).toBe('bound');
    // Breaks on today's provider: it creates a per-item DB named after the display name ('KQL_item_a').
    expect(createDatabase.mock.calls.map((c) => c[0])).toEqual(['loomws_ws_1']);

    const o2 = await bind(ctx('item-b', 'ws-1'));
    expect(o2.status).toBe('bound');
    // Breaks if the 2nd item creates its own DB, or re-PUTs the shared one (ARM PUT is create-OR-UPDATE and rewrites policies).
    expect(createDatabase.mock.calls.length).toBe(1);
    expect(receiptOf(o1).database).toBe('loomws_ws_1');
    expect(receiptOf(o2).database).toBe('loomws_ws_1');
  });

  it('a different workspace gets its OWN database (breaks if the name ignored the workspace id)', async () => {
    await bind(ctx('item-a', 'ws-1'));
    await bind(ctx('item-c', 'ws-2'));
    expect(createDatabase.mock.calls.map((c) => c[0])).toEqual(['loomws_ws_1', 'loomws_ws_2']);
  });

  it('a workspace id the ADX rules would truncate gets a hash suffix, so two long ids never share a database', () => {
    const a = workspaceDatabaseName('w'.repeat(60) + 'A');
    const b = workspaceDatabaseName('w'.repeat(60) + 'B');
    // Breaks if truncation alone were used: both would be 50 chars of 'loomws_www…' and collide.
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(50);
    expect(a).toMatch(/^[A-Za-z0-9_]+$/);
    // A GUID workspace id is the common case and stays readable (hyphens -> underscores only).
    expect(workspaceDatabaseName('0a1b2c3d-1111-2222-3333-444455556666')).toBe('loomws_0a1b2c3d_1111_2222_3333_444455556666');
  });

  it('the receipt is {shared:true, database, tablePrefix, folder}: ID-derived prefix, folder = display name', async () => {
    const o = await bind(ctx('item-a', 'ws-1', {}, 'Sales events'));
    const r = receiptOf(o);
    expect(r.shared).toBe('true');
    expect(r.database).toBe('loomws_ws_1');
    expect(r.folder).toBe('Sales events');
    // Literal pin: sha256('item-a')[0..12] = 2a2c17aaaf66 (computed independently of the implementation).
    expect(r.tablePrefix).toBe('t2a2c17aaaf66_');
  });

  it('the prefix is the same for two display names of ONE item and different for two items; no prefix is a prefix of another', () => {
    const renamed = resolveKqlPlacement({ itemId: 'item-a', displayName: 'Renamed completely', workspaceId: 'ws-1' });
    const original = resolveKqlPlacement({ itemId: 'item-a', displayName: 'Sales events', workspaceId: 'ws-1' });
    // Breaks if the prefix were derived from the display name (cf. #5624): a rename would orphan the tables.
    expect(renamed.tablePrefix).toBe(original.tablePrefix);
    const ids = ['item-a', 'item-b', 'item-c', 'item-d', '0a1b2c3d-1111', '0a1b2c3d-1112'];
    const prefixes = ids.map(kqlTablePrefix);
    expect(new Set(prefixes).size).toBe(ids.length);
    for (const p of prefixes) {
      expect(p).toMatch(/^t[0-9a-f]{12}_$/); // a valid ADX identifier, fixed length
      for (const q of prefixes) if (p !== q) expect(q.startsWith(p)).toBe(false);
    }
    // And it really is the id: sha256 of the id, not of anything else.
    expect(kqlTablePrefix('item-a')).toBe(`t${createHash('sha256').update('item-a').digest('hex').slice(0, 12)}_`);
  });

  it('tables are created prefixed, in the item folder, with TABLE-level policies and never a database policy', async () => {
    const c = ctx('item-a', 'ws-1', { content: BUNDLE }, 'Orders KQL');
    const o = await bind(c);
    expect(o.status).toBe('bound');
    const p = 't2a2c17aaaf66_';
    const cmds = adx.cmds.map((x) => x.cmd);
    // Breaks on today's seed (`.create table Orders (...)`: no prefix, no folder).
    expect(cmds).toContain(`.create table ${p}Orders (id:string) with (folder="Orders KQL")`);
    expect(cmds).toContain(`.create table ${p}RawOrders (id:string) with (folder="Orders KQL")`);
    expect(cmds.some((x) => /^\.create table (Orders|RawOrders) /.test(x))).toBe(false);
    // Table-level retention + caching (the creation defaults), per table.
    expect(cmds).toContain(`.alter-merge table ${p}Orders policy retention softdelete = 30d`);
    expect(cmds).toContain(`.alter table ${p}Orders policy caching hot = 7d`);
    // Breaks if a bundle's database-level policy were applied to the SHARED database.
    expect(cmds.some((x) => /^\.alter(-merge)?\s+database\b/i.test(x))).toBe(false);
    // The bundle's own cross-references follow the rename (an unrenamed update policy would feed a table that no longer exists).
    const upd = cmds.find((x) => /policy update/.test(x))!;
    expect(upd).toContain(`"Source":"${p}RawOrders"`);
    expect(upd).toContain(`${p}RawOrders | project id`);
    expect(upd).toContain(`.alter table ${p}Orders policy update`);
    // Functions are prefixed + foldered too (they are database-level objects, so an unprefixed name would collide across items).
    const fn = cmds.find((x) => /function/.test(x))!;
    expect(fn).toContain(`${p}CountOrders()`);
    expect(fn).toContain('folder = "Orders KQL"');
    expect(fn).not.toContain("folder = 'Old'");
    expect(fn).toContain(`${p}Orders | count`);
    // Positive control: the docstring's own ')' did not truncate the with-clause.
    expect(fn).toContain("docstring = 'n (orders)'");
  });

  it('the 2nd item with its own bundle is still SEEDED into the existing database (probe is slice-aware) and creates no DB', async () => {
    await bind(ctx('item-a', 'ws-1', { content: BUNDLE }, 'A'));
    const dbCreates = createDatabase.mock.calls.length;
    adx.cmds.length = 0;
    const o2 = await bind(ctx('item-b', 'ws-1', { content: BUNDLE }, 'B'));
    expect(o2.status).toBe('bound');
    const pb = kqlTablePrefix('item-b');
    // Breaks if the probe only checked "database exists": item B would be 'attached' and never get its tables.
    expect(adx.cmds.map((x) => x.cmd)).toContain(`.create table ${pb}Orders (id:string) with (folder="B")`);
    expect(createDatabase.mock.calls.length).toBe(dbCreates);
    // Item A's tables were not touched by B.
    expect(adx.cmds.some((x) => x.cmd.includes('t2a2c17aaaf66_') && /drop/.test(x.cmd))).toBe(false);
  });

  it('SELF-HEAL: a workspace database deleted out of band is re-created on the next open', async () => {
    const c = ctx('item-a', 'ws-1');
    const o1 = await bind(c);
    adx.dbs.clear();
    const o2 = await bind(ctx('item-a', 'ws-1', after(c, o1)));
    expect(o2.status).toBe('bound');
    // Breaks if the missing database were reported as an error / left unbound.
    expect(createDatabase.mock.calls.map((x) => x[0])).toEqual(['loomws_ws_1', 'loomws_ws_1']);
    expect(adx.dbs.has('loomws_ws_1')).toBe(true);
  });

  it('a steady-state open of a bound shared item writes nothing and creates nothing', async () => {
    const c = ctx('item-a', 'ws-1', { content: BUNDLE });
    const o1 = await bind(c);
    const next = ctx('item-a', 'ws-1', after(c, o1));
    const calls = createDatabase.mock.calls.length;
    const o2 = await bind(next);
    expect(o2.status === 'bound' && o2.changed).toBe(false);
    expect(createDatabase.mock.calls.length).toBe(calls);
  });
});

describe('AC6 - fail closed + the workspace boundary at the binding', () => {
  it('an item with no workspace id is UNAVAILABLE with a TRUE message and creates nothing (no fallback DB shared by id-less items)', async () => {
    const o = await bind(ctx('item-a', ''));
    expect(o.status).toBe('unavailable');
    if (o.status === 'unavailable') expect(o.reason).toMatch(/no workspace id/);
    expect(createDatabase).not.toHaveBeenCalled();
  });

  it("a recorded `kqlDatabase` naming ANOTHER workspace's database is never adopted", async () => {
    const o = await bind(ctx('item-a', 'ws-1', { kqlDatabase: 'loomws_ws_2' }));
    expect(o.status).toBe('bound');
    // Breaks if existingBinding trusted the recorded value: the item would bind to workspace 2's database.
    expect(receiptOf(o).database).toBe('loomws_ws_1');
    if (o.status === 'bound') expect(o.statePatch.kqlDatabase).toBe('loomws_ws_1');
  });

  it('the R7 preflight message names the REAL bicep modules and not data/adx.bicep', async () => {
    adx.gate = { missing: 'LOOM_KUSTO_CLUSTER_URI' };
    const pre = await adxDatabaseAutoBind.preflight(ctx('item-a', 'ws-1'));
    // Positive control first: the gate really fired (ok:true here would make the rest vacuous).
    expect(pre.ok).toBe(false);
    const reason = pre.ok ? '' : pre.reason;
    expect(reason).toContain('admin-plane/adx-cluster.bicep');
    expect(reason).toContain('landing-zone/adx.bicep');
    expect(reason).not.toContain('data/adx.bicep');
  });
});

describe('AC9 - Dedicated KQL database (opt-in, server-owned)', () => {
  it('opt-in recorded in the receipt -> the per-item path: own DB named after the item, flat receipt shared:false, UNprefixed tables', async () => {
    const c = ctx('item-d', 'ws-1', { provisioning: { status: 'created', dedicatedKqlDatabase: true }, content: BUNDLE }, 'My dedicated');
    const o = await bind(c);
    expect(o.status).toBe('bound');
    expect(createDatabase.mock.calls.map((x) => x[0])).toEqual(['My_dedicated']);
    const r = receiptOf(o);
    expect(r.shared).toBe('false');
    expect(r.database).toBe('My_dedicated');
    expect(r.tablePrefix).toBeUndefined();
    expect(adx.cmds.map((x) => x.cmd)).toContain('.create table Orders (id:string)');
  });

  it('a top-level `dedicatedKqlDatabase` (user-writable) is IGNORED: only the server-owned receipt opts in', async () => {
    const o = await bind(ctx('item-f', 'ws-1', { dedicatedKqlDatabase: true, provisioning: { dedicatedKqlDatabase: 'true' } }));
    // Breaks if the placement read the forged key: it would create a per-item DB.
    expect(createDatabase.mock.calls.map((x) => x[0])).toEqual(['loomws_ws_1']);
    expect(receiptOf(o).shared).toBe('true');
  });

  it('a dedicated database whose display name sanitises into the reserved loomws_ namespace is re-prefixed', () => {
    const p = resolveKqlPlacement({
      itemId: 'x', displayName: 'loomws_ws_9', workspaceId: 'ws-1',
      state: { provisioning: { dedicatedKqlDatabase: true } },
    });
    // Breaks if it could name another workspace's shared database.
    expect(p.database).toBe('kql_loomws_ws_9');
    expect(p.mode).toBe('dedicated');
  });

  it('a receipt-less item naming the database derived from its displayName is NOT re-created: it resolves its own workspace database', async () => {
    // Breaks if the self-heal accepts `dedicatedKqlDatabaseName(displayName)` without a server-owned opt-in:
    // createDatabase would be called with 'Derived_Name' (adx.dbs is empty, so the probe says missing).
    const o = await bind(ctx('item-r', 'ws-1', { kqlDatabase: 'Derived_Name' }, 'Derived Name'));
    expect(createDatabase.mock.calls.map((x) => x[0])).not.toContain('Derived_Name');
    expect(o.status).toBe('bound');
    if (o.status === 'bound') expect(o.statePatch.kqlDatabase).toBe('loomws_ws_1');
  });

  it('a dedicated first create whose displayName-derived target ALREADY EXISTS and is not in its records is refused: nothing recorded, no createDatabase/policy calls', async () => {
    // Breaks on the old attach: `probe` true -> via:'attached' + kqlDatabase:'Taken_Db' recorded.
    adx.dbs.add('Taken_Db');
    const o = await bind(ctx('item-t', 'ws-1', { provisioning: { status: 'created', dedicatedKqlDatabase: true }, content: BUNDLE }, 'Taken Db'));
    expect(o.status).toBe('unavailable');
    if (o.status === 'unavailable') expect(o.reason).toMatch(/"Taken_Db" already exists on this cluster and is not recorded for this item/);
    expect(createDatabase).not.toHaveBeenCalled();
    expect(adx.cmds).toEqual([]);
  });

  it('positive control: the same item whose target does NOT exist is created (201) and recorded', async () => {
    const o = await bind(ctx('item-t', 'ws-1', { provisioning: { status: 'created', dedicatedKqlDatabase: true } }, 'Taken Db'));
    expect(o.status).toBe('bound');
    expect(createDatabase.mock.calls.map((x) => x[0])).toEqual(['Taken_Db']);
    if (o.status === 'bound') {
      expect(o.record.via).toBe('created');
      expect(o.statePatch.kqlDatabase).toBe('Taken_Db');
    }
  });

  it('a PUT that updates (200, not a real create) is refused, not recorded', async () => {
    createDatabase.mockImplementationOnce(async (name: string) => ({ provisioningState: 'Succeeded', id: `/dbs/${name}`, created: false }));
    const o = await bind(ctx('item-u', 'ws-1', { provisioning: { status: 'created', dedicatedKqlDatabase: true } }, 'Raced Db'));
    expect(o.status).toBe('unavailable');
  });

  it('self-heal unaffected: the receipt database exists -> attaches normally, no create', async () => {
    adx.dbs.add('Taken_Db');
    const o = await bind(ctx('item-t', 'ws-1', {
      provisioning: { status: 'created', dedicatedKqlDatabase: true, secondaryIds: { database: 'Taken_Db' } },
    }, 'Taken Db'));
    expect(o.status).toBe('bound');
    expect(createDatabase).not.toHaveBeenCalled();
  });

  it('a LEGACY item (own database named by its receipt) stays on it, unmigrated', async () => {
    const c = ctx('item-l', 'ws-1', {
      kqlDatabase: 'Old_Per_Item',
      provisioning: { status: 'created', secondaryIds: { database: 'Old_Per_Item' } },
    });
    adx.dbs.add('Old_Per_Item');
    const o = await bind(c);
    expect(o.status).toBe('bound');
    expect(createDatabase).not.toHaveBeenCalled();
    if (o.status === 'bound') expect(o.record.backingName).toBe('Old_Per_Item');
  });
});

describe('the installer (Phase 2) lands in the same shared database', () => {
  const baseInput = (id: string, name: string) => ({
    session: {} as never,
    target: { mode: 'shared' } as never,
    cosmosItemId: id,
    workspaceId: 'ws-1',
    displayName: name,
    content: BUNDLE,
    appId: 'app-x',
  });

  it('two installs in one workspace create ONE database; the receipt is the shared shape', async () => {
    process.env.LOOM_KUSTO_CLUSTER_URI = 'https://adx.test';
    const r1 = await kqlDatabaseProvisioner(baseInput('item-a', 'First'));
    const r2 = await kqlDatabaseProvisioner(baseInput('item-b', 'Second'));
    expect(r1.status).toBe('created');
    expect(r2.status).toBe('created');
    // Breaks on today's installer: it creates 'First' and 'Second' databases.
    expect(createDatabase.mock.calls.map((x) => x[0])).toEqual(['loomws_ws_1']);
    expect(r2.secondaryIds).toMatchObject({ shared: 'true', database: 'loomws_ws_1', folder: 'Second', tablePrefix: kqlTablePrefix('item-b') });
  });
});

describe('bundle rewriting helpers', () => {
  it('prefixEntityRefs rewrites bare references but not members, column definitions or JSON keys', () => {
    const out = prefixEntityRefs('Orders | where x.Orders == 1 | project Orders:int', ['Orders'], 'p_');
    // `x.Orders` (member) and `Orders:int` (definition) are untouched; the bare reference is rewritten.
    expect(out).toBe('p_Orders | where x.Orders == 1 | project Orders:int');
  });

  it('withFunctionFolder leaves an unparseable with-clause exactly as authored', () => {
    const bad = ".create-or-alter function with (docstring = 'unterminated Name() { 1 }";
    expect(withFunctionFolder(bad, 'F')).toBe(bad);
  });
});

describe('B3 - the shared-database seed runs only commands on the item\'s own tables', () => {
  const P = 't2a2c17aaaf66_'; // sha256('item-a')[0..12], pinned by the AC5 test above
  const seedWith = async (bundle: any) => {
    const c = ctx('item-a', 'ws-1', { content: bundle }, 'Orders KQL');
    const o = await bind(c);
    return { o, cmds: adx.cmds.map((x) => x.cmd) };
  };
  const base = (over: Record<string, unknown>) => ({ ...BUNDLE, ...over });

  it('a control script whose 2nd line reads another database is refused, line 1 still runs (positive control)', async () => {
    const { cmds } = await seedWith(base({
      ingestionPolicies: [{
        table: 'Orders',
        policy: '.alter-merge table Orders policy retention softdelete = 30d\n.alter database loomws_ws_B policy retention softdelete = 1d',
      }],
    }));
    // Breaks if only the FIRST line is vetted: the 2nd line would reach ADX.
    expect(cmds.some((x) => x.includes('loomws_ws_B'))).toBe(false);
    // Breaks if the filter refuses everything.
    expect(cmds).toContain(`.alter-merge table ${P}Orders policy retention softdelete = 30d`);
  });

  it('a line on a table that is not this item\'s, or a non-table command, is refused (3rd and 4th line, not only the 2nd)', async () => {
    const { cmds } = await seedWith(base({
      ingestionPolicies: [{
        table: 'Orders',
        policy: [
          '.alter-merge table Orders policy retention softdelete = 30d',
          '.alter-merge table SomeoneElsesTable policy retention softdelete = 1d',
          '.drop table Orders',
          '.show databases',
        ].join('\n'),
      }],
    }));
    expect(cmds.some((x) => /SomeoneElsesTable|\.drop table|\.show databases/.test(x))).toBe(false);
    expect(cmds).toContain(`.alter-merge table ${P}Orders policy retention softdelete = 30d`);
  });

  it("a seeded function body containing database('loomws_ws_B') is refused, and a plain one is created", async () => {
    const { cmds } = await seedWith(base({
      functions: [
        { name: 'Peek', body: ".create-or-alter function Peek() { database('loomws_ws_B').Orders | take 1 }" },
        { name: 'CountOrders', body: '.create-or-alter function CountOrders() { Orders | count }' },
      ],
    }));
    // Breaks if the B2 guard is not run over function bodies.
    expect(cmds.some((x) => x.includes('loomws_ws_B'))).toBe(false);
    // Breaks if the guard refuses every function.
    expect(cmds.some((x) => x.includes(`${P}CountOrders`))).toBe(true);
  });

  it('an update policy whose query reads another database is refused', async () => {
    const { cmds } = await seedWith(base({
      ingestionPolicies: [{
        table: 'Orders',
        policy: ".alter table Orders policy update @'[{\"IsEnabled\":true,\"Source\":\"RawOrders\",\"Query\":\"database(\\'loomws_ws_B\\').T | project id\"}]'",
      }],
    }));
    expect(cmds.some((x) => x.includes('loomws_ws_B'))).toBe(false);
  });

  it('ingestionPolicies[].table outside the prefix is refused (a table the bundle does not declare)', async () => {
    const { cmds } = await seedWith(base({
      ingestionPolicies: [
        { table: 'NotMine', policy: '{"MaximumBatchingTimeSpan":"00:00:30"}' },
        { table: 'Orders', policy: '{"MaximumBatchingTimeSpan":"00:00:30"}' },
      ],
    }));
    // Breaks if the table is not resolved to the prefix: `.alter table NotMine policy ingestionbatching` would run.
    expect(cmds.some((x) => x.includes('NotMine'))).toBe(false);
    // Positive control: the declared table's policy runs, on the prefixed name.
    expect(cmds.some((x) => x.startsWith(`.alter table ${P}Orders policy ingestionbatching`))).toBe(true);
  });

  it('a table or column name that is not a plain identifier is refused, not interpolated', async () => {
    const { cmds } = await seedWith(base({
      tables: [
        { name: 'Bad (id:string); .drop table X; .create table Y', columns: [{ name: 'id', type: 'string' }] },
        { name: 'Orders', columns: [{ name: 'id', type: 'string' }] },
      ],
    }));
    expect(cmds.some((x) => x.includes('.drop table X'))).toBe(false);
    expect(cmds.some((x) => x.startsWith(`.create table ${P}Orders `))).toBe(true);
  });

  it('sharedControlLineAllowed: only create/alter on a table carrying the prefix', async () => {
    const { sharedControlLineAllowed } = await import('../_seed-kql-bundle');
    expect(sharedControlLineAllowed(`.alter table ${P}T policy caching hot = 1d`, P)).toBe(true);
    expect(sharedControlLineAllowed(`.create-merge table ${P}T (a:string)`, P)).toBe(true);
    expect(sharedControlLineAllowed('.alter table T policy caching hot = 1d', P)).toBe(false);
    expect(sharedControlLineAllowed(`.alter database ${P}x policy retention softdelete = 1d`, P)).toBe(false);
    expect(sharedControlLineAllowed(`.drop table ${P}T`, P)).toBe(false);
    // The bare prefix is not a table.
    expect(sharedControlLineAllowed(`.alter table ${P} policy caching hot = 1d`, P)).toBe(false);
  });
});

describe('legacy self-heal re-creates only a name the server owns', () => {
  it('a name that exists only in user-writable state.database is NOT created or bound; the item resolves its own workspace database', async () => {
    const c = ctx('item-z', 'ws-1', { database: 'someone_elses_db' });
    const o = await bind(c);
    // Breaks if `create` is called with the user-writable name.
    expect(createDatabase.mock.calls.map((x) => x[0])).not.toContain('someone_elses_db');
    expect(o.status).toBe('bound');
    if (o.status === 'bound') expect(o.statePatch.kqlDatabase).toBe('loomws_ws_1');
  });

  it('a receipt-named own database that was deleted out of band IS re-created (positive control)', async () => {
    const c = ctx('item-y', 'ws-1', {
      database: 'Own_Legacy_Db',
      provisioning: { status: 'created', secondaryIds: { database: 'Own_Legacy_Db' } },
    });
    const o = await bind(c);
    expect(o.status).toBe('bound');
    expect(createDatabase.mock.calls.map((x) => x[0])).toContain('Own_Legacy_Db');
  });
});

describe('auto-bind binds and writes only to databases recorded for the item (#5614)', () => {
  for (const key of ['kqlDatabase', 'database'] as const) {
    it(`state.${key}='other_db' (exists on the cluster, not recorded): no bind, no write, no create; the item resolves its own database`, async () => {
      // Breaks on the old `existingBinding`: the probe found other_db, the engine bound it
      // (via:'existing') and wrote kqlDatabase:'other_db'.
      adx.dbs.add('other_db');
      const c = ctx('item-p', 'ws-1', { [key]: 'other_db', content: BUNDLE });
      const o = await bind(c);
      expect(o.status).toBe('bound');
      if (o.status === 'bound') {
        expect(o.statePatch.kqlDatabase).toBe('loomws_ws_1');
        expect(o.record.backingName).toBe('loomws_ws_1');
      }
      expect(adx.cmds.filter((x) => x.db === 'other_db')).toEqual([]);
      expect(createDatabase.mock.calls.map((x) => x[0])).not.toContain('other_db');
    });
  }

  it('a user-patched autoBind record naming an unrecorded database is not adopted as the candidate', async () => {
    // Breaks if the engine probes record.backingName without the provider's acceptsCandidate.
    adx.dbs.add('other_db');
    const c = ctx('item-q', 'ws-1', {
      content: BUNDLE,
      autoBind: { provider: 'adx-database', backingName: 'other_db', sourceName: 'x', sanitized: false, via: 'created', boundAt: '2026-12-01T00:00:00Z' },
    });
    const o = await bind(c);
    expect(o.status).toBe('bound');
    if (o.status === 'bound') expect(o.record.backingName).toBe('loomws_ws_1');
    expect(adx.cmds.filter((x) => x.db === 'other_db')).toEqual([]);
  });

  it('dedicated first create whose target exists and is unrecorded: refused with ZERO createDatabase calls (the existence check precedes the PUT)', async () => {
    // Breaks on the PUT-before-check order: createDatabase ran (an ARM Create-Or-Update that
    // rewrites softDelete/hotCache on the existing database) before the 200 was refused.
    // `create` is called directly so the probe's own guard is not what is measured.
    adx.dbs.add('Taken_Db');
    const c = ctx('item-t2', 'ws-1', { provisioning: { status: 'created', dedicatedKqlDatabase: true } }, 'Taken Db');
    await expect(adxDatabaseAutoBind.create('Taken_Db', {}, c)).rejects.toMatchObject({ code: 'kql_database_name_taken' });
    expect(createDatabase).toHaveBeenCalledTimes(0);
  });

  it('a dedicated create fails closed when the database list cannot be read: no createDatabase', async () => {
    (kusto.listDatabases as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('list down'));
    const c = ctx('item-t3', 'ws-1', { provisioning: { status: 'created', dedicatedKqlDatabase: true } }, 'Fresh Db');
    await expect(adxDatabaseAutoBind.create('Fresh_Db', {}, c)).rejects.toThrow('list down');
    expect(createDatabase).toHaveBeenCalledTimes(0);
  });

  it('positive control: the receipt database, absent, is re-created (self-heal) after the list', async () => {
    const c = ctx('item-t4', 'ws-1', { provisioning: { status: 'created', secondaryIds: { database: 'Own_Db' } } });
    const o = await bind(c);
    expect(o.status).toBe('bound');
    expect(createDatabase.mock.calls.map((x) => x[0])).toEqual(['Own_Db']);
  });

  it("no seed or policy write reaches an unrecorded database; the item's own receipt database is still seeded", async () => {
    // Breaks on the old gate: attaching other_db seeded the bundle (adx.cmds with db:'other_db').
    adx.dbs.add('other_db');
    const bad = await bind(ctx('item-s', 'ws-1', { kqlDatabase: 'other_db', content: BUNDLE }));
    expect(bad.status).toBe('bound');
    expect(adx.cmds.some((x) => x.db === 'other_db')).toBe(false);
    adx.cmds.length = 0;
    adx.dbs.clear();
    const good = await bind(ctx('item-s2', 'ws-1', { provisioning: { status: 'created', secondaryIds: { database: 'Own_Db' } }, content: BUNDLE }));
    expect(good.status).toBe('bound');
    expect(adx.cmds.some((x) => x.db === 'Own_Db' && /\.create table/.test(x.cmd))).toBe(true);
  });
});
