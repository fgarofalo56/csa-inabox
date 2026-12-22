/**
 * #5942 - deleting a workspace must destroy its health tenants first, fail closed.
 *
 * Covers DELETE /api/workspaces/[id], POST /api/workspaces/bulk-delete and
 * DELETE /api/admin/workspaces/[id]. The REAL helper and the REAL
 * health.tenant-admin gate run; Cosmos, the control plane, access resolution and
 * the Azure teardowns are faked. Every side effect lands in one ordered `log`, so
 * "nothing was deleted" and "destroy came first" are both read off the same list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  log: [] as string[],
  grants: [] as any[],
  children: {} as Record<string, any[]>,
  submit: undefined as undefined | ((req: any) => Promise<{ id: string }>),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'owner-1', tid: 'tid-1', upn: 'o@x.y', groups: [] }, exp: Date.now() / 1000 + 3600 }),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
vi.mock('@azure/identity', () => ({
  DefaultAzureCredential: class {},
  ManagedIdentityCredential: class {},
  ChainedTokenCredential: class {},
}));
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class {} }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  featurePermissionsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: h.grants }) }) },
  }),
  itemsContainer: async () => ({
    items: { query: (_q: any, o: any) => ({ fetchAll: async () => ({ resources: h.children[o.partitionKey] ?? [] }) }) },
    item: (id: string) => ({ delete: async () => { h.log.push(`delete-item:${id}`); } }),
  }),
  workspacesContainer: async () => ({
    item: (id: string) => ({ delete: async () => { h.log.push(`delete-ws:${id}`); } }),
  }),
}));
vi.mock('@/app/api/health/tenants/_lib/cp-client', async (orig) => {
  const real = await orig<typeof import('@/app/api/health/tenants/_lib/cp-client')>();
  return {
    ...real,
    cp: {
      ...real.cp,
      submitJob: async (req: any) => { h.log.push(`destroy:${req.subjectId}`); return h.submit!(req); },
    },
  };
});

const ws = (id: string) => ({ id, tenantId: 'owner-1', tid: 'tid-1', name: id, createdBy: 'owner-1' });
vi.mock('@/lib/auth/workspace-access', () => ({
  resolveWorkspaceAccessByOid: async (_oid: string, id: string) => ({ workspace: ws(id), via: 'owner', role: 'Admin' }),
}));
vi.mock('@/lib/auth/workspace-guard', () => ({
  resolveAdminWorkspace: async (id: string) => ({ session: { claims: { oid: 'owner-1', tid: 'tid-1' } }, ws: ws(id) }),
}));
vi.mock('@/lib/auth/feature-gate', () => ({ isTenantAdmin: () => true, requireTenantAdmin: () => null }));
vi.mock('@/lib/azure/loom-search', () => ({ upsertLoomDoc: vi.fn(), deleteLoomDoc: vi.fn(), docForWorkspace: vi.fn() }));
vi.mock('@/lib/azure/lineage-gc', () => ({ cleanupWorkspaceMetadata: vi.fn() }));
vi.mock('@/lib/azure/item-teardown-registry', () => ({ cascadeSharedCheck: () => () => false }));
vi.mock('@/lib/azure/resource-teardown', () => ({
  teardownWorkspaceBackends: async () => { h.log.push('teardown-backends'); return []; },
  teardownWorkspaceSharedHubs: async () => { h.log.push('teardown-hubs'); return []; },
}));
vi.mock('@/lib/azure/shared-kql-db-teardown', () => ({ teardownWorkspaceSharedKqlDb: async () => [] }));
vi.mock('@/lib/azure/workspace-bindings', () => ({
  teardownWorkspaceBindings: async () => { h.log.push('teardown-bindings'); return []; },
}));
vi.mock('@/lib/azure/workspace-identity-client', () => ({
  cascadeDeleteWorkspaceIdentity: async () => { h.log.push('teardown-identity'); return { status: 'deleted' }; },
  workspaceIdentityProvisioningEnabled: () => true,
}));
vi.mock('@/lib/azure/fabric-client', () => ({ assignWorkspaceToCapacity: vi.fn(), FabricError: class extends Error {} }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn() }));

import { CpError, CpNotConfiguredError } from '@/app/api/health/tenants/_lib/cp-client';
import { DELETE as ownerDelete } from '../[id]/route';
import { POST as bulkDelete } from '../bulk-delete/route';
import { DELETE as adminDelete } from '../../admin/workspaces/[id]/route';

const tenant = (n: number) => ({
  id: `ht-${n}`, itemType: 'health-tenant', displayName: `Clinic ${n}`,
  state: { healthTenant: { tenantId: `clinic-${n}`, stampId: 's1', status: 'bound', resources: [] } },
});
// The non-health child comes FIRST, so a destroy issued inside the delete loop would land after its delete.
const other = { id: 'nb-1', itemType: 'notebook', displayName: 'NB', state: {} };

const grant = [{ capabilityId: 'health.tenant-admin', principalId: 'owner-1', role: 'Contributor', tenantId: 'tid-1' }];

async function viaOwner(cascade: boolean) {
  const qs = cascade ? '?cascade=true' : '';
  const req = { nextUrl: new URL(`http://t/api/workspaces/wsA${qs}`) } as any;
  const r = await (ownerDelete as any)(req, { params: Promise.resolve({ id: 'wsA' }) });
  return { status: r.status, body: await r.json() };
}
async function viaAdmin() {
  const r = await adminDelete({} as any, { params: Promise.resolve({ id: 'wsA' }) });
  return { status: r.status, body: await r.json() };
}
async function viaBulk(ids: string[], cascade: boolean) {
  const req = { json: async () => ({ ids, cascade }), nextUrl: new URL('http://t/api/workspaces/bulk-delete'), method: 'POST', headers: new Headers() } as any;
  const r = await (bulkDelete as any)(req, { params: Promise.resolve({}) });
  return { status: r.status, body: await r.json() };
}

/** Each single-workspace route, both cascade modes. */
const SINGLE: Array<[string, () => Promise<{ status: number; body: any }>]> = [
  ['owner DELETE', () => viaOwner(false)],
  ['owner DELETE cascade', () => viaOwner(true)],
  ['admin DELETE', viaAdmin],
];

beforeEach(() => {
  h.log = []; h.grants = grant; h.children = { wsA: [other, tenant(1)] };
  h.submit = async (req) => ({ id: `job-${req.subjectId}` });
});
afterEach(() => vi.clearAllMocks());

const REFUSALS: Array<[string, () => void, number, RegExp]> = [
  ['capability denied', () => { h.grants = []; }, 403, /Health Tenant Admin/],
  ['control plane not configured', () => { h.submit = async () => { throw new CpNotConfiguredError(['LOOM_HEALTH_CP_URL']); }; }, 503, /LOOM_HEALTH_CP_URL/],
  ['control plane refuses', () => { h.submit = async () => { throw new CpError(409, 'busy', 'tenant is busy'); }; }, 502, /busy: tenant is busy/],
];

describe.each(SINGLE)('%s with a health-tenant child (#5942)', (_name, call) => {
  it.each(REFUSALS)('%s: deletes and tears down nothing and names the item', async (_r, arrange, status, reason) => {
    arrange();
    const out = await call();
    // Breaks if the route ignores the outcome: status 200 and delete-item/delete-ws entries.
    expect(out.status).toBe(status);
    expect(out.body.ok).toBe(false);
    expect(out.body.error).toMatch(/Nothing in this workspace was deleted/);
    expect(out.body.error).toContain('"Clinic 1" (item ht-1)');
    expect(out.body.error).toMatch(reason);
    expect(h.log.filter((e) => !e.startsWith('destroy:'))).toEqual([]);
  });

  it('success: destroy is submitted before any teardown or delete, and the job id is returned', async () => {
    const out = await call();
    expect(out.status).toBe(200);
    // Breaks if the destroy moves below the teardowns or the delete loop: log[0] is something else.
    expect(h.log[0]).toBe('destroy:clinic-1');
    expect(h.log).toContain('delete-item:ht-1');
    expect(h.log).toContain('delete-ws:wsA');
    expect(out.body.destroyJobs).toEqual([{ itemId: 'ht-1', destroyJobId: 'job-clinic-1' }]);
  });

  it('no health-tenant child: deletes as before, with no grant needed and no destroyJobs', async () => {
    h.children = { wsA: [other] };
    h.grants = [];
    const out = await call();
    // Breaks if the capability gate runs for every workspace: 403 for this ungranted caller.
    expect(out.status).toBe(200);
    expect(h.log).toContain('delete-item:nb-1');
    expect(h.log).toContain('delete-ws:wsA');
    expect(h.log.some((e) => e.startsWith('destroy:'))).toBe(false);
    expect('destroyJobs' in out.body).toBe(false);
  });

  it('a later submit fails: deletes nothing and reports the job already accepted', async () => {
    h.children = { wsA: [tenant(1), tenant(2)] };
    h.submit = async (req) => {
      if (req.subjectId === 'clinic-2') throw new CpError(500, 'boom', 'no');
      return { id: `job-${req.subjectId}` };
    };
    const out = await call();
    expect(out.status).toBe(502);
    expect(out.body.destroyJobs).toEqual([{ itemId: 'ht-1', destroyJobId: 'job-clinic-1' }]);
    expect(out.body.error).toContain('item ht-1 (job job-clinic-1)');
    expect(out.body.error).toContain('"Clinic 2" (item ht-2)');
    expect(h.log).toEqual(['destroy:clinic-1', 'destroy:clinic-2']);
  });
});

describe.each([false, true])('bulk-delete cascade=%s with health tenants (#5942)', (cascade) => {
  beforeEach(() => { h.children = { wsA: [other, tenant(1)], wsB: [{ ...other, id: 'nb-b' }] }; });

  it.each(REFUSALS)('%s: that workspace fails with the reason, the next one is still deleted', async (_r, arrange, _s, reason) => {
    arrange();
    const out = await viaBulk(['wsA', 'wsB'], cascade);
    expect(out.body.deleted).toEqual(['wsB']);
    expect(out.body.failed).toHaveLength(1);
    expect(out.body.failed[0].id).toBe('wsA');
    // The workspaces pages render `error`, so the reason has to be in it, not a bare code.
    expect(out.body.failed[0].error).toContain('"Clinic 1" (item ht-1)');
    expect(out.body.failed[0].error).toMatch(reason);
    expect(h.log).not.toContain('delete-item:nb-1');
    expect(h.log).not.toContain('delete-item:ht-1');
    expect(h.log).not.toContain('delete-ws:wsA');
    expect(h.log).toContain('delete-ws:wsB');
  });

  it('success: destroy precedes every teardown and delete; job ids are keyed by workspace', async () => {
    const out = await viaBulk(['wsA'], cascade);
    expect(out.body.deleted).toEqual(['wsA']);
    expect(h.log[0]).toBe('destroy:clinic-1');
    expect(h.log).toContain('delete-ws:wsA');
    expect(out.body.destroyJobs).toEqual({ wsA: [{ itemId: 'ht-1', destroyJobId: 'job-clinic-1' }] });
  });

  it('no health-tenant child: unchanged response and no grant needed', async () => {
    h.grants = [];
    const out = await viaBulk(['wsB'], cascade);
    expect(out.body.deleted).toEqual(['wsB']);
    expect(out.body.failed).toEqual([]);
    expect('destroyJobs' in out.body).toBe(false);
  });
});
