/**
 * #5942 - a permanent single-item delete must destroy a health tenant first and
 * fail closed; a soft delete must not destroy it.
 *
 * The REAL helper, the REAL health.tenant-admin gate and the REAL route handlers
 * run; Cosmos, the control plane, access resolution and Azure teardowns are
 * faked. Every side effect lands in one ordered `log`, so "nothing was deleted"
 * and "destroy came first" are read off the same list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  log: [] as string[],
  grants: [] as any[],
  doc: undefined as any,
  submit: undefined as undefined | ((req: any) => Promise<any>),
  readError: undefined as any,
}));

const session = { claims: { oid: 'owner-1', tid: 'tid-1', upn: 'o@x.y', groups: [] }, exp: 4102444800 };

vi.mock('@/lib/auth/session', () => ({
  getSession: () => session,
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
    items: {
      query: (q: any) => ({
        fetchAll: async () => ({ resources: q.query.includes('sqlEndpointFor') || !h.doc ? [] : [h.doc] }),
      }),
    },
    item: (id: string) => ({
      read: async () => {
        if (h.readError) throw h.readError;
        return { resource: h.doc?.id === id ? h.doc : undefined };
      },
      delete: async () => { h.log.push(`delete-item:${id}`); },
      replace: async (next: any) => { h.log.push(`replace-item:${id}`); return { resource: next }; },
    }),
  }),
  workspacesContainer: async () => ({ item: () => ({ read: async () => ({ resource: undefined }) }) }),
  auditLogContainer: async () => ({}),
}));
vi.mock('@/app/api/health/tenants/_lib/cp-client', async (orig) => {
  const real = await orig<typeof import('@/app/api/health/tenants/_lib/cp-client')>();
  return {
    ...real,
    cp: { ...real.cp, submitJob: async (req: any) => { h.log.push(`destroy:${req.subjectId}`); return h.submit!(req); } },
  };
});

const access = { workspace: { id: 'wsA' }, via: 'owner', role: 'Admin', canWrite: true };
vi.mock('@/lib/auth/workspace-access', () => ({
  resolveWorkspaceAccessByOid: async () => access,
  ambientAccessOptsFor: async () => ({}),
}));
vi.mock('@/lib/auth/workspace-guard', () => ({
  authorizeItemWorkspace: async () => null,
  authorizeWorkspace: async () => null,
}));
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: async () => ({ item: h.doc, canWrite: true, via: 'owner' }),
}));
vi.mock('@/lib/azure/item-teardown-registry', () => ({
  teardownForItemDelete: async () => { h.log.push('teardown'); return { orphans: [] }; },
}));
vi.mock('@/lib/azure/adf-client', () => ({
  getPipeline: vi.fn(), upsertPipeline: vi.fn(), adfConfigGate: () => null,
  deletePipeline: async () => { h.log.push('teardown-adf'); },
}));
// Which item owns a pipeline is in lib/api/__tests__/shared-object-use-rules.test.ts.
vi.mock('@/lib/api/adf-definition-access', async (orig) => ({ ...(await orig<object>()), deleteAdfObject: async (_s: unknown, _k: string, _n: string, remove: () => Promise<unknown>) => { await remove(); return null; } }));
vi.mock('@/lib/azure/loom-search', () => ({ upsertLoomDoc: vi.fn(), deleteLoomDoc: vi.fn(), docForItem: vi.fn() }));
vi.mock('@/lib/azure/governance-catalog-index', () => ({
  upsertGovernanceItem: vi.fn(), deleteGovernanceItem: vi.fn(),
  docForGovernanceItem: vi.fn(), isCatalogDataType: () => false,
}));
vi.mock('@/lib/azure/purview-autoonboard', () => ({ autoOnboardToPurview: vi.fn(), offboardFromPurview: vi.fn() }));
vi.mock('@/lib/azure/governance-hooks', () => ({ governanceOnItemChange: vi.fn() }));
vi.mock('@/lib/thread/thread-edges', () => ({ reconcileThreadEdgesOnDelete: vi.fn(), restoreThreadEdgesForItem: vi.fn() }));
vi.mock('@/lib/events/webhook-emitter', () => ({ emitLoomEvent: vi.fn() }));

import { CpError, CpNotConfiguredError } from '@/app/api/health/tenants/_lib/cp-client';
import { DELETE as genericDelete } from '../../[type]/[id]/route';
import { DELETE as cosmosDelete } from '../../../cosmos-items/[type]/[id]/route';
import { DELETE as purgeRoute } from '../../../onelake/recycle/route';
import { DELETE as airflow } from '../../airflow-job/[id]/route';
import { DELETE as pipeline } from '../../data-pipeline/[id]/route';
import { DELETE as dataflow } from '../../dataflow/[id]/route';
import { DELETE as schemaSet } from '../../event-schema-set/[id]/route';
import { DELETE as mirrorDb } from '../../mirrored-database/[id]/route';
import { DELETE as mirrorDbx } from '../../mirrored-databricks/[id]/route';
import { DELETE as mountedAdf } from '../../mounted-adf/[id]/route';
import { DELETE as notebook } from '../../notebook/[id]/route';
import { purgeRecycledItem, softDeleteOwnedItem } from '../item-crud';
import { HealthTenantPurgeRefused } from '../health-tenant-purge';

const healthDoc = (recycled = false) => ({
  id: 'ht-1', workspaceId: 'wsA', itemType: 'health-tenant', displayName: 'Clinic',
  state: {
    healthTenant: { tenantId: 'clinic-1', stampId: 's1', status: 'bound', resources: [] },
    adfPipelineName: 'p1',
    ...(recycled ? { _recycled: { deletedAt: '2026-01-01T00:00:00Z' } } : {}),
  },
});
const otherDoc = (recycled = false) => ({
  id: 'ht-1', workspaceId: 'wsA', itemType: 'notebook', displayName: 'NB',
  state: { adfPipelineName: 'p1', ...(recycled ? { _recycled: { deletedAt: '2026-01-01T00:00:00Z' } } : {}) },
});

const req = () => {
  const url = 'http://t/api/x?workspaceId=wsA&itemId=ht-1';
  return { url, nextUrl: new URL(url), headers: new Headers() } as any;
};
async function call(handler: any, type = 'health-tenant') {
  const r = await handler(req(), { params: Promise.resolve({ type, id: 'ht-1' }) });
  return { status: r.status as number, body: await r.json() };
}

/** [name, handler, needs a recycled doc] - every permanent single-item delete path. */
const PATHS: Array<[string, any, boolean]> = [
  ['items/[type]/[id]', genericDelete, false],
  ['cosmos-items/[type]/[id]', cosmosDelete, false],
  ['recycle-bin purge', purgeRoute, true],
  ['items/airflow-job/[id]', airflow, false],
  ['items/data-pipeline/[id]', pipeline, false],
  ['items/dataflow/[id]', dataflow, false],
  ['items/event-schema-set/[id]', schemaSet, false],
  ['items/mirrored-database/[id]', mirrorDb, false],
  ['items/mirrored-databricks/[id]', mirrorDbx, false],
  ['items/mounted-adf/[id]', mountedAdf, false],
  ['items/notebook/[id]', notebook, false],
];

const grant = [{ capabilityId: 'health.tenant-admin', principalId: 'owner-1', role: 'Contributor', tenantId: 'tid-1' }];

const REFUSALS: Array<[string, () => void, number, RegExp]> = [
  ['capability denied', () => { h.grants = []; }, 403, /Health Tenant Admin/],
  ['control plane not configured', () => { h.submit = async () => { throw new CpNotConfiguredError(['LOOM_HEALTH_CP_URL']); }; }, 503, /LOOM_HEALTH_CP_URL/],
  ['control plane refuses', () => { h.submit = async () => { throw new CpError(409, 'busy', 'tenant is busy'); }; }, 502, /busy: tenant is busy/],
];

beforeEach(() => {
  h.log = []; h.grants = grant; h.readError = undefined;
  h.submit = async (r) => ({ id: `job-${r.subjectId}`, state: 'queued' });
});
afterEach(() => vi.clearAllMocks());

describe.each(PATHS)('%s with a health-tenant item (#5942)', (_name, handler, recycled) => {
  it.each(REFUSALS)('%s: deletes and tears down nothing', async (_r, arrange, status, reason) => {
    h.doc = healthDoc(recycled);
    arrange();
    const out = await call(handler);
    // Breaks if the path skips the gate or ignores its refusal: status 200 and a delete-item entry.
    expect(out.status).toBe(status);
    expect(out.body.ok).toBe(false);
    expect(JSON.stringify(out.body)).toMatch(reason);
    expect(h.log.filter((e) => !e.startsWith('destroy:'))).toEqual([]);
  });

  it('success: the destroy is submitted before any teardown or delete', async () => {
    h.doc = healthDoc(recycled);
    const out = await call(handler);
    expect(out.status).toBe(200);
    // Breaks if the gate sits below a teardown or the delete: log[0] is that call instead.
    expect(h.log[0]).toBe('destroy:clinic-1');
    expect(h.log).toContain('delete-item:ht-1');
  });

  it('another item type: deletes with no grant and no destroy', async () => {
    h.doc = otherDoc(recycled);
    h.grants = [];
    const out = await call(handler, 'notebook');
    // Breaks if the capability check runs for every item type: 403.
    expect(out.status).toBe(200);
    expect(h.log).toContain('delete-item:ht-1');
    expect(h.log.some((e) => e.startsWith('destroy:'))).toBe(false);
  });
});

describe('a delete by id when the document cannot be read (#5942)', () => {
  it('a non-404 read failure deletes nothing', async () => {
    h.doc = healthDoc();
    h.readError = Object.assign(new Error('throttled'), { code: 429 });
    const out = await call(notebook);
    // Breaks if the read error is swallowed: 200 and delete-item:ht-1.
    expect(out.status).toBe(500);
    expect(h.log).toEqual([]);
  });
});

describe('recycle bin (#5942)', () => {
  it('soft delete keeps the tenant: the item is recycled and no destroy is submitted', async () => {
    // The caller HOLDS the grant, so a destroy issued here would reach the control plane.
    h.doc = healthDoc();
    const out = await softDeleteOwnedItem('ht-1', 'health-tenant', 'owner-1', 'o@x.y');
    // Breaks if the soft delete destroys (destroy:clinic-1 in the log) or is refused (null).
    expect(out?.id).toBe('ht-1');
    expect(h.log).toEqual(['replace-item:ht-1']);
  });

  it('purge with no session keeps a bound health tenant and logs why', async () => {
    h.doc = healthDoc(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Breaks if a sessionless purge deletes (resolves true) or invents a session (destroy entry).
    await expect(purgeRecycledItem('ht-1', 'owner-1')).rejects.toBeInstanceOf(HealthTenantPurgeRefused);
    expect(h.log).toEqual([]);
    expect(warn.mock.calls[0][0]).toContain('kept recycled item ht-1');
    warn.mockRestore();
  });

  it('purge with no session still removes a health-tenant item that never got a tenant', async () => {
    h.doc = { ...healthDoc(true), state: { _recycled: { deletedAt: 'x' } } };
    // Breaks if every sessionless health-tenant purge is refused: rejects.
    await expect(purgeRecycledItem('ht-1', 'owner-1')).resolves.toBe(true);
    expect(h.log).toEqual(['delete-item:ht-1']);
  });
});
