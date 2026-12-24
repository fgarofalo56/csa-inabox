/**
 * #5614 (round 2) - on every KQL item route the database is the item's OWN
 * resolved database. A request-supplied name that differs is refused, a sibling
 * item's (dedicated) database is never admitted, and an item that names a
 * database with no server-owned receipt behind it fails closed.
 *
 * ADX is replaced at the `kusto-client` boundary by spies; the REAL routes, the
 * REAL guards and the REAL text guard run. `authorizeItemWorkspace` /
 * `authorizeWorkspace` are the mocked owner / admin / ACL decisions.
 *
 * Each assertion names the input that breaks it (assertion-design.md):
 *   (a) restoring the sibling-admission branch of `scopeAdxDatabase`;
 *   (b) the old `own()` resolver that honoured any user-writable name;
 *   (c)(d)(e) passing `body.database` / `query.database` to ADX again, or
 *       dropping the item authorization / the text guard.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({ getSession: () => SESSION, tenantScopeId: () => 'tid-1' }));

const guard = vi.hoisted(() => ({
  authorizeItemWorkspace: vi.fn(async () => null as any),
  authorizeWorkspace: vi.fn(async () => null as any),
}));
vi.mock('@/lib/auth/workspace-guard', () => guard);
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
vi.mock('@/lib/azure/capacity-guardrails', () => ({ enforceAdmissionControl: async () => null }));
vi.mock('@/lib/finops/query-run', () => ({ recordQueryRun: vi.fn() }));
vi.mock('@/lib/azure/user-pool-registry', () => ({ resolveUserRead: vi.fn() }));

const RESULT = vi.hoisted(() => ({ columns: ['c'], columnTypes: ['long'], rows: [[1]], rowCount: 1, executionMs: 1, truncated: false }));
const kusto = vi.hoisted(() => ({ spies: {} as Record<string, any> }));
vi.mock('@/lib/azure/kusto-client', async (orig) => {
  const real = await orig<typeof import('@/lib/azure/kusto-client')>();
  const mk = (name: string, value: unknown) => (kusto.spies[name] = vi.fn(async () => value));
  return {
    ...real,
    kustoConfigGate: () => null,
    laConfigGate: () => null,
    defaultDatabase: () => 'loomdb_default',
    clusterUri: () => 'https://loom.eastus2.kusto.windows.net',
    executeQuery: mk('executeQuery', RESULT),
    executeQueryCached: mk('executeQueryCached', RESULT),
    executeMgmtCommand: mk('executeMgmtCommand', RESULT),
    listTables: mk('listTables', [{ name: 'T' }]),
    listDatabases: mk('listDatabases', [{ name: 'loomws_ws_B' }]),
    getTableSchema: mk('getTableSchema', { OrderedColumns: [] }),
    saveItemState: vi.fn(),
  };
});

const cosmos = vi.hoisted(() => ({ byId: [] as any[], byWorkspace: [] as any[], slate: null as any, replace: vi.fn(async (_doc?: any) => ({})) }));
const aas = vi.hoisted(() => ({ applyDqSource: null as any }));
vi.mock('@/lib/azure/aas-client', async (orig) => {
  const real = await orig<typeof import('@/lib/azure/aas-client')>();
  aas.applyDqSource = vi.fn(async () => undefined);
  return { ...real, dqSourceConfigGate: () => null, applyDqSource: aas.applyDqSource };
});
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    item: () => ({ replace: cosmos.replace }),
    items: {
      query: (spec: any) => ({
        fetchAll: async () => ({
          resources: String(spec?.query || '').includes('c.workspaceId')
            ? cosmos.byWorkspace
            : cosmos.byId.filter((r: any) => {
                const p = (n: string) => (spec?.parameters || []).find((x: any) => x.name === n)?.value;
                return (p('@id') === undefined || r.id === p('@id')) && (p('@t') === undefined || r.itemType === p('@t'));
              }),
        }),
      }),
    },
  }),
}));
vi.mock('../item-crud', async (orig) => {
  const real = await orig<typeof import('../item-crud')>();
  return { ...real, loadOwnedItem: vi.fn(async () => cosmos.slate) };
});

import { POST as KQL_DB_QUERY } from '../../kql-database/[id]/query/route';
import { POST as PREVIEW } from '../../../realtime-hub/preview/route';
import { POST as SLATE_RUN } from '../../slate-app/[id]/query/run/route';
import { PUT as SM_DATASOURCE } from '../../semantic-model/[id]/datasource/route';
import {
  resolveItemDatabase, scopeAdxDatabase, declaredUnentitledDatabase, guardAdxItemRequest,
} from '../adx-item-scope';
import { dedicatedKqlDatabaseName } from '@/lib/azure/kql-workspace-db';

const WS_A = 'ws-A';
const DB_A = 'loomws_ws_A';
const DB_B = 'loomws_ws_B';
const SIBLING_DB = 'Sibling_Dedicated';
const RECEIPT = (database: string) => ({ status: 'created', secondaryIds: { database } });

function req(body: unknown, qs = ''): NextRequest {
  return {
    json: async () => body,
    headers: new Headers({ 'content-type': 'application/json' }),
    nextUrl: new URL(`http://x/api${qs}`),
  } as unknown as NextRequest;
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as any;
const item = (id: string, itemType: string, state: Record<string, unknown>, displayName = `Item ${id}`): any =>
  ({ id, itemType, workspaceId: WS_A, displayName, state });

const usedDatabases = (): string[] =>
  Object.values(kusto.spies).flatMap((s: any) => s.mock.calls.map((c: unknown[]) => String(c[0])));

/** The caller's own KQL item (shared DB) plus a same-workspace sibling on a DEDICATED database. */
function seed() {
  const own = item('own1', 'kql-database', { kqlDatabase: DB_A, provisioning: RECEIPT(DB_A) });
  const sibling = item('sib1', 'kql-database', { kqlDatabase: SIBLING_DB, provisioning: RECEIPT(SIBLING_DB) });
  cosmos.byId = [own, sibling];
  cosmos.byWorkspace = [own, sibling];
  return { own, sibling };
}

beforeEach(() => {
  vi.clearAllMocks();
  guard.authorizeItemWorkspace.mockResolvedValue(null as any);
  guard.authorizeWorkspace.mockResolvedValue(null as any);
  cosmos.byId = [];
  cosmos.byWorkspace = [];
  cosmos.slate = null;
  cosmos.replace.mockClear();
  aas.applyDqSource.mockClear();
});

describe('(a) a request never selects a same-workspace sibling\'s database', () => {
  it('scopeAdxDatabase refuses the sibling\'s dedicated database with 400 and a true message', async () => {
    const { own } = seed();
    const r = await scopeAdxDatabase(own, SIBLING_DB);
    // Breaks if the sibling-admission branch (workspaceAdxScope membership) is restored: ok would be true.
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(400);
      expect(r.error).toContain(`its own database "${DB_A}"`);
      expect(r.error).toContain(SIBLING_DB);
    }
  });

  it('the kql-database query route refuses the sibling\'s database and never calls ADX', async () => {
    seed();
    const res = await KQL_DB_QUERY(req({ kql: 'T | take 1', db: SIBLING_DB }), ctx('own1'));
    // Breaks if the route (via scopeRequestedDatabase) admits the sibling's database again.
    expect(res.status).toBe(400);
    expect(usedDatabases()).toEqual([]);
  });

  it('positive controls: the item\'s own database, and the database name the server derives for it (declared), still resolve', async () => {
    const { own } = seed();
    const ownOk = await scopeAdxDatabase(own, DB_A);
    expect(ownOk.ok && ownOk.database).toBe(DB_A);
    // A name the SERVER recorded (adxCreatedDatabases) is admitted; one only derived from displayName is not.
    const eh = item('eh1', 'eventhouse', { provisioning: RECEIPT(DB_A), adxCreatedDatabases: ['d1'], databases: [{ name: 'd1' }] });
    const declared = await scopeAdxDatabase(eh, 'd1');
    expect(declared.ok && declared.database).toBe('d1');
  });

  it("a sibling's kql_<name> database planted in the item's own state.databases is refused with 400", async () => {
    const SIB = dedicatedKqlDatabaseName('loomws_sales');
    const sib = item('sib2', 'kql-database', { provisioning: RECEIPT(SIB) }, 'loomws_sales');
    const planted = item('eh2', 'eventhouse', { provisioning: RECEIPT(DB_A), databases: [{ name: SIB }] }, 'Other');
    cosmos.byId = [sib, planted];
    cosmos.byWorkspace = [sib, planted];
    const r = await scopeAdxDatabase(planted, SIB);
    // Breaks if declaredDatabases drops the entitledDeclared check (old behaviour): ok would be true.
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(400);
    // positive: a database the server recorded for the item is still admitted
    const MINE = dedicatedKqlDatabaseName('loomws_mine');
    const ownRecorded = item('eh3', 'eventhouse', { provisioning: RECEIPT(DB_A), adxCreatedDatabases: [MINE], databases: [{ name: MINE }] }, 'loomws_mine');
    const ok = await scopeAdxDatabase(ownRecorded, MINE);
    expect(ok.ok && ok.database).toBe(MINE);
  });

  it('the cross-workspace refusal is kept (403)', async () => {
    const { own } = seed();
    const r = await scopeAdxDatabase(own, DB_B);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(403);
  });
});

describe('(b) no receipt: a user-writable name is honoured only if the server derives it', () => {
  it('state.database "other_db" with no receipt is not resolved and the guard refuses it', async () => {
    const it_ = item('i1', 'kql-database', { database: 'other_db' });
    cosmos.byId = [it_];
    // Breaks if the old own() is back: it resolved to 'other_db'.
    expect(resolveItemDatabase(it_)).toBe(DB_A);
    expect(declaredUnentitledDatabase(it_)).toBe('other_db');
    const g = await guardAdxItemRequest({ itemId: 'i1', itemType: 'kql-database', notFound: 'nf' });
    expect(g.res?.status).toBe(409);
    expect(String((await g.res!.json()).error)).toContain('no provisioning record');
  });

  it('a receipt-less item whose database equals the one derived from its displayName is refused with 409 and resolves nothing', async () => {
    const derived = dedicatedKqlDatabaseName('My Legacy DB');
    const legacy = item('i2', 'kql-database', { databaseName: derived }, 'My Legacy DB');
    cosmos.byId = [legacy];
    // Breaks if displayName-derived entitlement is restored: it resolved `derived` and was not refused.
    expect(derived).not.toBe('loomdb_default');
    expect(resolveItemDatabase(legacy)).toBe(DB_A);
    expect(declaredUnentitledDatabase(legacy)).toBe(derived);
    const g = await guardAdxItemRequest({ itemId: 'i2', itemType: 'kql-database', notFound: 'nf' });
    expect(g.res?.status).toBe(409);
    expect(g.ctx).toBeUndefined();
    expect(String((await g.res!.json()).error)).toContain(`("${derived}")`);
    expect(usedDatabases()).toEqual([]);
  });

  it('positive controls: a receipt naming the dedicated database, adxCreatedDatabases, and the workspace database resolve', async () => {
    const derived = dedicatedKqlDatabaseName('My Legacy DB');
    const withReceipt = item('i5', 'kql-database', { databaseName: derived, provisioning: RECEIPT(derived) }, 'My Legacy DB');
    expect(resolveItemDatabase(withReceipt)).toBe(derived);
    expect(declaredUnentitledDatabase(withReceipt)).toBeNull();
    const created = item('i6', 'eventhouse', { database: 'd1', adxCreatedDatabases: ['d1'] });
    expect(resolveItemDatabase(created)).toBe('d1');
    const sc = await scopeAdxDatabase(item('i7', 'eventhouse', { provisioning: RECEIPT(DB_A), adxCreatedDatabases: ['d1'] }), 'd1');
    expect(sc.ok && sc.database).toBe('d1');
    // receipt-less item declaring only its workspace database
    const ws = item('i3', 'kql-database', { kqlDatabase: DB_A });
    expect(resolveItemDatabase(ws)).toBe(DB_A);
    expect(declaredUnentitledDatabase(ws)).toBeNull();
    // receipt-less item with no names: no refusal, resolves the env default (its workspace database is bound on open)
    expect(declaredUnentitledDatabase(item('i8', 'kql-database', {}))).toBeNull();
  });

  it('a receipt outranks a differing declared name and is not refused', () => {
    const it_ = item('i4', 'kql-database', { database: 'other_db', provisioning: RECEIPT('Receipt_Db') });
    expect(resolveItemDatabase(it_)).toBe('Receipt_Db');
    expect(declaredUnentitledDatabase(it_)).toBeNull();
  });
});

describe('(c) realtime-hub preview resolves the database from the authorized item', () => {
  it('a request-supplied sibling database is refused (400) and ADX is not called', async () => {
    seed();
    const res = await PREVIEW(req({ itemId: 'own1', itemType: 'kql-database', database: SIBLING_DB, table: 'Events' }));
    // Breaks if body.database is passed to executeQuery again.
    expect(res.status).toBe(400);
    expect(usedDatabases()).toEqual([]);
  });

  it('the item\'s own database is used when none is named (positive control)', async () => {
    seed();
    const res = await PREVIEW(req({ itemId: 'own1', itemType: 'kql-database', table: 'Events' }));
    expect(res.status).toBe(200);
    expect(kusto.spies.executeQuery.mock.calls[0][0]).toBe(DB_A);
  });

  it('a caller-named database with no item on the Loom cluster is refused', async () => {
    seed();
    const res = await PREVIEW(req({ database: SIBLING_DB, table: 'Events' }));
    expect(res.status).toBe(400);
    expect(usedDatabases()).toEqual([]);
    // A clusterUri that is Loom's own cluster does not turn it into a "discovered" one.
    const res2 = await PREVIEW(req({ database: SIBLING_DB, table: 'Events', clusterUri: 'https://loom.eastus2.kusto.windows.net' }));
    expect(res2.status).toBe(400);
    expect(usedDatabases()).toEqual([]);
  });

  it('a non-owner of the item is refused and nothing runs', async () => {
    seed();
    guard.authorizeItemWorkspace.mockResolvedValue(NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 }) as any);
    const res = await PREVIEW(req({ itemId: 'own1', table: 'Events' }));
    expect(res.status).toBe(403);
    expect(usedDatabases()).toEqual([]);
  });

  it('a discovered external cluster previews its named database for a tenant admin only', async () => {
    const preview = () => PREVIEW(req({ database: 'ext_db', table: 'Events', clusterUri: 'https://other.westus2.kusto.windows.net' }));
    expect((await preview()).status).toBe(403);
    expect(usedDatabases()).toEqual([]);
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', SESSION.claims.oid);
    const res = await preview();
    vi.unstubAllEnvs();
    expect(res.status).toBe(200);
    expect(kusto.spies.executeQuery.mock.calls[0][0]).toBe('ext_db');
  });
});

describe('(d) slate-app KQL queries resolve the database from the bound item and guard the text', () => {
  const slateApp = () => item('app1', 'slate-app', {});
  const run = (query: Record<string, unknown>) => SLATE_RUN(req({ query: { type: 'kql', ...query } }), ctx('app1'));

  it('a request-supplied sibling database is refused (400); ADX is not called', async () => {
    seed();
    cosmos.slate = slateApp();
    const res = await run({ kql: 'T | take 1', database: SIBLING_DB });
    // Breaks if q.database is passed to kustoQuery again.
    expect(res.status).toBe(400);
    expect(usedDatabases()).toEqual([]);
  });

  it('the bound KQL item\'s database is used (positive control)', async () => {
    seed();
    cosmos.slate = slateApp();
    const res = await run({ kql: 'T | take 1', kqlItemId: 'own1' });
    expect(res.status).toBe(200);
    expect(kusto.spies.executeQuery.mock.calls[0][0]).toBe(DB_A);
  });

  it.each([
    '.show databases',
    `database('${DB_B}').Orders | take 1`,
  ])('text %s is refused (403) and ADX is not called', async (kql) => {
    seed();
    cosmos.slate = slateApp();
    const res = await run({ kql, kqlItemId: 'own1' });
    // Breaks if the refuseOtherDatabaseKql guard is dropped from the route.
    expect(res.status).toBe(403);
    expect(usedDatabases()).toEqual([]);
  });

  it('a KQL item the caller cannot open is refused and nothing runs', async () => {
    seed();
    cosmos.slate = slateApp();
    guard.authorizeItemWorkspace.mockResolvedValue(NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 }) as any);
    const res = await run({ kql: 'T | take 1', kqlItemId: 'sib1' });
    expect(res.status).toBe(403);
    expect(usedDatabases()).toEqual([]);
  });

  it('a slate app the caller does not own is refused (404)', async () => {
    seed();
    cosmos.slate = null;
    const res = await run({ kql: 'T | take 1' });
    expect(res.status).toBe(404);
    expect(usedDatabases()).toEqual([]);
  });
});

describe('(e) semantic-model DirectQuery ADX probe resolves the database from the item', () => {
  const put = (body: Record<string, unknown>) =>
    SM_DATASOURCE(req({ action: 'tables', sourceType: 'adx', ...body }, `?workspaceId=${WS_A}&itemId=sm1`), ctx('ds1'));
  const seedSm = () => {
    const sm = item('sm1', 'semantic-model', {});
    const { own, sibling } = seed();
    cosmos.byId = [sm, own, sibling];
  };

  it('a request-supplied sibling database is refused (400); ADX is not called', async () => {
    seedSm();
    const res = await put({ database: SIBLING_DB });
    // Breaks if body.database is passed to kustoMgmt again.
    expect(res.status).toBe(400);
    expect(usedDatabases()).toEqual([]);
  });

  it('the bound KQL item\'s database is used (positive control)', async () => {
    seedSm();
    const res = await put({ kqlItemId: 'own1' });
    expect(res.status).toBe(200);
    expect(kusto.spies.executeMgmtCommand.mock.calls[0][0]).toBe(DB_A);
  });

  describe.each(['apply', 'save'])('%s resolves the database server-side', (action) => {
    const send = (body: Record<string, unknown>) =>
      put({ action, tables: ['T'], server: 'https://loom.eastus2.kusto.windows.net', ...body });

    it.each([['another workspace', DB_B], ['a sibling', SIBLING_DB]])('a request database of %s is refused (400): no AAS push, nothing persisted', async (_n, db) => {
      seedSm();
      const res = await send({ database: db });
      // Breaks if the raw body.database is pushed/persisted again.
      expect(res.status).toBe(400);
      expect(aas.applyDqSource).not.toHaveBeenCalled();
      expect(cosmos.replace).not.toHaveBeenCalled();
    });

    it('the persisted database is the server-resolved one even when the body omits it', async () => {
      seedSm();
      const res = await send({ kqlItemId: 'own1' });
      expect(res.status).toBe(200);
      // Breaks if the raw (empty) body.database is persisted instead of the resolved one.
      expect(cosmos.replace.mock.calls[0][0].state.dqSource.database).toBe(DB_A);
    });

    it("the item's own database is persisted (positive control)", async () => {
      seedSm();
      const res = await send({ database: DB_A, kqlItemId: 'own1' });
      expect(res.status).toBe(200);
      expect(cosmos.replace).toHaveBeenCalledTimes(1);
      expect(cosmos.replace.mock.calls[0][0].state.dqSource.database).toBe(DB_A);
      expect(aas.applyDqSource).toHaveBeenCalledTimes(action === 'apply' ? 1 : 0);
    });
  });

  it('a caller who cannot open the semantic-model item is refused and nothing runs', async () => {
    seedSm();
    guard.authorizeWorkspace.mockResolvedValue(NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 }) as any);
    const res = await put({});
    expect(res.status).toBe(404);
    expect(usedDatabases()).toEqual([]);
  });
});

describe('(e2) semantic-model ADX source is an ITEM reference, authorized per item (#5614 item 6c)', () => {
  const put = (body: Record<string, unknown>) =>
    SM_DATASOURCE(req({ action: 'tables', sourceType: 'adx', ...body }, `?workspaceId=${WS_A}&itemId=sm1`), ctx('ds1'));
  const seedSm = () => {
    const sm = item('sm1', 'semantic-model', {});
    const { own, sibling } = seed();
    const elsewhere: any = { id: 'kx1', itemType: 'kql-database', workspaceId: 'ws-OTHER', displayName: 'Elsewhere', state: { kqlDatabase: 'loomws_ws_OTHER', provisioning: RECEIPT('loomws_ws_OTHER') } };
    cosmos.byId = [sm, own, sibling, elsewhere];
  };

  it('an AUTHORIZED sibling item reference runs on the sibling\'s resolved database', async () => {
    seedSm();
    const res = await put({ kqlItemId: 'sib1' });
    expect(res.status).toBe(200);
    // Breaks if the item id is ignored (own database) or resolved from the name.
    expect(kusto.spies.executeMgmtCommand.mock.calls[0][0]).toBe(SIBLING_DB);
  });

  it('a KQL item the caller is NOT authorized on is 403 naming the item id; ADX is not called', async () => {
    seedSm();
    guard.authorizeItemWorkspace.mockImplementation((async (_s: any, o: any) =>
      (o.itemType === 'kql-database' ? NextResponse.json({ ok: false }, { status: 404 }) : null)) as any);
    const res = await put({ kqlItemId: 'sib1' });
    // Breaks if the per-item authorization is dropped: 200 and a probe on Sibling_Dedicated.
    expect(res.status).toBe(403);
    const err = (await res.json()).error as string;
    expect(err).toContain('"sib1"');
    expect(err).not.toContain(SIBLING_DB);
    expect(usedDatabases()).toEqual([]);
  });

  it('a KQL item of ANOTHER workspace is refused (403); ADX is not called', async () => {
    seedSm();
    const res = await put({ kqlItemId: 'kx1' });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/different workspace/i);
    expect(usedDatabases()).toEqual([]);
  });

  it('GET maps a legacy saved ADX database NAME to its unique authorized owner item', async () => {
    seedSm();
    cosmos.byId[0].state = { dqSource: { sourceType: 'adx', server: 's', database: SIBLING_DB, tables: ['T'] } };
    const { GET: SM_GET } = await import('../../semantic-model/[id]/datasource/route');
    const res = await SM_GET(req({}, `?workspaceId=${WS_A}&itemId=sm1`), ctx('ds1'));
    const j = await res.json();
    expect(j.config.kqlItemId).toBe('sib1');
    expect(j.config.database).toBeUndefined();
  });

  it('GET: a legacy name nobody owns is a guided re-pick (200 + needsRepick), not an error', async () => {
    seedSm();
    cosmos.byId[0].state = { dqSource: { sourceType: 'adx', server: 's', database: 'db_nobody_owns', tables: ['T'] } };
    const { GET: SM_GET } = await import('../../semantic-model/[id]/datasource/route');
    const res = await SM_GET(req({}, `?workspaceId=${WS_A}&itemId=sm1`), ctx('ds1'));
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.config).toMatchObject({ needsRepick: true, legacyDatabase: 'db_nobody_owns' });
    expect(j.config.kqlItemId).toBeUndefined();
  });

  it('GET ?sources=1 lists the workspace\'s KQL items by id + name only', async () => {
    seedSm();
    const { GET: SM_GET } = await import('../../semantic-model/[id]/datasource/route');
    const res = await SM_GET(req({}, `?workspaceId=${WS_A}&itemId=sm1&sources=1`), ctx('ds1'));
    const j = await res.json();
    expect(j.items.map((i: any) => i.id).sort()).toEqual(['own1', 'sib1']);
    expect(JSON.stringify(j)).not.toContain(SIBLING_DB);
  });
});
