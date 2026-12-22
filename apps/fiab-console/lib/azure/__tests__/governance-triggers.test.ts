/**
 * W5a item triggers. Each assertion names the value that would break it.
 * The store is the real etag-semantics fake, the Purview plane is the recording fake from W4;
 * nothing here reaches Azure (the live create receipt is owed, see the PR).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeBindingStore } from '@/lib/governance/enrollment/__tests__/fake-store';
import { FakePlane, fastDeps } from '@/lib/governance/enrollment/scans/__tests__/fixtures';
import { bindingId } from '@/lib/governance/enrollment';
import { backingValuesOf, enrollItemGovernance, governanceEnrollEnabled, pickBindingCollection, toEnrollItem } from '../governance-triggers';
import type { WorkspaceItem } from '@/lib/types/workspace';

const TID = 'tid-aaaa-1';
const CLUSTER = 'https://kc1.eastus.kusto.windows.net';
const ORIG = { ...process.env };

const db = (id: string, ws = 'ws1', database = 'dbone'): WorkspaceItem => ({
  id, workspaceId: ws, itemType: 'kql-database', displayName: id,
  state: { provisioning: { resourceId: `${CLUSTER}/${database}` } },
  createdBy: 'u', createdAt: 't', updatedAt: 't',
}) as unknown as WorkspaceItem;

const WS = { id: 'ws1', name: 'Sales', tid: TID, domain: 'finance' };
const ctxFor = (store: FakeBindingStore, plane: FakePlane, extra: Record<string, unknown> = {}) => ({
  store, workspace: WS, tid: TID,
  scan: { plane, ...fastDeps },
  pickCollection: async () => 'finance',
  mirrorWorkspace: async () => ({ ok: true, collection: 'ws-1' }),
  ...extra,
});

beforeEach(() => {
  process.env = { ...ORIG, LOOM_PURVIEW_ACCOUNT: 'acct', LOOM_PURVIEW_AUTOSCAN: 'true' };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { process.env = { ...ORIG }; vi.restoreAllMocks(); });

describe('create: the binding exists after ONE call, no reconcile needed', () => {
  it('enrolls, registers the source and defines the scan in the same call', async () => {
    const store = new FakeBindingStore(); const plane = new FakePlane();
    const r = await enrollItemGovernance(db('db1'), 'oid-1', 'create', ctxFor(store, plane));
    expect(r.outcome, 'a create that needs a manual reconcile would not reach "enrolled"').toBe('enrolled');
    const docs = await store.listByTenant(TID);
    expect(docs.length, 'zero binding docs means the hook wrote nothing').toBe(1);
    expect(plane.sources.size, 'no source registered in Purview').toBe(1);
    expect(plane.scans.size, 'no scan defined in Purview').toBe(1);
    expect(docs[0].purviewCollection, 'the binding must point at the collection that exists, not a derived name').toBe('finance');
    expect([...plane.sources.values()][0].collection).toBe('finance');
  });

  it('keys the binding by the SESSION tid, not by anything on the item', async () => {
    const store = new FakeBindingStore();
    const item = { ...db('db1'), state: { ...db('db1').state, tid: 'attacker-tid', tenantKey: 'attacker-tid' } } as WorkspaceItem;
    await enrollItemGovernance(item, 'oid-1', 'create', ctxFor(store, new FakePlane()));
    expect((await store.listByTenant('attacker-tid')).length, 'a binding under an item-supplied tenant means the key came from item data').toBe(0);
    expect((await store.listByTenant(TID)).length).toBe(1);
  });

  it('two items on one source share ONE binding (dedupe, not one source per item)', async () => {
    const store = new FakeBindingStore(); const plane = new FakePlane();
    await enrollItemGovernance(db('a', 'ws1', 'dbone'), 'o', 'create', ctxFor(store, plane));
    await enrollItemGovernance(db('b', 'ws1', 'dbone'), 'o', 'create', ctxFor(store, plane));
    expect((await store.listByTenant(TID)).length).toBe(1);
    expect(plane.sources.size, 'a second source for the same cluster is a duplicate registration').toBe(1);
  });

  it('LOOM_PURVIEW_AUTOSCAN unset registers and schedules but starts NO run (cap 0)', async () => {
    delete process.env.LOOM_PURVIEW_AUTOSCAN;
    const store = new FakeBindingStore(); const plane = new FakePlane();
    await enrollItemGovernance(db('db1'), 'o', 'create', ctxFor(store, plane));
    expect(plane.calls, 'a startRun call means the cost opt-in was ignored').not.toContain('startRun');
    expect(plane.scans.size, 'registration must still happen without autoscan').toBe(1);
  });
});

describe('fail-open for the item path, fail-loud in the logs', () => {
  it('a store that throws never rejects, and the failure is logged and returned as error', async () => {
    const store = new FakeBindingStore();
    store.listByTenant = async () => { throw new Error('cosmos 503 boom'); };
    const r = await enrollItemGovernance(db('db1'), 'o', 'create', ctxFor(store, new FakePlane()));
    expect(r.outcome).toBe('error');
    const lines = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('governance-enroll-failed') && l.includes('cosmos 503 boom')), 'a swallowed failure with no log line is silent').toBe(true);
  });

  it('a Purview failure during convergence still returns (no throw) and is logged as scan-failed', async () => {
    const store = new FakeBindingStore(); const plane = new FakePlane();
    plane.failures.getSource = { err: Object.assign(new Error('Forbidden'), { status: 403 }), times: 99 };
    const r = await enrollItemGovernance(db('db1'), 'o', 'create', ctxFor(store, plane));
    expect(r.scan?.status).toBe('failed');
    expect((console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.some((c) => String(c[0]).includes('governance-scan-failed'))).toBe(true);
    expect((await store.listByTenant(TID)).length, 'the binding must survive a scan failure so the sweep can retry').toBe(1);
  });

  it('no tenant key anywhere: skipped loudly, nothing written', async () => {
    const store = new FakeBindingStore();
    const r = await enrollItemGovernance(db('db1'), 'o', 'create', { store, workspace: { id: 'ws1', name: 'x' }, scan: { plane: new FakePlane(), ...fastDeps } });
    expect(r).toMatchObject({ outcome: 'skipped', reason: 'no-tenant-key' });
    expect(store.writes, 'a write under an empty tenant key would be a cross-tenant doc').toBe(0);
  });

  it('LOOM_GOVERNANCE_ENROLL=off disables it and touches nothing', async () => {
    process.env.LOOM_GOVERNANCE_ENROLL = 'off';
    const store = new FakeBindingStore(); const plane = new FakePlane();
    expect(governanceEnrollEnabled()).toBe(false);
    expect((await enrollItemGovernance(db('db1'), 'o', 'create', ctxFor(store, plane))).outcome).toBe('disabled');
    expect(store.writes + plane.calls.length).toBe(0);
  });

  it('only the literal off disables it (a typo leaves enrollment on)', () => {
    for (const v of ['', 'false', '0', 'no', 'OFFF']) expect(governanceEnrollEnabled({ LOOM_GOVERNANCE_ENROLL: v }), v).toBe(true);
    expect(governanceEnrollEnabled({ LOOM_GOVERNANCE_ENROLL: ' OFF ' })).toBe(false);
  });
});

describe('delete / update', () => {
  it('delete removes the item from the binding but deregisters NOTHING in Purview (D8)', async () => {
    const store = new FakeBindingStore(); const plane = new FakePlane();
    await enrollItemGovernance(db('db1'), 'o', 'create', ctxFor(store, plane));
    const before = plane.calls.length;
    const r = await enrollItemGovernance(db('db1'), 'o', 'delete', ctxFor(store, plane));
    expect(r.outcome).toBe('removed');
    const [b] = await store.listByTenant(TID);
    expect(b.loomItemIds, 'the item must leave the binding').toEqual([]);
    expect(b.desired.register).toBe(false);
    expect(plane.calls.length, 'any Purview call on delete means an immediate deregistration').toBe(before);
    expect(plane.sources.size, 'the source must still be registered').toBe(1);
  });

  it('update to a different source moves the item (old binding loses it)', async () => {
    const store = new FakeBindingStore(); const plane = new FakePlane();
    await enrollItemGovernance(db('db1'), 'o', 'create', ctxFor(store, plane));
    const moved = { ...db('db1'), state: { provisioning: { resourceId: 'https://kc2.eastus.kusto.windows.net/dbone' } } } as unknown as WorkspaceItem;
    await enrollItemGovernance(moved, 'o', 'update', ctxFor(store, plane));
    const old = await store.read(bindingId(TID, CLUSTER), TID);
    expect(old!.loomItemIds, 'the item must leave the cluster it no longer lives on').toEqual([]);
    expect((await store.listByTenant(TID)).length).toBe(2);
  });
});

describe('pure helpers', () => {
  it('backingValuesOf reads dotted state paths and omits absent ones', () => {
    const v = backingValuesOf({ provisioning: { resourceId: 'x' }, database: 'd' });
    expect(v['provisioning.resourceId']).toBe('x');
    expect(v.database).toBe('d');
    expect('kqlDatabase' in v).toBe(false);
  });

  it('toEnrollItem carries the domain id from the WORKSPACE, and a branded tenant key', () => {
    const e = toEnrollItem(db('db1'), TID, WS, 'gcc-high');
    expect(e).toMatchObject({ domainId: 'finance', tenantKey: TID, cloud: 'gcc-high', workspaceName: 'Sales' });
  });

  it('pickBindingCollection prefers the mirrored domain collection and falls back to the root', async () => {
    const cols = [{ name: 'root-acct' }, { name: 'finance', parentCollection: 'root-acct' }];
    expect(await pickBindingCollection('finance', async () => cols)).toBe('finance');
    expect(await pickBindingCollection('hr', async () => cols), 'a non-existent derived name makes Purview reject the source').toBe('root-acct');
    expect(await pickBindingCollection(undefined, async () => cols)).toBe('root-acct');
  });
});
