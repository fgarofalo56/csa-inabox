/**
 * #5614 item 8 step 1 - the read-only legacy-KQL count script
 * (scripts/csa-loom/shared-by-default-legacy-kql.mjs) mirrors the TS that decides
 * what auto-bind does with a KQL item. A mirror is a transcription, so this test
 * LIFTS the answer from the real TS functions (kqlReceiptDatabase,
 * kqlOwnedDatabases, kqlServerState, workspaceDatabaseName) and runs the same
 * fixtures through the .mjs; any drift between the two turns it red.
 *
 * What would break each assertion is named at its site (assertion-design.md).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { kqlOwnedDatabases, kqlServerState } from '../auto-bind-providers';
import { kqlReceiptDatabase, workspaceDatabaseName } from '../kql-workspace-db';
// @ts-expect-error - plain .mjs script, no type declarations
import * as legacy from '../../../../../scripts/csa-loom/shared-by-default-legacy-kql.mjs';

const WS = '11111111-2222-3333-4444-555555555555';
const OTHER_WS = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const WS_DB = workspaceDatabaseName(WS);

interface Fixture {
  name: string;
  workspaceId: string;
  state: Record<string, unknown>;
  /** The class the .mjs must return - a literal, so a mirror drifting AND the TS drifting together still fails. */
  expected: 'shared' | 'dedicated' | 'legacy-L1' | 'legacy-L2' | 'unbound';
}

const rec = (status: string, sids: Record<string, string>, resourceId?: string) => ({
  provisioning: { status, secondaryIds: sids, ...(resourceId ? { resourceId } : {}) },
});

const FIXTURES: Fixture[] = [
  { name: 'shared receipt', workspaceId: WS, expected: 'shared', state: rec('created', { shared: 'true', database: WS_DB }) },
  { name: 'receipt = workspace db without the flag', workspaceId: WS, expected: 'shared', state: rec('exists', { database: WS_DB }) },
  { name: 'dedicated receipt', workspaceId: WS, expected: 'dedicated', state: rec('created', { database: 'my_own_db', shared: 'false' }) },
  { name: 'receipt via resourceId only', workspaceId: WS, expected: 'dedicated', state: rec('created', {}, 'rid_db') },
  { name: 'non-created receipt is no receipt; state.kqlDatabase is legacy', workspaceId: WS, expected: 'legacy-L1', state: { ...rec('failed', { database: 'receipt_db' }), kqlDatabase: 'legacy_a' } },
  { name: 'foreign workspace db in the receipt is ignored; state.database legacy', workspaceId: WS, expected: 'legacy-L1', state: { ...rec('created', { database: workspaceDatabaseName(OTHER_WS) }), database: 'legacy_b' } },
  { name: 'platform db in the receipt is ignored; unbound', workspaceId: WS, expected: 'unbound', state: rec('created', { database: 'loomdb_default' }) },
  { name: 'env default db in the receipt is ignored', workspaceId: WS, expected: 'unbound', state: rec('created', { database: 'custom_default_db' }) },
  { name: 'L1 via kqlDatabase', workspaceId: WS, expected: 'legacy-L1', state: { kqlDatabase: 'legacy_c' } },
  { name: 'L1 via database, padded with spaces', workspaceId: WS, expected: 'legacy-L1', state: { database: '  legacy_d  ' } },
  { name: 'kqlDatabase owned by adxCreatedDatabases is NOT legacy', workspaceId: WS, expected: 'dedicated', state: { kqlDatabase: 'owned_e', adxCreatedDatabases: ['owned_e'] } },
  { name: 'kqlDatabase = own workspace db is not legacy', workspaceId: WS, expected: 'unbound', state: { kqlDatabase: WS_DB } },
  { name: 'kqlDatabase = foreign workspace db is dropped by TS but not "legacy" (loomws_)', workspaceId: WS, expected: 'unbound', state: { kqlDatabase: workspaceDatabaseName(OTHER_WS) } },
  { name: 'L2: state.databases only', workspaceId: WS, expected: 'legacy-L2', state: { databases: ['eh_one', 'eh_two'] } },
  { name: 'databases fully recorded in adxCreatedDatabases is not L2', workspaceId: WS, expected: 'dedicated', state: { databases: ['eh_one'], adxCreatedDatabases: ['eh_one'] } },
  { name: 'L2 partial: one of two recorded', workspaceId: WS, expected: 'legacy-L2', state: { databases: ['eh_one', 'eh_two'], adxCreatedDatabases: ['eh_one'] } },
  { name: 'L1 wins over L2 when both present', workspaceId: WS, expected: 'legacy-L1', state: { kqlDatabase: 'legacy_f', databases: ['eh_x'] } },
  { name: 'nothing recorded', workspaceId: WS, expected: 'unbound', state: {} },
  { name: 'non-string kqlDatabase is not a name', workspaceId: WS, expected: 'unbound', state: { kqlDatabase: 42, database: null } },
  { name: 'no workspace id: any loomws_ receipt is foreign', workspaceId: '', expected: 'unbound', state: rec('created', { database: WS_DB }) },
];

const ENV_KEY = 'LOOM_KUSTO_DEFAULT_DB';
let savedEnv: string | undefined;
beforeAll(() => { savedEnv = process.env[ENV_KEY]; process.env[ENV_KEY] = 'custom_default_db'; });
afterAll(() => { if (savedEnv === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = savedEnv; });

const ctxOf = (f: Fixture) => ({ itemId: 'item-1', itemType: 'kql-database', displayName: 'N', workspaceId: f.workspaceId, state: f.state });

/** Names kqlServerState DROPPED from the two user-writable keys, non-loomws_ only (TS-lifted). */
function tsDropped(f: Fixture): string[] {
  const kept = kqlServerState(ctxOf(f));
  const out: string[] = [];
  for (const k of ['kqlDatabase', 'database']) {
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
        expect(legacy.droppedNonWorkspace(item, ['kqlDatabase', 'database'])).toEqual(tsDropped(f));
      });

      it(`classifies as ${f.expected}`, () => {
        // Breaks when classifyItem returns any other class for this fixture.
        expect(legacy.classifyItem(item).class).toBe(f.expected);
      });
    });
  }

  it('workspaceDatabaseName agrees on plain, upper-case, punctuated, long and unicode ids', () => {
    // Each id forces a different branch: plain GUID (no hash), >50 chars (truncate+hash), non-hyphen punctuation (hash), unicode (hash).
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

describe('classifyAll: counts and claimed-elsewhere (#5614)', () => {
  const mk = (id: string, itemType: string, state: Record<string, unknown>, ws = WS) => ({ id, workspaceId: ws, itemType, state });

  it('counts sum to the KQL population and claimed-elsewhere names the OTHER items', () => {
    const items = [
      mk('a', 'kql-database', { kqlDatabase: 'shared_legacy' }),
      mk('b', 'kql-database', { database: 'shared_legacy' }, OTHER_WS),
      mk('c', 'eventhouse', { databases: ['only_c'] }),
      mk('d', 'kql-queryset', { database: 'only_c' }), // a NON-kql item claiming only_c
      mk('e', 'kql-database', rec('created', { shared: 'true', database: WS_DB })),
      mk('f', 'kql-database', {}),
      mk('z', 'lakehouse', { database: 'ignored_not_kql' }),
    ];
    const r = legacy.classifyAll(items);
    // Breaks if the lakehouse is counted (total would be 6) or a class is miscounted.
    expect(r.total).toBe(5);
    expect(r.counts).toEqual({ shared: 1, dedicated: 0, 'legacy-L1': 2, 'legacy-L2': 1, unbound: 1 });
    const byId = Object.fromEntries(r.rows.map((x: any) => [x.itemId, x]));
    // Breaks if an item lists itself, or the other holder of the name is missed.
    expect(byId.a.databases).toEqual([{ name: 'shared_legacy', claimedElsewhere: ['b'] }]);
    expect(byId.b.databases).toEqual([{ name: 'shared_legacy', claimedElsewhere: ['a'] }]);
    // Breaks if claims are limited to KQL item types: d (a queryset) claims only_c.
    expect(byId.c.databases).toEqual([{ name: 'only_c', claimedElsewhere: ['d'] }]);
  });
});

describe('read failures abort, never a partial count (#5614)', () => {
  const baseEnv = { LOOM_SUBSCRIPTIONS: 'sub-1', OUT_DIR: 'temp/legacy-kql-test-unused' } as Record<string, string>;
  const az = () => '';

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
      expect(logs.join('\n')).not.toContain('| class |');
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
    const fakeAz = (args: string[]) => {
      if (args[0] === 'cosmosdb') return JSON.stringify([{ name: 'cosmos-loom-x', id: '/subs/s/acct', endpoint: 'https://cosmos-loom-x.documents.azure.com:443/' }]);
      return 'token';
    };
    await expect(legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl }))
      // Breaks if a failed second page is ignored (the first page alone would be counted).
      .rejects.toThrow(/page 2.*HTTP 503/);
  });

  it('HTTP 403 names the missing role', async () => {
    const fetchImpl = async () => ({ status: 403, text: async () => 'forbidden', headers: { get: () => null } });
    const fakeAz = (args: string[]) => (args[0] === 'cosmosdb'
      ? JSON.stringify([{ name: 'cosmos-loom-x', id: '/subs/s/acct', endpoint: 'https://cosmos-loom-x.documents.azure.com:443/' }])
      : 'token');
    await expect(legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl }))
      .rejects.toThrow(/Built-in Data Reader/);
  });

  it('an empty items container aborts instead of reporting a clean estate', async () => {
    const fetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ Documents: [] }), headers: { get: () => null } });
    const fakeAz = (args: string[]) => (args[0] === 'cosmosdb'
      ? JSON.stringify([{ name: 'cosmos-loom-x', id: '/subs/s/acct', endpoint: 'https://cosmos-loom-x.documents.azure.com:443/' }])
      : 'token');
    await expect(legacy.readItems({ az: fakeAz, subs: ['s'], pick: 'cosmos-loom-x', db: 'loom', fetchImpl }))
      .rejects.toThrow(/0 items/);
  });
});
