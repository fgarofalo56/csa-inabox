import { describe, expect, it } from 'vitest';
import { enroll, reconcileBinding, scanNameFor } from '../enroll';
import { canonical, cosmosBindingDocStore, getBindingBySource, sameDesiredState, upsertBinding } from '../binding-store';
import { purviewName } from '../purview-name';
import { sessionTenantKey, type EnrollItem, type GovernanceBinding } from '../types';
import { FakeBindingStore } from './fake-store';

const T = sessionTenantKey('tid-1');
const CLUSTER = 'https://kc1.eastus.kusto.windows.net';
const kql = (id: string, type: 'kql-dashboard' | 'kql-database', ws = 'ws1'): EnrollItem => ({
  id, type, name: id, workspaceId: ws, tenantKey: T, cloud: 'commercial',
  values: type === 'kql-database' ? { 'provisioning.resourceId': `${CLUSTER}/db-${id}` } : { 'provisioning.secondaryIds.clusterUri': `${CLUSTER}/db-${id}` },
});
const only = async (s: FakeBindingStore) => {
  const docs = await s.listByTenant(T);
  expect(docs.length, 'A and S items on one cluster must share ONE binding').toBe(1);
  return docs[0];
};

describe('mixed A and S members of one source (review blocker)', () => {
  it('A then S: the S item turns registration and scan ON (stuck at false = the defect)', async () => {
    const s = new FakeBindingStore();
    await enroll(s, kql('dash', 'kql-dashboard'), 'create');
    expect((await only(s)).desired).toMatchObject({ register: false, scan: false, lineage: true });
    await enroll(s, kql('db', 'kql-database'), 'create');
    const d = await only(s);
    expect(d.desired).toMatchObject({ register: true, scan: true, schedule: true, classify: true });
    const p = await reconcileBinding(d, { observeSource: async () => ({ reachable: true, sourceExists: false, scanNames: [] }) });
    expect(p.phase, 'reconcile must not report retired for a binding holding an S item').not.toBe('retired');
    expect(p.actions.map((a) => a.kind)).toEqual(['register-source', 'create-scan']);
  });

  it('S then A: registration stays ON when an A item joins', async () => {
    const s = new FakeBindingStore();
    await enroll(s, kql('db', 'kql-database'), 'create');
    await enroll(s, kql('dash', 'kql-dashboard'), 'create');
    expect((await only(s)).desired).toMatchObject({ register: true, scan: true });
  });

  it('deleting the last S item while an A item remains turns register and scan OFF, lineage stays ON', async () => {
    const s = new FakeBindingStore();
    await enroll(s, kql('db', 'kql-database'), 'create');
    await enroll(s, kql('dash', 'kql-dashboard'), 'create');
    await enroll(s, kql('db', 'kql-database'), 'delete');
    const d = await only(s);
    expect(d.loomItemIds).toEqual(['dash']);
    expect(d.desired).toMatchObject({ register: false, scan: false, lineage: true });
  });

  it('an A-only scope is not planned for a scan even when a sibling scope has an S item', async () => {
    const s = new FakeBindingStore();
    await enroll(s, kql('db', 'kql-database', 'wsS'), 'create');
    await enroll(s, kql('dash', 'kql-dashboard', 'wsA'), 'create');
    const d = await only(s);
    const p = await reconcileBinding(d, { observeSource: async () => ({ reachable: true, sourceExists: true, scanNames: [] }) });
    expect(p.actions.filter((a) => a.kind === 'create-scan').length, 'scan planned for the A-only workspace').toBe(1);
    expect(p.actions[0]).toMatchObject({ scanName: scanNameFor(d, 'wsS') });
  });
});

describe('scanNameFor', () => {
  it('a 40-char source with two GUID workspaces gives distinct names, each <=63', async () => {
    const s = new FakeBindingStore();
    const host = 'a'.repeat(40);
    const it = (id: string, ws: string): EnrollItem => ({
      id, type: 'lakehouse', name: id, workspaceId: ws, tenantKey: T, cloud: 'commercial',
      values: { 'provisioning.secondaryIds.adlsRoot': `abfss://c@${host}.dfs.core.windows.net/x` },
    });
    const w1 = '11111111-2222-3333-4444-555555555555';
    const w2 = '11111111-2222-3333-4444-555555555556'; // differs only in the LAST char, which a plain cut drops
    await enroll(s, it('l1', w1), 'create');
    await enroll(s, it('l2', w2), 'create');
    const [d] = await s.listByTenant(T);
    const n1 = scanNameFor(d, w1), n2 = scanNameFor(d, w2);
    expect(n1).not.toBe(n2);
    expect(n1.length).toBeLessThanOrEqual(63);
    expect(n2.length).toBeLessThanOrEqual(63);
  });
});

describe('source-name collisions', () => {
  it('My-Store vs my-store collides (case-insensitive)', () => {
    const n = purviewName('source', 'my-store', 'b2', new Map([['My-Store', 'b1']]));
    expect(n).toMatch(/^my-store-[0-9a-f]{6}$/);
  });
  it('the collision map is rebuilt inside the fold: a name taken between attempts is avoided', async () => {
    const s = new FakeBindingStore();
    const lake = (id: string, acct: string): EnrollItem => ({
      id, type: 'lakehouse', name: id, workspaceId: 'ws1', tenantKey: T, cloud: 'commercial',
      values: { 'provisioning.secondaryIds.adlsRoot': `abfss://c@${acct}.dfs.core.windows.net/x` },
    });
    await enroll(s, lake('l0', 'seed'), 'create');
    // A competing binding takes the name `shared` after enroll() listed the tenant but before our create.
    const realCreate = s.create.bind(s);
    let injected = false;
    s.create = async (doc) => {
      if (!injected) {
        injected = true;
        await realCreate({ ...(await s.listByTenant(T))[0], id: 'gb-other', backingResourceId: 'https://other', purviewSourceName: 'shared', etag: undefined });
        const { BindingConflictError } = await import('../binding-store');
        throw new BindingConflictError(409);
      }
      return realCreate(doc);
    };
    await enroll(s, lake('l1', 'SHARED'), 'create');
    const names = (await s.listByTenant(T)).map((d) => d.purviewSourceName);
    expect(new Set(names.map((n) => n.toLowerCase())).size, `duplicate source names: ${names}`).toBe(names.length);
  });
});

describe('leaving a binding on an early return', () => {
  const lake = (acct: string, values?: Record<string, unknown>): EnrollItem => ({
    id: 'l1', type: 'lakehouse', name: 'l1', workspaceId: 'ws1', tenantKey: T, cloud: 'commercial',
    values: values ?? { 'provisioning.secondaryIds.adlsRoot': `abfss://c@${acct}.dfs.core.windows.net/x` },
  });
  it('an item whose key disappears (unresolved) leaves its old binding', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('acct1'), 'create');
    const r = await enroll(s, lake('acct1', {}), 'update');
    expect(r).toMatchObject({ outcome: 'unresolved' });
    expect((await only(s)).loomItemIds, 'item still listed under a source it no longer resolves to').toEqual([]);
  });
  it('dry-run REPORTS the removal and performs none', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('acct1'), 'create');
    const before = s.writes;
    const r = await enroll(s, lake('acct1', {}), 'update', { dryRun: true });
    if (r.outcome !== 'unresolved') throw new Error(r.outcome);
    expect(r.leftBindings.length).toBe(1);
    expect(s.writes).toBe(before);
    expect((await only(s)).loomItemIds).toEqual(['l1']);
  });
});

describe('store hardening', () => {
  it('canonical() ignores key order and the equality helper agrees', () => {
    expect(canonical({ a: 1, b: { y: 1, x: 2 } })).toBe(canonical({ b: { x: 2, y: 1 }, a: 1 }));
    expect(canonical({ a: 1 })).not.toBe(canonical({ a: 2 }));
  });
  it('a stored doc with no etag is never replaced unconditionally', async () => {
    const s = new FakeBindingStore();
    await enroll(s, kql('db', 'kql-database'), 'create');
    const [d] = await s.listByTenant(T);
    s.docs.set(`${T}|${d.id}`, { ...d, etag: undefined });
    await expect(upsertBinding(s, T, d.backingResourceId, (c) => ({ ...c!, domainId: 'x' }))).rejects.toThrow(/no etag/);
  });
  it('sameDesiredState is true for reordered keys', async () => {
    const s = new FakeBindingStore();
    await enroll(s, kql('db', 'kql-database'), 'create');
    const [d] = await s.listByTenant(T);
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(d).reverse()))) as GovernanceBinding;
    expect(sameDesiredState(d, reordered)).toBe(true);
    expect(sameDesiredState(d, { ...d, domainId: 'changed' })).toBe(false);
  });
});

describe('cosmosBindingDocStore adapter (stub container)', () => {
  const doc = (over: Partial<GovernanceBinding> = {}): GovernanceBinding => ({
    id: 'gb-1', tenantKey: T, cloud: 'commercial', loomItemIds: [], itemTreatments: {}, workspaceIds: [], backingResourceId: 'k',
    backingKind: 'adx', scanScopes: [], purviewSourceName: 'n', purviewCollection: '', purviewSourceAdopted: false, scans: [],
    nameMap: {}, desired: { register: false, scan: false, schedule: false, classify: false, label: false, lineage: false },
    observed: { sourceExists: null, scanExists: null, permissionsOk: null, computePaused: null }, drift: 'none', version: 1, ...over,
  });
  const err = (code: number) => Object.assign(new Error('cosmos'), { code });

  it('replace sends accessCondition IfMatch with the etag, in the item(id, pk) partition', async () => {
    const calls: any[] = [];
    const c: any = { item: (id: string, pk: string) => ({ replace: async (d: any, o: any) => { calls.push({ id, pk, d, o }); return { resource: { ...d, _etag: 'e2', _rid: 'r' } }; } }) };
    const out = await cosmosBindingDocStore(c).replace(doc({ etag: 'ignored' }), 'e1');
    expect(calls[0].o).toEqual({ accessCondition: { type: 'IfMatch', condition: 'e1' } });
    expect([calls[0].id, calls[0].pk]).toEqual(['gb-1', T]);
    expect('etag' in calls[0].d, 'the etag field must not be persisted in the body').toBe(false);
    expect(out.etag).toBe('e2');
    expect('_etag' in out || '_rid' in out, 'Cosmos system fields must be stripped').toBe(false);
  });
  it('maps 412 and 404 on replace and 409 on create to BindingConflictError; other errors pass through', async () => {
    const mk = (code: number): any => ({
      item: () => ({ replace: async () => { throw err(code); } }),
      items: { create: async () => { throw err(code); } },
    });
    await expect(cosmosBindingDocStore(mk(412)).replace(doc(), 'e')).rejects.toMatchObject({ name: 'BindingConflictError', status: 412 });
    await expect(cosmosBindingDocStore(mk(404)).replace(doc(), 'e')).rejects.toMatchObject({ name: 'BindingConflictError', status: 404 });
    await expect(cosmosBindingDocStore(mk(409)).create(doc())).rejects.toMatchObject({ name: 'BindingConflictError', status: 409 });
    await expect(cosmosBindingDocStore(mk(500)).replace(doc(), 'e')).rejects.toMatchObject({ code: 500 });
  });
  it('read maps _etag to etag and a missing doc to null', async () => {
    const hit: any = { item: () => ({ read: async () => ({ resource: { ...doc(), _etag: 'e9', _ts: 1 } }) }) };
    expect((await cosmosBindingDocStore(hit).read('gb-1', T))?.etag).toBe('e9');
    const miss: any = { item: () => ({ read: async () => ({ resource: undefined }) }) };
    expect(await cosmosBindingDocStore(miss).read('gb-1', T)).toBeNull();
  });
  it('getBindingBySource goes through read (sanity)', async () => {
    expect(await getBindingBySource(new FakeBindingStore(), T, 'x')).toBeNull();
  });
});
