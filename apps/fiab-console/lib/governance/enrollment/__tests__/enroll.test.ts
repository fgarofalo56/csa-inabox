import { describe, expect, it } from 'vitest';
import { enroll, locateSource, reconcileBinding, scanNameFor } from '../enroll';
import { bindingId, getBindingBySource, MAX_LEASE_RETRIES, BindingLeaseError, BindingConflictError, upsertBinding } from '../binding-store';
import { sessionTenantKey, type EnrollItem, type GovernanceBinding, type PurviewReadPort } from '../types';
import { FakeBindingStore } from './fake-store';

const T = sessionTenantKey('tid-1');
const ROOT = 'provisioning.secondaryIds.adlsRoot';
const lake = (id: string, root: string, ws = 'ws1', name = id): EnrollItem => ({
  id, type: 'lakehouse', name, workspaceId: ws, tenantKey: T, cloud: 'commercial', values: { [ROOT]: root },
});
const ACCT = 'https://acct1.dfs.core.windows.net';

describe('enroll: dedupe (one binding per backing source)', () => {
  it('two lakehouses on one storage account give exactly 1 binding with 2 scanScopes', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://bronze@acct1.dfs.core.windows.net/a'), 'create');
    await enroll(s, lake('lh2', 'abfss://silver@acct1.dfs.core.windows.net/b'), 'create');
    const docs = await s.listByTenant(T);
    expect(docs.length, 'a second binding doc for the same account means dedupe is broken').toBe(1);
    expect(docs[0].scanScopes.map((x) => x.scope)).toEqual(['bronze/a', 'silver/b']);
    expect(docs[0].loomItemIds).toEqual(['lh1', 'lh2']);
    expect(docs[0].backingResourceId).toBe(ACCT);
  });

  it('account host case does not split the binding', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@ACCT1.dfs.core.windows.net/a'), 'create');
    await enroll(s, lake('lh2', 'abfss://c@acct1.dfs.core.windows.net/b'), 'create');
    expect((await s.listByTenant(T)).length).toBe(1);
  });

  it('two accounts stay two bindings (positive control: dedupe does not over-merge)', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    await enroll(s, lake('lh2', 'abfss://c@acct2.dfs.core.windows.net/a'), 'create');
    expect((await s.listByTenant(T)).length).toBe(2);
  });

  it('two items sharing one workspace+scope share one scanScope entry with 2 itemIds', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    await enroll(s, lake('lh2', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    const [d] = await s.listByTenant(T);
    expect(d.scanScopes).toEqual([{ workspaceId: 'ws1', scope: 'c/a', itemIds: ['lh1', 'lh2'] }]);
  });

  it('workspaces with different ownership of one source get their own scope', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a', 'wsA'), 'create');
    await enroll(s, lake('lh2', 'abfss://c@acct1.dfs.core.windows.net/a', 'wsB'), 'create');
    const [d] = await s.listByTenant(T);
    expect(d.workspaceIds).toEqual(['wsA', 'wsB']);
    expect(d.scanScopes.length).toBe(2);
  });
});

describe('enroll: idempotency and the etag lease', () => {
  it('a second enroll on an unchanged item is a no-op: etag unchanged, zero writes', async () => {
    const s = new FakeBindingStore();
    const it1 = lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a');
    const a = await enroll(s, it1, 'create');
    const writes = s.writes;
    const b = await enroll(s, it1, 'update');
    if (a.outcome !== 'enrolled' || b.outcome !== 'unchanged') throw new Error(`got ${a.outcome}/${b.outcome}`);
    expect(b.binding.etag, 'etag moved on an unchanged item').toBe(a.binding.etag);
    expect(s.writes).toBe(writes);
    expect(b.changed).toBe(false);
  });

  it('a real change bumps the etag and version', async () => {
    const s = new FakeBindingStore();
    const a = await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    const b = await enroll(s, lake('lh2', 'abfss://c@acct1.dfs.core.windows.net/b'), 'create');
    if (a.outcome !== 'enrolled' || b.outcome !== 'enrolled') throw new Error('expected enrolled');
    expect(b.binding.etag).not.toBe(a.binding.etag);
    expect(b.binding.version).toBe(a.binding.version + 1);
  });

  it('a concurrent enroller between our read and write is not lost (IfMatch lease, re-fold)', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh0', 'abfss://c@acct1.dfs.core.windows.net/z'), 'create');
    // The next read (ours, inside upsert) is followed by a competing write that moves the etag.
    s.onNextRead = (st) => st.competingWrite(T, (d) => ({
      ...d, loomItemIds: [...d.loomItemIds, 'lhR'].sort(),
      scanScopes: [...d.scanScopes, { workspaceId: 'ws1', scope: 'c/r', itemIds: ['lhR'] }],
    }));
    // enroll() itself reads once for listByTenant (not via read()), so the hook fires on upsert's read.
    await enroll(s, lake('lhM', 'abfss://c@acct1.dfs.core.windows.net/m'), 'create');
    const [d] = await s.listByTenant(T);
    expect(d.loomItemIds, 'lost update: the racing item vanished (no IfMatch re-fold)').toEqual(['lh0', 'lhM', 'lhR']);
    expect(d.scanScopes.map((x) => x.scope)).toEqual(['c/m', 'c/r', 'c/z']);
  });

  it('fails CLOSED with lease-conflict after MAX_LEASE_RETRIES lost races', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh0', 'abfss://c@acct1.dfs.core.windows.net/z'), 'create');
    let calls = 0;
    s.replace = async () => { calls++; throw new BindingConflictError(412); };
    await expect(enroll(s, lake('lhX', 'abfss://c@acct1.dfs.core.windows.net/x'), 'create')).rejects.toBeInstanceOf(BindingLeaseError);
    expect(calls).toBe(MAX_LEASE_RETRIES);
  });

  it('getBindingBySource finds the doc by the dedupe key, and null for another source', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    expect((await getBindingBySource(s, T, ACCT.toUpperCase()))?.loomItemIds).toEqual(['lh1']);
    expect(await getBindingBySource(s, T, 'https://acct9.dfs.core.windows.net')).toBeNull();
    expect(await getBindingBySource(s, 'other-tenant', ACCT)).toBeNull();
  });

  it('upsertBinding write path: create then replace carry IfMatch etag (stale etag rejected by the fake)', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    const cur = (await getBindingBySource(s, T, ACCT))!;
    await expect(s.replace(cur, 'etag-stale')).rejects.toMatchObject({ status: 412 });
    const r = await upsertBinding(s, T, ACCT, (c) => ({ ...c!, domainId: 'd1' }));
    expect(r.changed).toBe(true);
  });
});

describe('enroll: lifecycle and outcomes', () => {
  it('delete removes the item and its empty scope; the last item retires registration', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    await enroll(s, lake('lh2', 'abfss://c@acct1.dfs.core.windows.net/b'), 'create');
    const r1 = await enroll(s, { ...lake('lh1', ''), values: {} }, 'delete');
    expect(r1.outcome).toBe('removed');
    let [d] = await s.listByTenant(T);
    expect(d.loomItemIds).toEqual(['lh2']);
    expect(d.scanScopes.map((x) => x.scope)).toEqual(['c/b']);
    expect(d.desired.register).toBe(true);
    await enroll(s, { ...lake('lh2', ''), values: {} }, 'delete');
    [d] = await s.listByTenant(T);
    expect(d.loomItemIds).toEqual([]);
    expect(d.desired.register).toBe(false);
  });

  it('an item that moves to another account leaves its old binding', async () => {
    const s = new FakeBindingStore();
    await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    await enroll(s, lake('lh1', 'abfss://c@acct2.dfs.core.windows.net/a'), 'update');
    const old = await getBindingBySource(s, T, ACCT);
    const now = await getBindingBySource(s, T, 'https://acct2.dfs.core.windows.net');
    expect(old!.loomItemIds).toEqual([]);
    expect(now!.loomItemIds).toEqual(['lh1']);
  });

  it('N types are not-applicable, unresolved keys fail closed, name-only needs a platform source', async () => {
    const s = new FakeBindingStore();
    const base = { id: 'x', name: 'x', workspaceId: 'ws1', tenantKey: T, cloud: 'commercial' as const };
    expect((await enroll(s, { ...base, type: 'tracing', values: {} }, 'create')).outcome).toBe('not-applicable');
    expect((await enroll(s, { ...base, type: 'lakehouse', values: {} }, 'create')).outcome).toBe('unresolved');
    const wh = { ...base, type: 'warehouse', values: { database: 'dwh1' } };
    expect(await enroll(s, wh, 'create')).toEqual({ outcome: 'unresolved', reason: 'source-not-locatable:name-or-path', leftBindings: [] });
    const ok = await enroll(s, wh, 'create', {
      platformSources: { 'synapse-sql': '/subscriptions/s/resourceGroups/r/providers/Microsoft.Synapse/workspaces/wsx' },
    });
    if (ok.outcome !== 'enrolled') throw new Error(ok.outcome);
    expect(ok.binding.backingKind).toBe('synapse-sql');
    expect(ok.binding.scanScopes[0].scope).toBe('dwh1');
    expect((await s.listByTenant(T)).length).toBe(1);
    expect((await enroll(s, { ...base, type: 'data-pipeline', values: { pipelineName: 'p' } }, 'create')).outcome).toBe('entity-only');
  });

  it('dry-run reports the change and writes nothing', async () => {
    const s = new FakeBindingStore();
    const r = await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create', { dryRun: true });
    if (r.outcome !== 'dry-run') throw new Error(r.outcome);
    expect(r.changed).toBe(true);
    expect(r.binding.loomItemIds).toEqual(['lh1']);
    expect(s.writes).toBe(0);
    expect((await s.listByTenant(T)).length).toBe(0);
  });

  it('records the sanitised name mapping and de-collides source names across bindings', async () => {
    const s = new FakeBindingStore();
    // two accounts whose first host label sanitises to the same name
    await enroll(s, lake('lh1', 'abfss://c@My_Store.dfs.core.windows.net/a'), 'create');
    await enroll(s, lake('lh2', 'abfss://c@My-Store.dfs.core.windows.net/a'), 'create');
    const docs = await s.listByTenant(T);
    const names = docs.map((d) => d.purviewSourceName).sort();
    expect(new Set(names).size, 'two bindings share one Purview source name').toBe(2);
    expect(names.filter((n) => n === 'my-store').length, 'the first binding keeps the plain name').toBe(1);
    expect(names.filter((n) => /^my-store-[0-9a-f]{6}$/.test(n)).length, 'the second gets the stable suffix').toBe(1);
    for (const d of docs) expect(Object.values(d.nameMap)).toContain(d.purviewSourceName);
  });
});

describe('locateSource', () => {
  it('abfss folds container into scope and the account into the key', () => {
    expect(locateSource('url', 'abfss://bronze@Acct1.dfs.core.windows.net/ws/lh', 'adls', {}))
      .toEqual({ key: ACCT, scope: 'bronze/ws/lh', label: 'acct1' });
  });
  it('an ARM id is its own key, lower-cased', () => {
    expect(locateSource('arm-id', '/subscriptions/S/resourceGroups/R/providers/X/y/Name', 'adx', {})?.key)
      .toBe('/subscriptions/s/resourcegroups/r/providers/x/y/name');
  });
  it('a name with no platform source is not locatable', () => {
    expect(locateSource('name-or-path', 'db', 'adx', {})).toBeNull();
  });
});

describe('reconcileBinding (read-only port)', () => {
  const binding = async (): Promise<GovernanceBinding> => {
    const s = new FakeBindingStore();
    const r = await enroll(s, lake('lh1', 'abfss://c@acct1.dfs.core.windows.net/a'), 'create');
    if (r.outcome !== 'enrolled') throw new Error(r.outcome);
    return r.binding;
  };
  const port = (o: Awaited<ReturnType<PurviewReadPort['observeSource']>>): PurviewReadPort => ({ observeSource: async () => o });

  it('a never-registered source is pending and plans register-source + create-scan', async () => {
    const b = await binding();
    const p = await reconcileBinding(b, port({ reachable: true, sourceExists: false, scanNames: [] }), () => 'T');
    expect(p.phase).toBe('pending');
    expect(p.actions.map((a) => a.kind)).toEqual(['register-source', 'create-scan']);
    expect(p.observed.lastReconciled).toBe('T');
  });

  it('source and scan present is in-sync with no actions', async () => {
    const b = await binding();
    const p = await reconcileBinding(b, port({ reachable: true, sourceExists: true, scanNames: [scanNameFor(b, 'ws1')] }));
    expect(p.phase).toBe('in-sync');
    expect(p.actions).toEqual([]);
    expect(p.drift).toBe('none');
  });

  it('a source deleted out-of-band after being observed is drifted: missing-source, re-register planned', async () => {
    const b = { ...(await binding()), observed: { sourceExists: true, scanExists: true, permissionsOk: null, computePaused: null } };
    const p = await reconcileBinding(b, port({ reachable: true, sourceExists: false, scanNames: [] }));
    expect(p.phase).toBe('drifted');
    expect(p.drift).toBe('missing-source');
    expect(p.actions[0]).toMatchObject({ kind: 'register-source', sourceName: b.purviewSourceName });
  });

  it('a missing scan is drifted: missing-scan, only create-scan planned', async () => {
    const b = { ...(await binding()), observed: { sourceExists: true, scanExists: true, permissionsOk: null, computePaused: null } };
    const p = await reconcileBinding(b, port({ reachable: true, sourceExists: true, scanNames: [] }));
    expect(p.drift).toBe('missing-scan');
    expect(p.actions.map((a) => a.kind)).toEqual(['create-scan']);
  });

  it('an unreachable account is unknown with a network error and NO actions (never in-sync)', async () => {
    const b = await binding();
    const p = await reconcileBinding(b, port({ reachable: false, reason: 'ENOTFOUND purview' }));
    expect(p.phase).toBe('unknown');
    expect(p.actions).toEqual([]);
    expect(p.error?.class).toBe('network');
    expect(p.error?.detail).toBe('ENOTFOUND purview');
    expect(p.observed.sourceExists).toBeNull();
  });

  it('a retired binding plans nothing and never calls Purview', async () => {
    const b = { ...(await binding()), desired: { ...(await binding()).desired, register: false } };
    let called = false;
    const p = await reconcileBinding(b, { observeSource: async () => { called = true; return { reachable: true, sourceExists: true, scanNames: [] }; } });
    expect(p.phase).toBe('retired');
    expect(called).toBe(false);
  });

  it('binding id is stable for the tenant+source and differs across tenants', () => {
    expect(bindingId('a', ACCT)).toBe(bindingId('a', ACCT.toUpperCase()));
    expect(bindingId('a', ACCT)).not.toBe(bindingId('b', ACCT));
  });
});
