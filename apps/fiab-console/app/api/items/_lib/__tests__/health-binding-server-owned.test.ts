/**
 * The health-tenant binding (`state.healthTenant`) is server-owned item state.
 *
 * Every request-fed write path must leave the STORED binding exactly as the
 * server wrote it, and the server's own writer (`cosmosPersist`, reached from
 * the provisioner, the editor's ensure route and the create-time arm) must still
 * land. Assertions read the documents in the Cosmos mock, not status codes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const WS = 'ws-1';
const ID = 'ht-1';
const DOCS = new Map<string, any>();
const deleted: string[] = [];
const dkey = (id: string) => `${WS}::${id}`;

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn(() => ({ claims: { oid: 'ws-1', upn: 'alice@contoso.com', name: 'Alice' } })),
  tenantScopeId: vi.fn(() => 'ws-1'),
}));

vi.mock('@/lib/azure/cosmos-client', () => {
  const empty = () => ({
    items: { create: vi.fn(async () => ({})), query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    item: () => ({ read: async () => ({ resource: undefined }) }),
  });
  return {
    itemsContainer: vi.fn(async () => ({
      items: {
        create: async (doc: any) => {
          DOCS.set(`ws-1::${doc.id}`, structuredClone(doc));
          return { resource: structuredClone(doc) };
        },
        query: (spec: any) => ({
          fetchAll: async () => {
            const p = new Map<string, any>((spec?.parameters || []).map((x: any) => [x.name, x.value]));
            const bySql = String(spec?.query).includes('c.state.sqlEndpointFor');
            const resources = [...DOCS.values()].filter((d) =>
              bySql
                ? d.state?.sqlEndpointFor === p.get('@id')
                : (!p.has('@id') || d.id === p.get('@id')) && (!p.has('@t') || d.itemType === p.get('@t')));
            return { resources: structuredClone(resources) };
          },
        }),
      },
      item: (id: string, pk: string) => ({
        read: async () => ({ resource: structuredClone(DOCS.get(`${pk}::${id}`)) }),
        replace: async (doc: any) => {
          DOCS.set(`${doc.workspaceId}::${doc.id}`, structuredClone(doc));
          return { resource: doc };
        },
        delete: async () => {
          deleted.push(id);
          DOCS.delete(`${pk}::${id}`);
          return {};
        },
      }),
    })),
    workspacesContainer: vi.fn(async () => ({
      item: (id: string, pk: string) => ({ read: async () => ({ resource: { id, tenantId: pk === 'ws-1' ? 'ws-1' : pk } }) }),
      items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    })),
    auditLogContainer: vi.fn(async () => empty()),
    foldersContainer: vi.fn(async () => empty()),
    itemVersionsContainer: vi.fn(async () => empty()),
    webhookSubscriptionsContainer: vi.fn(async () => empty()),
  };
});

vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: vi.fn(async (_s: any, id: string) => {
    const item = DOCS.get(`ws-1::${id}`);
    return item ? { item: structuredClone(item), canWrite: true, via: 'owner' } : null;
  }),
}));
vi.mock('@/lib/auth/workspace-access', () => ({
  resolveWorkspaceAccessByOid: vi.fn(async () => ({ canWrite: true, role: 'Owner', workspace: { id: 'ws-1', tenantId: 'ws-1' } })),
  ambientAccessOptsFor: vi.fn(async () => ({})),
}));
vi.mock('@/lib/auth/feature-gate', async (orig) => ({ ...(await orig<object>()), isTenantAdmin: vi.fn(() => false) }));
vi.mock('@/app/api/health/tenants/_lib/tenant-admin-gate', () => ({
  enforceHealthTenantAdmin: vi.fn(async () => null),
  withHealthTenantAdmin: (_role: string, h: any) => async (req: any, ctx: any) =>
    h(req, { session: { claims: { oid: 'ws-1' } }, params: await ctx.params }),
}));

/** A control plane in which the tenant always exists and every job is queued. */
vi.mock('@/app/api/health/tenants/_lib/cp-client', async (orig) => ({
  ...(await orig<object>()),
  readCpConfig: vi.fn(() => ({ baseUrl: 'https://cp.example', audience: 'api://cp' })),
  cp: {
    listStamps: vi.fn(async () => [{ id: 'east-s1', status: 'healthy' }]),
    getTenant: vi.fn(async () => null),
    createTenant: vi.fn(async (b: any) => ({ ...b, status: 'creating', createdAt: '2026-10-27T11:00:00.000Z' })),
    submitJob: vi.fn(async (b: any) => ({ id: 'job-new', kind: b.kind, subjectId: b.subjectId, state: 'queued', receipts: [], updatedAt: 'x' })),
  },
}));

vi.mock('@/lib/azure/loom-search', () => ({
  upsertLoomDoc: vi.fn(async () => undefined),
  deleteLoomDoc: vi.fn(async () => undefined),
  docForItem: vi.fn(() => ({})),
}));
vi.mock('@/lib/azure/lineage-gc', () => ({ cleanupItemMetadata: vi.fn(async () => undefined) }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn(async () => undefined) }));
let VERSION_DOC: any = null;
vi.mock('@/lib/versions/item-version-store', () => ({
  recordItemVersion: vi.fn(async () => undefined),
  getItemVersion: vi.fn(async () => VERSION_DOC),
}));

import { createOwnedItem, updateOwnedItem, ServerOwnedStateError } from '../item-crud';
import { enforceHealthTenantAdmin } from '@/app/api/health/tenants/_lib/tenant-admin-gate';
import { PATCH as COSMOS_PATCH, DELETE as COSMOS_DELETE } from '@/app/api/cosmos-items/[type]/[id]/route';
import { POST as COSMOS_CREATE } from '@/app/api/cosmos-items/[type]/route';
import { PATCH as GENERIC_PATCH } from '@/app/api/items/[type]/[id]/route';
import { PUT as DEFINITION_PUT } from '@/app/api/items/[type]/[id]/definition/route';
import { POST as VERSION_RESTORE } from '@/app/api/items/[type]/[id]/versions/[versionId]/restore/route';
import { DELETE as WS_ITEM_DELETE, PATCH as WS_ITEM_PATCH } from '@/app/api/workspaces/[id]/items/[itemId]/route';
import { POST as HEALTH_ENSURE } from '@/app/api/health/tenants/[id]/route';
import { healthTenantProvisioner } from '@/lib/install/provisioners/health-tenant';
import { computeDefinitionEtag } from '@/lib/workspace/item-definition';
import { executeWorkspaceImport } from '@/lib/workspace/workspace-bundle-io';

const BINDING = {
  tenantId: 'mercy-general', sourceName: 'Mercy General', tenantIdSanitized: true,
  stampId: 'east-s1', status: 'bound', resources: [],
};
const OTHER = { ...BINDING, tenantId: 'some-other-tenant' };

const tenantDoc = (state: Record<string, unknown>) => ({
  id: ID, workspaceId: WS, itemType: 'health-tenant', displayName: 'Mercy General',
  state, createdAt: 'a', updatedAt: 'a',
});
const stored = (id = ID) => DOCS.get(dkey(id))?.state;
const req = (body?: unknown, headers: Record<string, string> = {}) =>
  ({
    json: async () => body ?? {},
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    nextUrl: { pathname: '/x', searchParams: new URLSearchParams() },
  }) as any;
const ctx = (extra: Record<string, string> = {}) =>
  ({ params: Promise.resolve({ type: 'health-tenant', id: ID, itemId: ID, ...extra }) }) as any;

beforeEach(() => {
  DOCS.clear();
  deleted.length = 0;
  DOCS.set(dkey(ID), tenantDoc({ notes: 'n', healthTenant: structuredClone(BINDING) }));
});

/** Each writer that takes `state` from a request body. */
const BODY_WRITERS: Array<[string, (state: Record<string, unknown>) => unknown]> = [
  ['PATCH /api/cosmos-items', (state) => COSMOS_PATCH(req({ state }), ctx())],
  ['PATCH /api/items', (state) => GENERIC_PATCH(req({ state }), ctx())],
  ['updateOwnedItem (per-type routes, Copilot item tools)', (state) =>
    updateOwnedItem(ID, 'health-tenant', 'ws-1', { state }).catch((e) => {
      if (!(e instanceof ServerOwnedStateError)) throw e;
    })],
  ['PUT definition', (state) => {
    const etag = computeDefinitionEtag(DOCS.get(dkey(ID)));
    return DEFINITION_PUT(req({ state }, { 'if-match': etag }), ctx());
  }],
];

describe.each(BODY_WRITERS)('%s', (_name, write) => {
  it('lands an ordinary edit that round-trips the binding (control: the writer is reached)', async () => {
    // Fails if the write path never persists, which would make the rows below vacuous.
    await write({ notes: 'edited', healthTenant: structuredClone(BINDING) });
    expect(stored().notes).toBe('edited');
    expect(stored().healthTenant).toEqual(BINDING);
  });

  it('cannot change the binding', async () => {
    // Fails if 'healthTenant' leaves SERVER_DERIVED_SCOPE_KEYS: tenantId becomes 'some-other-tenant'.
    await write({ notes: 'edited', healthTenant: OTHER });
    expect(stored().healthTenant).toEqual(BINDING);
  });

  it('cannot clear the binding with null', async () => {
    // Fails if the key is unguarded: healthTenant becomes null.
    await write({ notes: 'edited', healthTenant: null });
    expect(stored().healthTenant).toEqual(BINDING);
  });

  it('cannot remove the binding by omitting it', async () => {
    // Fails if the carry does not cover the key: healthTenant is undefined after the edit.
    await write({ notes: 'edited' });
    expect(stored().notes).toBe('edited');
    expect(stored().healthTenant).toEqual(BINDING);
  });

  it('cannot introduce a binding on an unbound item', async () => {
    DOCS.set(dkey(ID), tenantDoc({ notes: 'n' }));
    await write({ notes: 'edited', healthTenant: OTHER });
    // Fails if introduction is allowed: healthTenant is OTHER.
    expect(stored().healthTenant).toBeUndefined();
  });
});

describe('writers that select or move state', () => {
  it('version restore keeps the live binding over the snapshot one, and over a snapshot without one', async () => {
    for (const snapshot of [{ notes: 'old', healthTenant: OTHER }, { notes: 'older' }]) {
      VERSION_DOC = { id: 'v1', content: { displayName: 'Mercy General', state: snapshot } };
      await VERSION_RESTORE(req(), ctx({ versionId: 'v1' }));
      // Fails if the restore writes the snapshot state verbatim (notes proves it ran).
      expect(stored().notes).toBe(snapshot.notes);
      expect(stored().healthTenant).toEqual(BINDING);
    }
  });

  it('bundle import overwrite keeps the target binding', async () => {
    await executeWorkspaceImport(
      { foldersToCreate: [], items: [{ action: 'overwrite', existingId: ID, overwrite: {
        displayName: 'Mercy General', state: { notes: 'imported', healthTenant: OTHER }, updatedAt: 'b', folderId: null,
      } }] } as any,
      { id: WS, tenantId: 'ws-1' } as any,
    );
    // Fails if the overwrite arm writes the bundle state verbatim.
    expect(stored().notes).toBe('imported');
    expect(stored().healthTenant).toEqual(BINDING);
  });

  it('bundle import create (and clone) drops the source binding', async () => {
    await executeWorkspaceImport(
      { foldersToCreate: [], items: [{ action: 'create', doc: { ...tenantDoc({ notes: 'copied', healthTenant: BINDING }), id: 'ht-copy' } }] } as any,
      { id: WS, tenantId: 'ws-1' } as any,
    );
    // Fails if 'healthTenant' leaves CREATE_CLEARED_STATE_KEYS.
    expect(stored('ht-copy').notes).toBe('copied');
    expect(stored('ht-copy').healthTenant).toBeUndefined();
  });

  it('move/rename through the workspace item PATCH ignores any state in the body', async () => {
    await WS_ITEM_PATCH(req({ displayName: 'Renamed', state: { healthTenant: OTHER } }), ctx({ id: WS }));
    expect(DOCS.get(dkey(ID)).displayName).toBe('Renamed');
    // Fails if the route starts merging body.state.
    expect(stored().healthTenant).toEqual(BINDING);
  });
});

describe('create paths', () => {
  it('POST /api/cosmos-items refuses a supplied binding and writes no document', async () => {
    const res = await COSMOS_CREATE(req({ workspaceId: WS, displayName: 'New', state: { healthTenant: OTHER } }), ctx());
    // Fails if the create assert does not cover the key: 200 and a second document.
    expect(res.status).toBe(400);
    expect(DOCS.size).toBe(1);
  });

  it('createOwnedItem (copy, promotion, branch-out, Copilot item_create) starts with no inherited binding', async () => {
    const r = await createOwnedItem({ claims: { oid: 'ws-1' } } as any, 'health-tenant', {
      workspaceId: WS, displayName: 'Lakeside', state: { notes: 'copied', healthTenant: structuredClone(BINDING) },
    });
    expect(r.ok).toBe(true);
    const id = (r as any).item.id;
    // Fails if the create strip misses the key: tenantId stays 'mercy-general'.
    expect(stored(id).notes).toBe('copied');
    // The create-time arm then records this item's OWN binding (the server writer still lands).
    expect(stored(id).healthTenant?.tenantId).toBe('lakeside');
  });
});

describe('create by a caller who may not provision', () => {
  it('leaves the copy unbound', async () => {
    vi.mocked(enforceHealthTenantAdmin).mockResolvedValueOnce({ status: 403 } as any);
    const r = await createOwnedItem({ claims: { oid: 'ws-1' } } as any, 'health-tenant', {
      workspaceId: WS, displayName: 'Lakeside', state: { notes: 'copied', healthTenant: structuredClone(BINDING) },
    });
    const id = (r as any).item.id;
    expect(stored(id).notes).toBe('copied');
    // Fails if the create strip misses the key: the source binding is stored on the copy.
    expect(stored(id).healthTenant).toBeUndefined();
  });
});

describe('server writers still persist', () => {
  beforeEach(() => DOCS.set(dkey(ID), tenantDoc({ notes: 'n' })));

  it('the install provisioner records the binding', async () => {
    await healthTenantProvisioner({ cosmosItemId: ID, workspaceId: WS, displayName: 'Mercy General', session: {} } as any);
    // Fails if cosmosPersist is routed through the request-body rule: no binding stored.
    expect(stored().healthTenant).toMatchObject({ tenantId: 'mercy-general', createJobId: 'job-new' });
  });

  it('the editor ensure route records the binding', async () => {
    const res = await HEALTH_ENSURE(req({}), ctx());
    expect(res.status).toBe(202);
    expect(stored().healthTenant).toMatchObject({ tenantId: 'mercy-general', createJobId: 'job-new' });
  });
});

describe('paired-endpoint cascade', () => {
  const seed = () => {
    DOCS.set(dkey('lh-1'), { id: 'lh-1', workspaceId: WS, itemType: 'lakehouse', displayName: 'LH', state: {} });
    DOCS.set(dkey('wh-1'), { id: 'wh-1', workspaceId: WS, itemType: 'warehouse', displayName: 'LH (SQL endpoint)', state: { sqlEndpointFor: 'lh-1' } });
    DOCS.set(dkey(ID), tenantDoc({ sqlEndpointFor: 'lh-1', healthTenant: structuredClone(BINDING) }));
  };

  it.each([
    ['DELETE /api/cosmos-items', () => COSMOS_DELETE(req(), ctx({ type: 'lakehouse', id: 'lh-1' }))],
    ['DELETE /api/workspaces/[id]/items', () => WS_ITEM_DELETE(req(), ctx({ id: WS, itemId: 'lh-1' }))],
  ])('%s removes the paired warehouse and not a health-tenant item', async (_n, del) => {
    seed();
    await del();
    // Fails if the cascade stops working at all: 'wh-1' survives.
    expect(deleted.sort()).toEqual(['lh-1', 'wh-1']);
    // Fails if the type filter is removed: 'ht-1' is deleted with no destroy job.
    expect(DOCS.has(dkey(ID))).toBe(true);
  });
});
