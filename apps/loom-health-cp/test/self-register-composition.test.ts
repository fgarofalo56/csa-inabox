// #5599: the stamp-base reconcile submits fhir-tenant.create through the REAL composition: the real JobRunner with the real handler
// registration of compose(). #5592 tested reconcileBase with a fake runner, so a runner that did not know the kind was invisible.
import { describe, expect, it, vi } from 'vitest';
import { compose } from '../src/compose.js';
import type { FhirEngineHost } from '../src/jobs/fhir-tenant-jobs.js';
import type { Lookup, TenantArm } from '../src/jobs/tenant-arm.js';
import type { StampSelfRegistration } from '../src/registry/self-register.js';
import type { JobDoc } from '../src/jobs/types.js';
import type { StampDoc, TenantDoc } from '../src/registry/types.js';
import { AUDIENCE, AUTHORITY, ADMIN_APP, TENANT, memoryStores, testKeyResolver } from './helpers.js';

const OLD = 'https://lhds-dev01-old.centralus.cloudapp.azure.com';
const FD = 'https://lhds-fhir-dev01.b02.azurefd.net';
const cfg: StampSelfRegistration = { id: 'dev01', cloud: 'commercial', region: 'centralus', class: 'S', baseUrl: FD };
const T1 = 'aaaaaaaa-0000-0000-0000-00000000000a';
const T2 = 'aaaaaaaa-0000-0000-0000-00000000000b';

const stampDoc = { id: 'dev01', displayName: 'dev01', cloud: 'commercial', region: 'centralus', class: 'S', status: 'healthy', baseUrl: OLD, engineVersions: {}, createdAt: 't', updatedAt: 't', updatedBy: 'op' } as StampDoc;
const tenantDoc = (id: string): TenantDoc =>
  ({ id, displayName: id, stampId: 'dev01', status: 'active', quotas: { maxRequestsPerMinute: 60, maxStorageGiB: 1 }, createdAt: 't', updatedAt: 't', updatedBy: 'op' }) as TenantDoc;

async function boot(withEngine: boolean, opts: { stores?: ReturnType<typeof memoryStores>; tenantIds?: string[] } = {}) {
  const stores = opts.stores ?? memoryStores();
  if (!opts.stores) {
    await stores.stamps.create(stampDoc as never);
    for (const id of opts.tenantIds ?? [T1, T2]) await stores.tenants.create(tenantDoc(id) as never);
  }
  const events: { event: string; fields: Record<string, string | number> }[] = [];
  // The Azure seams are stubs that refuse: the jobs may run after submit and fail, which this test does not look at.
  const refuse = async (): Promise<never> => {
    throw new Error('stub: no Azure');
  };
  const found = async (): Promise<Lookup<Record<string, unknown>>> => ({ state: 'found', value: {} });
  const tenantArm = new Proxy({ getStampManifest: found }, { get: (t, k) => (k in t ? (t as never)[k] : refuse) }) as unknown as TenantArm;
  const host = new Proxy({ engineImage: 'acr.example/loom-health-fhir@sha256:' + 'a'.repeat(64) }, { get: (t, k) => (k in t ? (t as never)[k] : refuse) }) as unknown as FhirEngineHost;
  const app = compose({
    stores,
    auth: { authorityHost: AUTHORITY, entraTenantId: TENANT, audiences: [AUDIENCE], allowedCallerAppIds: [ADMIN_APP], keyResolver: testKeyResolver },
    sloAvailabilityTarget: 0.999,
    tenantArm,
    fhirEngine: withEngine ? { host, pdpUrl: 'http://pdp.example.svc.cluster.local' } : undefined,
    log: (event, fields) => void events.push({ event, fields }),
  });
  return { stores, app, events };
}

describe('stamp base reconcile through the real composition (#5599)', () => {
  it('SUBMITS fhir-tenant.create for every active tenant on the stamp; none is rejected as an unknown kind', async () => {
    // Breaks (verified by mutation on a sandbox copy) if compose() stops registering the fhir-tenant handlers before self-registration is
    // reachable: the submits throw 'unknown job kind' and there are zero fhir-tenant.create job docs.
    const { stores, app, events } = await boot(true);
    const stop = app.scheduleSelfRegistration!(cfg, 3_600_000);
    await vi.waitFor(() => expect(events.some((e) => e.event === 'stamp.self_register')).toBe(true));
    stop();
    await app.jobs.idle();
    const creates = [...(stores.jobs as unknown as { docs: Map<string, JobDoc> }).docs.values()].filter((j) => j.kind === 'fhir-tenant.create');
    expect(creates.map((j) => j.subjectId).sort()).toEqual([T1, T2]);
    expect(events.filter((e) => e.event === 'stamp.base_reconcile_followup_failed')).toEqual([]);
    expect(events.filter((e) => e.event === 'stamp.base_reconcile_ensure').length).toBe(2);
    expect(stores.stamps.docs.get('dev01')!.baseUrl).toBe(FD);
  });

  const creates = (stores: ReturnType<typeof memoryStores>) =>
    [...(stores.jobs as unknown as { docs: Map<string, JobDoc> }).docs.values()].filter((j) => j.kind === 'fhir-tenant.create').map((j) => j.subjectId).sort();
  const runOnce = async (b: Awaited<ReturnType<typeof boot>>): Promise<void> => {
    const n = b.events.filter((e) => e.event === 'stamp.self_register').length;
    const stop = b.app.scheduleSelfRegistration!(cfg, 3_600_000);
    await vi.waitFor(() => expect(b.events.filter((e) => e.event === 'stamp.self_register').length).toBe(n + 1));
    stop();
    await b.app.jobs.idle();
  };

  it('(a) engine host OFF + active tenants: DEFERS, so the registry base is NOT written and nothing is submitted', async () => {
    // Breaks (value: registry baseUrl === FD) if reconcileBase writes the registry before it checks the kind: the next revision then sees equal bases.
    const b = await boot(false);
    await runOnce(b);
    expect(b.stores.stamps.docs.get('dev01')!.baseUrl).toBe(OLD);
    expect(creates(b.stores)).toEqual([]);
    const deferred = b.events.filter((e) => e.event === 'stamp.base_reconcile_deferred');
    expect(deferred.length).toBe(1);
    expect(deferred[0]!.fields).toMatchObject({ missingKind: 'fhir-tenant.create', activeTenants: 2 });
    expect(b.events.filter((e) => e.event === 'stamp.base_reconciled' || e.event === 'stamp.base_reconcile_followup_failed')).toEqual([]);
  });

  it('(b) a LATER boot with the engine host ON performs the whole reconcile: registry written AND one fhir-tenant.create per tenant', async () => {
    // Breaks (value: 0 creates) under write-then-skip: boot 1 writes FD, boot 2 sees equal bases and submits nothing.
    const first = await boot(false);
    await runOnce(first);
    const second = await boot(true, { stores: first.stores });
    await runOnce(second);
    expect(second.stores.stamps.docs.get('dev01')!.baseUrl).toBe(FD);
    expect(creates(second.stores)).toEqual([T1, T2]);
  });

  it('(c) engine host OFF + ZERO active tenants: nothing to re-ensure, so the registry IS written', async () => {
    const b = await boot(false, { tenantIds: [] });
    await runOnce(b);
    expect(b.stores.stamps.docs.get('dev01')!.baseUrl).toBe(FD);
    expect(b.events.filter((e) => e.event === 'stamp.base_reconcile_deferred')).toEqual([]);
    expect(creates(b.stores)).toEqual([]);
  });
});
