/**
 * Who may have an activation sync read its source, on save and at each run.
 *
 * The real routes, storage check and run service run over an in-memory store.
 * Replaced: the session, item access, ARM, the sync engine and DuckDB.
 *
 * What breaks these: a run that skips the check, a scheduled run that trusts the
 * item without a record, a record that survives a change of source, a record
 * taken from the request body, or a check made only once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: null as any,
  items: new Map<string, any>(),
  readers: new Set<string>(),
  asked: [] as any[],
  engine: vi.fn(),
  duck: vi.fn(async () => ({ columns: ['a'], rows: [] })),
  bind: vi.fn(async () => ({})),
  graph: 'not-member',
}));
vi.mock('@/lib/azure/workspace-roles-client', async (orig) => ({ ...(await orig<any>()), userTransitiveGroupMembership: async () => h.graph }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => h.session }));
vi.mock('@/lib/azure/endpoint-host-inventory', () => ({ listEndpointHosts: async () => ({ hosts: [], incomplete: '' }) }));
vi.mock('@/lib/auth/item-access', async (orig) => ({
  ...(await orig<any>()),
  resolveItemAccessByOid: async (s: any, id: string, type: string) => {
    h.asked.push(s.claims);
    return type === 'lakehouse' && h.readers.has(`${s.claims.oid}:${id}`) ? { item: { id, workspaceId: 'w' }, canWrite: false } : null;
  },
}));
vi.mock('@/lib/azure/lakehouse-abfss', async (orig) => ({
  ...(await orig<any>()),
  listLakehouseRootFacts: async () => ['Sales--lh1', 'Hr--lh2'].map((r) => ({ id: r.split('--')[1], lakehouseRoot: `lakehouses/${r}`, adlsContainer: 'bronze' })),
  resolveLakehouseStorage: async (id: string) => {
    const root = id === 'lh1' ? 'lakehouses/Sales--lh1' : 'lakehouses/Hr--lh2';
    return { ok: true, bound: { abfss: `abfss://bronze@lake.dfs.core.windows.net/${root}`, container: 'bronze', root } };
  },
}));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<any>()),
  attachedServicesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
  auditLogContainer: async () => ({ items: { create: async () => ({}) } }),
  itemsContainer: async () => ({
    item: (id: string) => ({
      read: async () => ({ resource: structuredClone(h.items.get(id)) }),
      replace: async (doc: any) => { h.items.set(id, structuredClone(doc)); return { resource: doc }; },
    }),
  }),
}));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<any>()),
  loadOwnedItem: async (id: string) => structuredClone(h.items.get(id) ?? null),
  createOwnedItem: async (_s: any, itemType: string, b: any) => {
    const item = { id: 'new', workspaceId: 'w', itemType, state: b.state };
    h.items.set('new', structuredClone(item));
    return { ok: true, item };
  },
  // As the real one does, keeps the keys only the server writes.
  updateOwnedItem: async (id: string, _t: string, _o: string, patch: any) => {
    const cur = h.items.get(id);
    const next = { ...cur, ...(patch.state ? { state: { ...patch.state, sourceAuthorization: cur.state.sourceAuthorization } } : {}) };
    h.items.set(id, structuredClone(next));
    return next;
  },
}));
vi.mock('@/lib/assets/asset-store', async (orig) => ({ ...(await orig<any>()), saveAssetPolicy: h.bind }));
vi.mock('@/lib/azure/duckdb-client', async (orig) => ({ ...(await orig<any>()), isDuckDbConfigured: () => true, duckdbQueryJson: h.duck }));
vi.mock('../sync-engine', async (orig) => ({ ...(await orig<any>()), runActivationSync: h.engine }));

import { POST as CREATE } from '@/app/api/items/activation-sync/route';
import { PUT as SAVE } from '@/app/api/items/activation-sync/[id]/route';
import { GET as SCHEMA } from '@/app/api/items/activation-sync/[id]/schema/route';
import { POST as BIND } from '@/app/api/items/activation-sync/[id]/bind-trigger/route';
import { resetStorageReadCache } from '@/app/api/lakehouse/_lib/storage-read';
import { resetEndpointCache } from '@/lib/azure/endpoint-host-policy';
import { isSafeFilePath } from '../sync-engine';
import { executeActivationRun } from '../run-service';
import { ownAccountOnly } from '@/lib/auth/own-account';

const ENV = ['LOOM_BRONZE_URL', 'LOOM_SUBSCRIPTION_ID', 'LOOM_TENANT_ADMIN_OID', 'LOOM_TENANT_ADMIN_GROUP_ID', 'LOOM_CLOUD'];
let saved: Record<string, string | undefined>;
const MINE = 'lakehouses/Sales--lh1/Tables/vip';
const THEIRS = 'lakehouses/Hr--lh2/Tables/pay';
const spec = (path: string, over: object = {}) => ({
  source: { container: 'bronze', path, keyColumns: ['id'] },
  destination: { kind: 'webhook', url: 'https://hooks.example.com/x' },
  mode: 'full', mapping: [{ source: 'id', target: 'id' }], ...over,
});
const user = (oid: string) => ({ claims: { oid, tid: 't1', upn: `${oid}@x`, name: oid }, exp: 9e9 });
const RECONCILER = { claims: { oid: 'tenant', name: 'asset-reconciler' } } as any;
const req = (method: string, body?: unknown, qs = '') => {
  const r: any = new Request(`https://loom.example/x${qs}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
  r.nextUrl = new URL(r.url);
  return r;
};
const ctx = { params: Promise.resolve({ id: 'i1' }) } as any;
const save = (state: unknown) => SAVE(req('PUT', { state }), ctx);
const record = (id = 'i1') => h.items.get(id)?.state?.sourceAuthorization;
/** A run with nobody signed in, as the asset reconciler starts it. */
const scheduled = async () => {
  h.session = null;
  resetStorageReadCache();
  return executeActivationRun(RECONCILER, 'i1', 'full');
};

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_BRONZE_URL = 'https://lake.dfs.core.windows.net/bronze';
  process.env.LOOM_SUBSCRIPTION_ID = 'sub';
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  h.session = user('ann');
  h.readers = new Set(['ann:lh1', 'bob:lh2']);
  h.asked = [];
  h.graph = 'not-member';
  h.items = new Map([['i1', { id: 'i1', workspaceId: 'w', itemType: 'activation-sync', state: {} }]]);
  h.engine.mockReset().mockResolvedValue({ run: { runId: 'r', mode: 'full', status: 'succeeded', rowsRead: 0, upserts: 0, deletes: 0, errors: 0 } });
  h.duck.mockClear();
  h.bind.mockClear();
  resetStorageReadCache();
  resetEndpointCache();
});
afterEach(() => { for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

describe('saving a source', () => {
  it('records who authorized it, for this item and path', async () => {
    expect((await save(spec(MINE))).status).toBe(200);
    expect(record()).toMatchObject({ itemId: 'i1', container: 'bronze', path: MINE, oid: 'ann', tid: 't1', upn: 'ann@x' });
  });
  it("refuses a source in a lakehouse the caller can't open, and stores nothing", async () => {
    const res = await save(spec(THEIRS));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('endpoint_refused');
    expect(h.items.get('i1').state).toEqual({});
    expect((await CREATE(req('POST', { workspaceId: 'w', displayName: 'n', state: spec(THEIRS) }), {} as any)).status).toBe(403);
    expect(h.items.has('new')).toBe(false);
  });
  it('on create, records the new item', async () => {
    expect((await CREATE(req('POST', { workspaceId: 'w', displayName: 'n', state: spec(MINE) }), {} as any)).status).toBe(201);
    expect(record('new')).toMatchObject({ itemId: 'new', oid: 'ann' });
  });
  // Breaks if the record is read from the body: the scheduled run would read as bob.
  it('stays the same through a run, which writes the item again', async () => {
    await save(spec(MINE));
    expect((await scheduled()).ok).toBe(true);
    expect((await scheduled()).ok).toBe(true);
  });
  it('takes nothing from the request body', async () => {
    await save(spec(MINE, { sourceAuthorization: { itemId: 'i1', container: 'bronze', path: THEIRS, oid: 'bob' } }));
    expect(record()).toMatchObject({ oid: 'ann', path: MINE });
  });
  const HOOK2 = { kind: 'webhook', url: 'https://hooks.example.com/other' };
  // Each breaks if that part is left out of the hash: cat would receive ann's rows.
  it.each([
    ['source table', { source: { container: 'bronze', path: `${MINE}2` } }],
    ['destination', { destination: HOOK2 }],
    ['mapping', { mapping: [{ source: 'salary', target: 'id' }] }],
    ['key column', { keyColumn: 'salary' }],
  ])("refuses another %s from an editor who can't open the source, however it is written", async (_n, over) => {
    await save(spec(MINE));
    const before = structuredClone(h.items.get('i1'));
    h.session = user('cat');
    expect((await save(spec(MINE, over))).status).toBe(403);
    expect(h.items.get('i1')).toEqual(before);
    // A route that writes state without this check leaves a record that no longer fits.
    Object.assign(h.items.get('i1').state, over);
    // Breaks if a signed-in run skips the record: ann can read the source, so nothing else stops it.
    h.session = user('ann');
    const pressed = await executeActivationRun(h.session, 'i1', 'full');
    expect(pressed).toMatchObject({ ok: false, status: 403, error: expect.stringContaining('Nobody who can read the source') });
    expect(await scheduled()).toMatchObject({ ok: false, status: 403 });
    expect(h.engine).not.toHaveBeenCalled();
    h.session = user('ann');
    expect((await save(spec(MINE, over))).status).toBe(200);
    expect((await scheduled()).ok).toBe(true);
  });
  it('records the person who changed the destination', async () => {
    await save(spec(MINE));
    h.readers.add('cat:lh1');
    h.session = user('cat');
    await save(spec(MINE, { destination: HOOK2 }));
    expect(record().oid).toBe('cat');
  });
  it('lets another editor save other settings, and keeps the record', async () => {
    await save(spec(MINE));
    h.session = user('cat');
    expect((await save(spec(MINE, { mode: 'incremental' }))).status).toBe(200);
    expect(record().oid).toBe('ann');
  });
  it('lets an older sync be saved without access, but records nothing', async () => {
    h.items.get('i1').state = spec(THEIRS);
    expect((await save(spec(THEIRS))).status).toBe(200);
    expect(record()).toBeUndefined();
    expect((await save(spec(THEIRS, { destination: HOOK2 }))).status).toBe(403);
  });
  it('binding the trigger checks and records the caller', async () => {
    h.items.get('i1').state = spec(THEIRS);
    expect((await BIND(req('POST'), ctx)).status).toBe(403);
    expect(h.bind).not.toHaveBeenCalled();
    h.session = user('bob');
    expect((await BIND(req('POST'), ctx)).status).toBe(200);
    expect(record()).toMatchObject({ oid: 'bob', path: THEIRS });
  });
  it('binding the trigger replaces a record whose person can no longer read the source', async () => {
    await save(spec(MINE));
    h.readers = new Set(['cat:lh1']);
    resetStorageReadCache();
    h.session = user('cat');
    expect((await BIND(req('POST'), ctx)).status).toBe(200);
    expect(record().oid).toBe('cat');
    expect((await scheduled()).ok).toBe(true);
  });
});

describe('running', () => {
  it('checks the person who pressed Run, not the record', async () => {
    h.session = user('bob');
    await save(spec(THEIRS));
    h.session = user('ann');
    expect(await executeActivationRun(h.session, 'i1', 'full')).toMatchObject({ ok: false, status: 403, code: 'endpoint_refused' });
    expect(h.engine).not.toHaveBeenCalled();
    h.session = user('bob');
    expect(await executeActivationRun(h.session, 'i1', 'full')).toMatchObject({ ok: true });
  });
  it('a run stops without a record, and says what to do', async () => {
    h.items.get('i1').state = spec(MINE);
    const r = await scheduled();
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(r.error).toContain('save it');
    expect(await executeActivationRun(user('ann') as any, 'i1', 'full')).toMatchObject({ ok: false, status: 403 });
    expect(h.engine).not.toHaveBeenCalled();
  });
  it('a scheduled run uses the recorded person, and checks again each time', async () => {
    await save(spec(MINE));
    h.asked = [];
    expect((await scheduled()).ok).toBe(true);
    expect(h.asked[0]).toMatchObject({ oid: 'ann', tid: 't1' });
    expect(record().oid).toBe('ann');
    h.readers.clear();
    expect(await scheduled()).toMatchObject({ ok: false, status: 403, error: expect.stringContaining('ann@x') });
    expect(h.engine).toHaveBeenCalledTimes(1);
  });
  it.each([['configuration', 'config', 'x'], ['item', 'itemId', 'i2']])('a record for another %s does not count', async (_n, k, v) => {
    await save(spec(MINE));
    Object.assign(h.items.get('i1').state.sourceAuthorization, { [k]: v });
    expect((await scheduled()).ok).toBe(false);
    expect(h.engine).not.toHaveBeenCalled();
  });
});

describe('rows that go to Dataverse', () => {
  const DV = { destination: { kind: 'dataverse', environmentId: 'env1', entitySetName: 'contacts', keyAttribute: 'new_id' }, keyColumn: 'id' };
  /** For each run that started: whether only the account of the signed-in person counts. */
  let own: boolean[];
  beforeEach(() => {
    own = [];
    const done = { run: { runId: 'r', mode: 'full', status: 'succeeded', rowsRead: 0, upserts: 0, deletes: 0, errors: 0 } };
    h.engine.mockImplementation(async () => { own.push(ownAccountOnly()); return done; });
  });
  const press = async (oid: string) => { h.session = user(oid); return executeActivationRun(h.session, 'i1', 'full'); };

  it('saved by someone else than a tenant admin: their own account, and no run with nobody signed in', async () => {
    expect((await save(spec(MINE, DV))).status).toBe(200);
    expect((await press('ann')).ok).toBe(true);
    // Breaking input: a pressed run that counts as the deployment's own.
    expect(own).toEqual([true]);
    const none = await scheduled();
    expect(none).toMatchObject({ ok: false, status: 403, error: expect.stringMatching(/tenant admin has to save this sync/) });
    expect(own).toEqual([true]);
    // The owner reads the reason in the history.
    expect(JSON.stringify(h.items.get('i1').state)).toContain('tenant admin has to save this sync');
  });
  it('saved by a tenant admin: every run, until somebody else changes the destination', async () => {
    await save(spec(MINE, DV));
    h.session = user('admin');
    // Nothing changed, and the admin still takes over the record.
    expect((await save(spec(MINE, DV))).status).toBe(200);
    expect(record().oid).toBe('admin');
    expect((await scheduled()).ok).toBe(true);
    expect((await press('ann')).ok).toBe(true);
    expect(own).toEqual([false, false]);
    h.session = user('ann');
    await save(spec(MINE, { ...DV, destination: { ...DV.destination, entitySetName: 'accounts' } }));
    expect(record().oid).toBe('ann');
    expect((await scheduled()).status).toBe(403);
  });
  it('binding the trigger keeps the record of the tenant admin', async () => {
    h.readers.add('ann:lh1');
    h.session = user('admin');
    await save(spec(MINE, DV));
    h.session = user('ann');
    expect((await save(spec(MINE, { ...DV, mode: 'incremental' }))).status).toBe(200);
    // Breaking input: a bind that always writes a record of the caller.
    expect((await BIND(req('POST'), ctx)).status).toBe(200);
    expect(h.bind).toHaveBeenCalledTimes(1);
    expect(record().oid).toBe('admin');
    expect(await scheduled()).toMatchObject({ ok: true });
    expect(own).toEqual([false]);
  });
  it('Microsoft Graph does not answer: no run, and the history says that', async () => {
    process.env.LOOM_TENANT_ADMIN_GROUP_ID = 'admins';
    await save(spec(MINE, DV));
    h.graph = 'unknown';
    const r = await scheduled();
    expect(r).toMatchObject({ ok: false, status: 403, error: expect.stringMatching(/could not confirm .* Microsoft Graph did not answer/) });
    expect(h.items.get('i1').state.runs[0].detail).toBe(r.error);
    // Breaking input: the same words when Graph did answer.
    h.graph = 'not-member';
    expect((await scheduled()).error).toMatch(/tenant admin has to save this sync/);
    expect(own).toEqual([]);
    h.graph = 'member';
    expect((await scheduled()).ok).toBe(true);
  });
  it('other destinations need no tenant admin', async () => {
    await save(spec(MINE));
    expect((await scheduled()).ok).toBe(true);
  });
});

describe('the run history of a data-change run that did not start', () => {
  const runs = () => h.items.get('i1').state.runs;
  it('has one failed entry with the reason, and keeps the earlier runs', async () => {
    const earlier = { runId: 'old', startedAt: 'x', mode: 'full', status: 'succeeded', rowsRead: 5, upserts: 5, deletes: 0, errors: 0 };
    await save(spec(MINE));
    h.items.get('i1').state.runs = [earlier];
    h.items.get('i1').state.lastSyncedVersion = 7;
    h.readers.clear();
    const r = await scheduled();
    expect(r).toMatchObject({ ok: false, status: 403, run: { status: 'failed' } });
    expect(runs()).toEqual([expect.objectContaining({ status: 'failed', rowsRead: 0, errors: 1, detail: r.error }), earlier]);
    // Breaks if the refusal repeats: the good run would leave the bounded history.
    await scheduled();
    expect(runs().map((x: any) => x.status)).toEqual(['failed', 'succeeded']);
    expect(runs()[0].runId).not.toBe(r.run!.runId);
    // Breaks if the refusal moves the watermark or drops the record.
    expect(h.items.get('i1').state).toMatchObject({ lastSyncedVersion: 7, sourceAuthorization: { oid: 'ann' } });
  });
  it('stays as it is when a signed-in user is refused, who reads it on screen', async () => {
    h.items.get('i1').state = spec(MINE);
    expect(await executeActivationRun(h.session, 'i1', 'full')).toMatchObject({ ok: false, status: 403 });
    expect(runs()).toBeUndefined();
  });
});

describe('the column picker', () => {
  const get = (path: string) => SCHEMA(req('GET', undefined, `?kind=source&container=bronze&path=${encodeURIComponent(path)}`), ctx);
  it('reads a source the caller can open, and no other', async () => {
    expect((await (await get(THEIRS)).json()).sourceError).toContain('lakehouse you can open');
    expect(h.duck).not.toHaveBeenCalled();
    expect((await (await get(MINE)).json()).sourceError).toBeUndefined();
    expect(h.duck).toHaveBeenCalledTimes(1);
  });
});

describe('isSafeFilePath', () => {
  it('accepts a file under the table and refuses one that climbs out', () => {
    expect(isSafeFilePath('part=a%20b/x..y.parquet')).toBe(true);
    for (const p of ['../x', 'a/../../x', 'a/%2e%2E/x', './x', "a'b", '']) expect(isSafeFilePath(p)).toBe(false);
  });
});
