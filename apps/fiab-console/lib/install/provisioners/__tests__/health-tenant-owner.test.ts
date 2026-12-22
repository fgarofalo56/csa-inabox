/**
 * A health tenant belongs to one Loom item: the console binds to, and destroys,
 * only on an owner match. The fake control plane below records owners the way
 * loom-health-cp does; `old` makes it behave like one that predates the field.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/azure/cosmos-client', () => ({ itemsContainer: vi.fn() }));
vi.mock('@azure/identity', () => ({
  DefaultAzureCredential: class {},
  ManagedIdentityCredential: class {},
  ChainedTokenCredential: class {},
}));
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class {} }));
vi.mock('@/app/api/health/tenants/_lib/tenant-admin-gate', () => ({ enforceHealthTenantAdmin: vi.fn(async () => null) }));

import { itemsContainer } from '@/lib/azure/cosmos-client';
import {
  destroyHealthTenantForItem,
  destroyHealthTenantsForWorkspace,
  ensureHealthTenant,
  type EnsureDeps,
  type HealthBinding,
} from '../health-tenant';
import { CpError, type CpTenant } from '@/app/api/health/tenants/_lib/cp-client';

const A = 'aaaaaaaa-0000-0000-0000-000000000000';
const B = 'bbbbbbbb-0000-0000-0000-000000000000';
const SESSION = { claims: { oid: 'o' } } as any;

function world(opts: { old?: boolean; tenants?: Record<string, Partial<CpTenant>>; items?: Record<string, string> } = {}) {
  const tenants: Record<string, CpTenant> = {};
  for (const [id, t] of Object.entries(opts.tenants ?? {})) {
    tenants[id] = { id, displayName: 'Mercy', stampId: 's1', status: 'active', quotas: { maxRequestsPerMinute: 1, maxStorageGiB: 1 }, ...t };
  }
  /** item id -> tenant id recorded on it. */
  const items: Record<string, string> = { ...(opts.items ?? {}) };
  const destroys: Array<Record<string, unknown>> = [];
  const claims: string[] = [];
  const unknownOwner = () => new CpError(400, 'bad_request', 'body: Unrecognized key: "ownerItemId"');
  const cp = {
    listStamps: async () => [{ id: 's1', status: 'healthy' }],
    getTenant: async (id: string) => (tenants[id] ? { ...tenants[id] } : null),
    createTenant: async (b: any) => {
      if (opts.old && 'ownerItemId' in b) throw unknownOwner();
      tenants[b.id] = { ...b, status: 'creating' };
      return tenants[b.id];
    },
    claimTenantOwner: async (id: string, b: { itemId: string }) => {
      if (opts.old) throw new CpError(404, 'not_found', 'route');
      if (tenants[id]!.ownerItemId && tenants[id]!.ownerItemId !== b.itemId) throw new CpError(409, 'conflict', 'owned');
      claims.push(`${id}:${b.itemId}`);
      tenants[id]!.ownerItemId = b.itemId;
      return tenants[id];
    },
    submitJob: async (b: any) => {
      if (b.kind === 'tenant.destroy') {
        if (opts.old && 'ownerItemId' in b.input) throw unknownOwner();
        destroys.push({ tenant: b.subjectId, ...b.input });
      }
      return { id: 'job-1', kind: b.kind, subjectId: b.subjectId, state: 'queued', receipts: [], updatedAt: 'x' };
    },
    retryJob: async () => { throw new Error('unused'); },
    getJob: async () => { throw new Error('unused'); },
  } as any;
  const holders = async (tenantId: string) => Object.keys(items).filter((i) => items[i] === tenantId);
  const persisted: Record<string, HealthBinding> = {};
  const deps = (itemId: string): EnsureDeps => ({
    cp,
    readConfig: () => ({ baseUrl: 'https://cp', audience: 'api://cp' }),
    now: () => new Date('2026-12-22T00:00:00Z'),
    defaultStampId: undefined,
    persist: async (b) => { persisted[itemId] = b; items[itemId] = b.tenantId; return true; },
    holders,
  });
  const open = (itemId: string, displayName = 'Mercy', binding?: HealthBinding) =>
    ensureHealthTenant({ itemId, workspaceId: 'ws', displayName, state: binding ? { healthTenant: binding } : {} }, deps(itemId));
  const item = (id: string, tenantId: string) => ({ id, itemType: 'health-tenant', displayName: id, state: { healthTenant: { tenantId, stampId: 's1' } } });
  const destroy = (id: string, tenantId: string, jobs: any = cp) => destroyHealthTenantForItem(item(id, tenantId) as any, SESSION, jobs, { holders });
  return { cp, tenants, items, persisted, destroys, claims, open, destroy, item, holders };
}

const bound = (tenantId: string): HealthBinding => ({
  tenantId, sourceName: 'Mercy', tenantIdSanitized: false, stampId: 's1', status: 'bound', resources: [],
});

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

describe('binding', () => {
  it('two items with one display name each get their own tenant', async () => {
    const w = world();
    await w.open(A);
    await w.open(B);
    // Fails if the second item adopts by name: both would read 'mercy' and only one tenant would exist.
    expect(w.persisted[A]!.tenantId).toBe('mercy');
    expect(w.persisted[B]!.tenantId).toBe('mercy-bbbbbb');
    expect(w.tenants['mercy']!.ownerItemId).toBe(A);
    expect(w.tenants['mercy-bbbbbb']!.ownerItemId).toBe(B);
  });

  it('a lost state write is recovered by owner, even after a rename of the tenant', async () => {
    const w = world({ tenants: { mercy: { ownerItemId: A, displayName: 'Older name' } } });
    await w.open(A);
    expect(w.persisted[A]!.tenantId).toBe('mercy');
    expect(Object.keys(w.tenants)).toEqual(['mercy']);
  });

  it('a same-name tenant with NO recorded owner is not adopted', async () => {
    const w = world({ tenants: { mercy: {} } });
    await w.open(B);
    // Fails if an unowned record is treated as adoptable.
    expect(w.persisted[B]!.tenantId).toBe('mercy-bbbbbb');
    expect(w.claims).toEqual([]);
  });

  it('refuses when the suffixed id is also held by another item', async () => {
    const w = world({ tenants: { mercy: { ownerItemId: A }, 'mercy-bbbbbb': { ownerItemId: A } } });
    const o = await w.open(B);
    expect(o.phase === 'failed' && o.code).toBe('slug_conflict');
    expect(w.persisted[B]).toBeUndefined();
  });

  it('an item bound to another item\'s tenant is moved to its own', async () => {
    const w = world({ tenants: { mercy: { ownerItemId: A } } });
    await w.open(B, 'Mercy', bound('mercy'));
    // Fails if the stored binding is trusted over the recorded owner.
    expect(w.persisted[B]!.tenantId).toBe('mercy-bbbbbb');
    expect(w.tenants['mercy']!.ownerItemId).toBe(A);
  });
});

describe('owner backfill', () => {
  it('records the sole holder of an unowned tenant', async () => {
    const w = world({ tenants: { mercy: {} }, items: { [A]: 'mercy' } });
    await w.open(A, 'Mercy', bound('mercy'));
    expect(w.claims).toEqual([`mercy:${A}`]);
  });

  it('records no owner when two items hold the tenant, and says which', async () => {
    const w = world({ tenants: { mercy: {} }, items: { [A]: 'mercy', [B]: 'mercy' } });
    const o = await w.open(A, 'Mercy', bound('mercy'));
    // Fails if the holder check is skipped: a claim for A would be recorded.
    expect(w.claims).toEqual([]);
    expect(w.persisted[A]!.sharedWithItemIds).toEqual([B]);
    expect(o.steps.join(' ')).toContain(B);
  });
});

describe('destroy', () => {
  it('destroys an owned tenant and names the item', async () => {
    const w = world({ tenants: { mercy: { ownerItemId: A } }, items: { [A]: 'mercy' } });
    expect(await w.destroy(A, 'mercy')).toEqual({ ok: true, destroyJobId: 'job-1' });
    expect(w.destroys).toEqual([{ tenant: 'mercy', confirmTenantId: 'mercy', ownerItemId: A }]);
  });

  it('never submits a destroy for a tenant another item owns', async () => {
    const w = world({ tenants: { mercy: { ownerItemId: A } } });
    expect(await w.destroy(B, 'mercy')).toEqual({ ok: true, tenantKept: 'other-owner' });
    expect(w.destroys).toEqual([]);
  });

  it('destroys an unowned (legacy) tenant held by one item', async () => {
    const w = world({ tenants: { mercy: {} }, items: { [A]: 'mercy' } });
    await w.destroy(A, 'mercy');
    expect(w.destroys).toEqual([{ tenant: 'mercy', confirmTenantId: 'mercy', ownerItemId: A }]);
  });

  it('keeps an unowned tenant another item still holds, and a workspace delete of both destroys it once', async () => {
    const w = world({ tenants: { mercy: {} }, items: { [A]: 'mercy', [B]: 'mercy' } });
    expect(await w.destroy(A, 'mercy')).toEqual({ ok: true, tenantKept: 'shared' });
    expect(w.destroys).toEqual([]);
    // The workspace helper uses the default holder read, so answer it from the same world.
    vi.mocked(itemsContainer).mockResolvedValue({
      items: {
        query: (q: any) => ({ fetchAll: async () => ({ resources: (await w.holders(q.parameters[0].value)).map((id) => ({ id })) }) }),
      },
    } as any);
    const r = await destroyHealthTenantsForWorkspace([w.item(A, 'mercy'), w.item(B, 'mercy')] as any, SESSION, w.cp);
    // Fails if handled items are not excluded: both keep the tenant and nothing is destroyed.
    expect(r.ok).toBe(true);
    expect(w.destroys).toHaveLength(1);
    expect(w.destroys[0]!.ownerItemId).toBe(B);
  });

  it('a destroy after a failed read still carries the item id, so the control plane can refuse', async () => {
    const w = world({ tenants: { mercy: { ownerItemId: A } }, items: {} });
    await w.destroy(B, 'mercy', { ...w.cp, getTenant: async () => { throw new CpError(0, 'unreachable', 'x'); } });
    expect(w.destroys).toEqual([{ tenant: 'mercy', confirmTenantId: 'mercy', ownerItemId: B }]);
  });
});

describe('new console against a control plane without owners', () => {
  it('still creates, and a second same-name item still gets its own tenant', async () => {
    const w = world({ old: true });
    await w.open(A);
    await w.open(B);
    expect(w.persisted[A]!.tenantId).toBe('mercy');
    expect(w.persisted[B]!.tenantId).toBe('mercy-bbbbbb');
    expect(w.tenants['mercy']!.ownerItemId).toBeUndefined();
  });

  it('still destroys when the record could be read', async () => {
    const w = world({ old: true, tenants: { mercy: {} }, items: { [A]: 'mercy' } });
    expect((await w.destroy(A, 'mercy')).ok).toBe(true);
    expect(w.destroys).toEqual([{ tenant: 'mercy', confirmTenantId: 'mercy' }]);
  });

  it('does not destroy when the record could not be read and the owner id was rejected', async () => {
    const w = world({ old: true, tenants: { mercy: {} }, items: { [A]: 'mercy' } });
    const r = await w.destroy(A, 'mercy', { ...w.cp, getTenant: async () => { throw new CpError(0, 'unreachable', 'x'); } });
    // Fails if the id is dropped without having read the record.
    expect(r.ok).toBe(false);
    expect(w.destroys).toEqual([]);
  });
});
