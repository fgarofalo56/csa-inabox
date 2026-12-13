/**
 * #5614 item 8 step 1 - the read-only legacy-KQL count script
 * (scripts/csa-loom/shared-by-default-legacy-kql.mjs) mirrors the TS that decides
 * what auto-bind and the item routes do with a KQL item. A mirror is a
 * transcription, so this test LIFTS the answer from the real TS functions
 * (kqlReceiptDatabase, kqlOwnedDatabases, kqlServerState, workspaceDatabaseName,
 * declaredUnentitledDatabase, declaredDatabases, namesOf) and runs the same
 * fixtures through the .mjs; any drift between the two turns it red.
 *
 * What would break each assertion is named at its site (assertion-design.md).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kqlOwnedDatabases, kqlServerState } from '../auto-bind-providers';
import { kqlReceiptDatabase, workspaceDatabaseName, isPlatformDatabase } from '../kql-workspace-db';
import { declaredUnentitledDatabase, declaredDatabases, namesOf } from '../../../app/api/items/_lib/adx-item-scope';
// @ts-expect-error - plain .mjs script, no type declarations
import * as legacy from '../../../../../scripts/csa-loom/shared-by-default-legacy-kql.mjs';

const WS = '11111111-2222-3333-4444-555555555555';
const OTHER_WS = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const WS_DB = workspaceDatabaseName(WS);

type Cls = 'shared' | 'dedicated' | 'legacy-L1' | 'legacy-L2' | 'legacy-route' | 'unbound';
interface Flags { l1: string[]; l2: string[]; route: string[]; repoint: string[] }
interface Fixture {
  name: string;
  workspaceId: string;
  state: Record<string, unknown>;
  /** LITERAL expected primary class: a mirror drifting AND the TS drifting together still fails. */
  expected: Cls;
  /** LITERAL expected flag lists; omitted lists must be empty. */
  flags?: Partial<Flags>;
}

const rec = (status: string, sids: Record<string, string>, resourceId?: string) => ({
  provisioning: { status, secondaryIds: sids, ...(resourceId ? { resourceId } : {}) },
});

const FIXTURES: Fixture[] = [
  { name: 'shared receipt', workspaceId: WS, expected: 'shared', state: rec('created', { shared: 'true', database: WS_DB }) },
  { name: 'receipt = workspace db without the flag', workspaceId: WS, expected: 'shared', state: rec('exists', { database: WS_DB }) },
  { name: 'dedicated receipt', workspaceId: WS, expected: 'dedicated', state: rec('created', { database: 'my_own_db', shared: 'false' }) },
  { name: 'receipt via resourceId only', workspaceId: WS, expected: 'dedicated', state: rec('created', {}, 'rid_db') },
  { name: 'non-created receipt is no receipt; state.kqlDatabase is legacy', workspaceId: WS, expected: 'legacy-L1', flags: { l1: ['legacy_a'], route: ['legacy_a'] }, state: { ...rec('failed', { database: 'receipt_db' }), kqlDatabase: 'legacy_a' } },
  { name: 'foreign workspace db in the receipt is ignored; state.database legacy', workspaceId: WS, expected: 'legacy-L1', flags: { l1: ['legacy_b'], route: ['legacy_b'] }, state: { ...rec('created', { database: workspaceDatabaseName(OTHER_WS) }), database: 'legacy_b' } },
  { name: 'platform db in the receipt is ignored; unbound', workspaceId: WS, expected: 'unbound', state: rec('created', { database: 'loomdb_default' }) },
  { name: 'env default db in the receipt is ignored', workspaceId: WS, expected: 'unbound', state: rec('created', { database: 'custom_default_db' }) },
  { name: 'L1 via kqlDatabase', workspaceId: WS, expected: 'legacy-L1', flags: { l1: ['legacy_c'], route: ['legacy_c'] }, state: { kqlDatabase: 'legacy_c' } },
  { name: 'L1 via database, padded with spaces', workspaceId: WS, expected: 'legacy-L1', flags: { l1: ['legacy_d'], route: ['legacy_d'] }, state: { database: '  legacy_d  ' } },
  { name: 'kqlDatabase owned by adxCreatedDatabases is NOT legacy', workspaceId: WS, expected: 'dedicated', state: { kqlDatabase: 'owned_e', adxCreatedDatabases: ['owned_e'] } },
  { name: 'kqlDatabase = own workspace db is not legacy', workspaceId: WS, expected: 'unbound', state: { kqlDatabase: WS_DB } },
  { name: 'kqlDatabase = foreign workspace db is dropped by TS but not "legacy" (loomws_)', workspaceId: WS, expected: 'unbound', state: { kqlDatabase: workspaceDatabaseName(OTHER_WS) } },
  { name: 'L2: state.databases only', workspaceId: WS, expected: 'legacy-L2', flags: { l2: ['eh_one', 'eh_two'] }, state: { databases: ['eh_one', 'eh_two'] } },
  { name: 'databases fully recorded in adxCreatedDatabases is not L2', workspaceId: WS, expected: 'dedicated', state: { databases: ['eh_one'], adxCreatedDatabases: ['eh_one'] } },
  { name: 'L2 partial: one of two recorded', workspaceId: WS, expected: 'legacy-L2', flags: { l2: ['eh_two'] }, state: { databases: ['eh_one', 'eh_two'], adxCreatedDatabases: ['eh_one'] } },
  // B4: L1 used to hide the L2 name; now both are reported.
  { name: 'B4: L1 primary AND the L2 name is still reported', workspaceId: WS, expected: 'legacy-L1', flags: { l1: ['a_legacy'], route: ['a_legacy'], l2: ['b_legacy'] }, state: { kqlDatabase: 'a_legacy', databases: ['b_legacy'] } },
  { name: 'nothing recorded', workspaceId: WS, expected: 'unbound', state: {} },
  { name: 'non-string kqlDatabase is not a name', workspaceId: WS, expected: 'unbound', state: { kqlDatabase: 42, database: null } },
  { name: 'no workspace id: any loomws_ receipt is foreign', workspaceId: '', expected: 'unbound', state: rec('created', { database: WS_DB }) },
  // B1: a usable receipt used to return before state.databases was read.
  { name: 'B1: dedicated receipt + extra declared database', workspaceId: WS, expected: 'dedicated', flags: { l2: ['eh_extra'] }, state: { ...rec('created', { database: 'eh_main' }), databases: ['eh_main', 'eh_extra'] } },
  { name: 'B1: shared receipt + extra declared database', workspaceId: WS, expected: 'shared', flags: { l2: ['eh_extra'] }, state: { ...rec('created', { shared: 'true', database: WS_DB }), databases: ['eh_extra'] } },
  // B2: databaseName was neither projected nor classified.
  { name: 'B2: state.databaseName with no receipt', workspaceId: WS, expected: 'legacy-route', flags: { route: ['legacy_x'] }, state: { databaseName: 'legacy_x' } },
  { name: 'B2: databaseName = own workspace db is entitled', workspaceId: WS, expected: 'unbound', state: { databaseName: WS_DB } },
  // B3: {name} object entries.
  { name: 'B3: databases entry shaped {name}', workspaceId: WS, expected: 'legacy-L2', flags: { l2: ['eh_obj'] }, state: { databases: [{ name: 'eh_obj' }] } },
  { name: 'B3: object entry recorded in adxCreatedDatabases is entitled', workspaceId: WS, expected: 'dedicated', state: { databases: [{ name: 'eh_o2' }], adxCreatedDatabases: [{ name: 'eh_o2' }] } },
  // P4: a receipt exists but kqlDatabase names another database.
  { name: 'P4: receipt + differing kqlDatabase is a re-point', workspaceId: WS, expected: 'dedicated', flags: { repoint: ['old_db'] }, state: { ...rec('created', { database: 'my_own_db' }), kqlDatabase: 'old_db' } },
  // existingBinding used `kqlDatabase || database`: the legacy `database` key alone was bound too.
  { name: 'P4: receipt + differing state.database (no kqlDatabase) is a re-point', workspaceId: WS, expected: 'dedicated', flags: { repoint: ['old_db'] }, state: { ...rec('created', { database: 'my_own_db' }), database: 'old_db' } },
  { name: 'P4: receipt + kqlDatabase equal to the receipt is not',workspaceId: WS, expected: 'dedicated', state: { ...rec('created', { database: 'my_own_db' }), kqlDatabase: 'my_own_db' } },
];

const ENV_KEY = 'LOOM_KUSTO_DEFAULT_DB';
let savedEnv: string | undefined;
beforeAll(() => { savedEnv = process.env[ENV_KEY]; process.env[ENV_KEY] = 'custom_default_db'; });
afterAll(() => { if (savedEnv === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = savedEnv; });

const ctxOf = (f: Fixture) => ({ itemId: 'item-1', itemType: 'kql-database', displayName: 'N', workspaceId: f.workspaceId, state: f.state });

/** Names kqlServerState DROPPED from the given user-writable keys, non-loomws_ only (TS-lifted). */
function tsDropped(f: Fixture, keys: string[]): string[] {
  const kept = kqlServerState(ctxOf(f));
  const out: string[] = [];
  for (const k of keys) {
    const v = f.state[k];
    if (typeof v === 'string' && v.trim() && !(k in kept)) {
      const n = v.trim();
      if (!n.toLowerCase().startsWith('loomws_') && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

describe('legacy KQL classifier mirrors the TS (#5614)', () => {
  for (const f of FIXTURES) {
    describe(f.name, () => {
      const item = { id: 'item-1', workspaceId: f.workspaceId, itemType: 'kql-database', state: f.state };
      const tsItem = { state: f.state, workspaceId: f.workspaceId, displayName: 'N' };

      it('receipt database equals kqlReceiptDatabase', () => {
        // Breaks when the .mjs foreign/platform/status filter differs from the TS for this state.
        expect(legacy.receiptDatabase(f.state, f.workspaceId)).toBe(kqlReceiptDatabase(f.state, f.workspaceId));
      });

      it('owned databases equal kqlOwnedDatabases', () => {
        // Breaks when the .mjs owned set omits/adds a database (incl. a different workspace-db hash).
        expect([...legacy.ownedDatabases(item)].sort()).toEqual([...kqlOwnedDatabases(ctxOf(f))].sort());
      });

      it('names dropped from user-writable state equal kqlServerState', () => {
        // Breaks when the .mjs would call a name legacy that TS keeps (or the reverse).
        expect(legacy.droppedNonWorkspace(item, ['kqlDatabase', 'database'])).toEqual(tsDropped(f, ['kqlDatabase', 'database']));
      });

      it('first route name equals declaredUnentitledDatabase', () => {
        // Breaks when the .mjs route set differs from what the item routes refuse (409), incl. databaseName.
        expect(legacy.routeNames(item)[0] ?? null).toBe(declaredUnentitledDatabase(tsItem));
      });

      it('L2 names are exactly the state.databases entries declaredDatabases does not admit', () => {
        // Breaks when an entry the item routes still admit is reported (or one they refuse is missed), for string and {name} entries.
        const admitted = declaredDatabases(tsItem);
        const expected = [...new Set(namesOf(f.state.databases))]
          .filter((n) => !admitted.includes(n) && !n.toLowerCase().startsWith('loomws_') && !isPlatformDatabase(n));
        expect(legacy.l2Names(item)).toEqual(expected);
      });

      it('re-point names equal what kqlServerState drops from kqlDatabase when a receipt exists', () => {
        // Breaks when the .mjs reports a re-point without a receipt, or misses one with a receipt.
        const first = ['kqlDatabase', 'database'].find((k) => typeof f.state[k] === 'string' && (f.state[k] as string).trim());
        const expected = kqlReceiptDatabase(f.state, f.workspaceId) && first ? tsDropped(f, [first]) : [];
        expect(legacy.repointNames(item)).toEqual(expected);
      });

      it(`classifies as ${f.expected} with the literal flags`, () => {
        // Breaks when classifyItem returns another primary class or any other flag list for this fixture.
        const c = legacy.classifyItem(item);
        expect(c.class).toBe(f.expected);
        expect(c.flags).toEqual({ l1: [], l2: [], route: [], repoint: [], ...f.flags });
      });
    });
  }

  it('workspaceDatabaseName agrees on plain, upper-case, punctuated, long and unicode ids', () => {
    // 'ws.380' hashes (fnv1a) to 007d6df8: it breaks a mirror whose hash is not zero-padded to 8 hex (measured).
    const ids = [WS, WS.toUpperCase(), 'ws.with.dots', 'x'.repeat(80), 'ws-éè', ' padded-id ', 'ws.380'];
    for (const id of ids) {
      expect(legacy.workspaceDatabaseName(id), `id ${JSON.stringify(id)}`).toBe(workspaceDatabaseName(id));
    }
  });

  it('an empty workspace id throws in both (no shared fallback name)', () => {
    expect(() => workspaceDatabaseName('')).toThrow();
    expect(() => legacy.workspaceDatabaseName('')).toThrow();
  });
});

describe('classifyAll: counts, flags, recycled, claimed-elsewhere (#5614)', () => {
  const mk = (id: string, itemType: string, state: Record<string, unknown>, ws = WS) => ({ id, workspaceId: ws, itemType, state });

  it('counts sum to the non-recycled KQL population and claimed-elsewhere names the OTHER items', () => {
    const items = [
      mk('a', 'kql-database', { kqlDatabase: 'shared_legacy' }),
      mk('b', 'kql-database', { databaseName: 'shared_legacy' }, OTHER_WS), // claims via databaseName
      mk('c', 'eventhouse', { databases: ['only_c'] }),
      mk('d', 'kql-queryset', { database: 'only_c' }), // a NON-kql item claiming only_c
      mk('g', 'kql-dashboard', { databases: [{ name: 'only_c' }] }), // object-shaped claim + a dashboard in WS
      mk('e', 'kql-database', rec('created', { shared: 'true', database: WS_DB })),
      mk('f', 'kql-database', {}),
      mk('z', 'lakehouse', { database: 'ignored_not_kql' }),
    ];
    const r = legacy.classifyAll(items);
    // Breaks if the lakehouse/queryset/dashboard is counted (total would exceed 5) or a class is miscounted.
    expect(r.total).toBe(5);
    expect(r.counts).toEqual({ shared: 1, dedicated: 0, 'legacy-L1': 1, 'legacy-L2': 1, 'legacy-route': 1, unbound: 1 });
    expect(r.flagCounts).toEqual({ l1: 1, l2: 1, route: 2, repoint: 0 });
    const byId = Object.fromEntries(r.rows.map((x: any) => [x.itemId, x]));
    // Breaks if an item lists itself, if databaseName claims are not indexed, or the other holder is missed.
    expect(byId.a.databases).toEqual([{ name: 'shared_legacy', kinds: ['l1', 'route'], claimedElsewhere: ['b'] }]);
    expect(byId.b.databases).toEqual([{ name: 'shared_legacy', kinds: ['route'], claimedElsewhere: ['a'] }]);
    // Breaks if claims are limited to KQL types (d) or {name} object entries are not read (g).
    expect(byId.c.databases).toEqual([{ name: 'only_c', kinds: ['l2'], claimedElsewhere: ['d', 'g'] }]);
    // Breaks if kql-dashboards in the workspace are not counted: g is the only one in WS.
    expect(byId.c.sameWorkspaceDashboards).toBe(1);
    expect(byId.b.sameWorkspaceDashboards).toBe(0);
  });

  it('P3: recycled items are not classified and are counted apart', () => {
    const items = [
      mk('live', 'kql-database', { kqlDatabase: 'legacy_live' }),
      mk('bin1', 'kql-database', { kqlDatabase: 'legacy_bin', _recycled: { deletedAt: '2026-01-01' } }),
      mk('bin2', 'eventhouse', { databases: ['x_bin'], _recycled: { deletedAt: '2026-01-01' } }),
      mk('null', 'eventhouse', { _recycled: null }), // null is NOT recycled (NOT_RECYCLED)
    ];
    const r = legacy.classifyAll(items);
    // Breaks if recycled items stay in the classes (total 4, L1 2) or are not counted (recycled 0).
    expect(r.total).toBe(2);
    expect(r.recycled).toBe(2);
    expect(r.counts['legacy-L1']).toBe(1);
    expect(r.counts.unbound).toBe(1);
  });

  it('P4: the re-point column counts receipt-bearing items whose kqlDatabase differs', () => {
    const r = legacy.classifyAll([
      { id: 'p', workspaceId: WS, itemType: 'kql-database', state: { ...rec('created', { database: 'my_own_db' }), kqlDatabase: 'old_db' } },
      { id: 'q', workspaceId: WS, itemType: 'kql-database', state: rec('created', { database: 'my_own_db' }) },
    ]);
    expect(r.flagCounts.repoint).toBe(1); // breaks if q (no differing kqlDatabase) is counted, or p is missed
    expect(r.counts.dedicated).toBe(2);
  });
});

describe('published output carries no database name and no subscription id (P1, P2)', () => {
  const SUB = 'deadbeef-0000-4000-8000-123456789abc';
  const sha12 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);
  const items = [
    { id: 'it-1', workspaceId: WS, itemType: 'kql-database', state: { kqlDatabase: 'secret_legacy_name' } },
    { id: 'it-2', workspaceId: WS, itemType: 'eventhouse', state: { databases: [{ name: 'secret_l2_name' }] } },
  ];

  it('stdout, step summary and artifact files contain hashes, never the names or the subscription id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-kql-'));
    const summary = join(dir, 'summary.md');
    const out = join(dir, 'out');
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
    try {
      const code = await legacy.main(
        { LOOM_SUBSCRIPTIONS: SUB, OUT_DIR: out, GITHUB_STEP_SUMMARY: summary } as Record<string, string>,
        { az: () => '', readImpl: async () => ({ items, cosmosAccount: 'cosmos-loom-x', pages: 1 }) },
      );
      expect(code).toBe(0);
    } finally { console.log = orig; }
    const everything = [logs.join('\n'), readFileSync(summary, 'utf8'),
      ...readdirSync(out).map((f) => readFileSync(join(out, f), 'utf8'))].join('\n');
    // Breaks if any output path prints a database name or the subscription id.
    for (const secret of ['secret_legacy_name', 'secret_l2_name', SUB]) expect(everything).not.toContain(secret);
    // Positive pair: the rows are still correlatable by the independent sha256 prefix.
    expect(everything).toContain(sha12('secret_legacy_name'));
    expect(everything).toContain(sha12('secret_l2_name'));
    expect(everything).toContain('it-1');
  });

  it('an error path redacts every GUID, not just the configured subscription', async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { errs.push(a.join(' ')); };
    try {
      const code = await legacy.main(
        { LOOM_SUBSCRIPTIONS: SUB, LOOM_COSMOS_ACCOUNT: 'cosmos-loom-x', OUT_DIR: 'temp/legacy-kql-test-unused' } as Record<string, string>,
        { az: () => { throw new Error('az cosmosdb list failed: tenant 99999999-aaaa-4bbb-8ccc-000000000000'); } },
      );
      expect(code).toBe(1);
    } finally { console.error = orig; }
    const text = errs.join('\n');
    // Breaks if the subscription (embedded in "@ <sub>") or an unrelated tenant GUID survives in the error output.
    expect(text).not.toContain(SUB);
    expect(text).not.toContain('99999999-aaaa-4bbb-8ccc-000000000000');
    expect(text).toContain('<guid>');
    expect(text).toContain('ABORTED');
  });

  it('a 403 names the role and omits the account resource id', async () => {
    const fetchImpl = async () => ({ status: 403, text: async () => 'forbidden', headers: { get: () => null } });
    const fakeAz = (args: string[]) => (args[0] === 'cosmosdb'
      ? JSON.stringify([{ name: 'cosmos-loom-x', id: `/subscriptions/${SUB}/resourceGroups/rg/providers/x/acct`, endpoint: 'https://cosmos-loom-x.documents.azure.com:443/' }])
      : 'token');
    let msg = '';
    try { await legacy.readItems({ az: fakeAz, subs: [SUB], pick: 'cosmos-loom-x', db: 'loom', fetchImpl }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/Built-in Data Reader/); // positive: still actionable
    expect(msg).not.toContain(SUB); // breaks if acct.id is interpolated back into the message
  });
});

describe('read failures abort, never a partial count (#5614)', () => {
  const baseEnv = { LOOM_SUBSCRIPTIONS: 'sub-1', OUT_DIR: 'temp/legacy-kql-test-unused' } as Record<string, string>;
  const az = () => '';
  const acct = JSON.stringify([{ name: 'cosmos-loom-x', id: '/subs/s/acct', endpoint: 'https://cosmos-loom-x.documents.azure.com:443/' }]);
  const fakeAz = (args: string[]) => (args[0] === 'cosmosdb' ? acct : 'token');

  it('a read that throws Abort makes main() return 1 and print no counts', async () => {
    const logs: string[] = [];
    const orig = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
    console.error = () => undefined;
    try {
      const code = await legacy.main(baseEnv, {
        az,
        readImpl: async () => { throw new legacy.Abort('Cosmos read FAILED on page 2: HTTP 429'); },
      });
      // Breaks if main() swallows the Abort (code 0) or prints a table anyway.
      expect(code).toBe(1);
      expect(logs.join('\n')).not.toContain('| primary class |');
    } finally {
      console.log = orig;
      console.error = origErr;
    }
  });

  it('a page that fails mid-stream aborts with the page number', async () => {
    let call = 0;
    const fetchImpl = async () => {
      call += 1;
      if (call === 1) return { status: 200, text: async () => JSON.stringify({ Documents: [{ id: 'x', itemType: 'eventhouse' }] }), headers: { get: () => 'tok' } };
      return { status: 503, text: async () => 'unavailable', headers: { get: () => null } };
    };
    await expect(legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl }))
      // Breaks if a failed second page is ignored (the first page alone would be counted).
      .rejects.toThrow(/page 2.*HTTP 503/);
  });

  it('an empty items container aborts instead of reporting a clean estate', async () => {
    const fetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ Documents: [] }), headers: { get: () => null } });
    await expect(legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl }))
      .rejects.toThrow(/0 items/);
  });

  it('the SQL sent to Cosmos projects databaseName and _recycled', async () => {
    let sent = '';
    const fetchImpl = async (_url: string, init: { body: string }) => {
      sent = JSON.parse(init.body).query;
      return { status: 200, text: async () => JSON.stringify({ Documents: [{ id: 'x', itemType: 'eventhouse' }] }), headers: { get: () => null } };
    };
    await legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl });
    // Breaks if either projection is removed from ITEMS_SQL: the classifier would never see databaseName or the recycle marker.
    expect(sent).toContain('c.state.databaseName AS databaseName');
    expect(sent).toContain('c.state._recycled AS recycled');
  });

  it('error bodies carry neither the account name nor a GUID, but keep status and class', async () => {
    const body = 'RequestRejected on cosmos-loom-x by 12345678-1234-4234-8234-1234567890ab ' + 'x'.repeat(400);
    for (const status of [403, 503]) {
      const fetchImpl = async () => ({ status, text: async () => body, headers: { get: () => null } });
      let msg = '';
      try { await legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl }); } catch (e) { msg = (e as Error).message; }
      // Breaks if the account name or GUID from the body survives, or the body is not capped.
      expect(msg, `status ${status}`).not.toContain('cosmos-loom-x');
      expect(msg).not.toContain('12345678-1234-4234-8234-1234567890ab');
      expect(msg.length).toBeLessThan(700);
      // Positive pair: the class/status and the redaction marker are still shown.
      expect(msg).toContain(String(status));
      expect(msg).toContain('<account>');
    }
    // The 0-items abort names no account either.
    const empty = async () => ({ status: 200, text: async () => JSON.stringify({ Documents: [] }), headers: { get: () => null } });
    let emptyMsg = '';
    try { await legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl: empty }); } catch (e) { emptyMsg = (e as Error).message; }
    expect(emptyMsg).toMatch(/0 items/); // positive: it still aborts
    expect(emptyMsg).not.toContain('cosmos-loom-x');
  });

  it('the projection carries databaseName and the recycle marker into the classifier input', () => {
    // Breaks if toItem drops databaseName (B2) or _recycled (P3).
    const it = legacy.toItem({ id: 'i', workspaceId: WS, itemType: 'eventhouse', databaseName: 'legacy_x', recycled: { deletedAt: 'x' } });
    expect(it.state).toEqual({ databaseName: 'legacy_x', _recycled: { deletedAt: 'x' } });
  });
});
