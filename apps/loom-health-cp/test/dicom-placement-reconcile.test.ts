// #5627: the DICOM workloads have no revision, so a deploy that only adds the engines pool must still move existing tenant engines
// off the system node. The gateway Deployment (applied last by ensure-engine) carries `loom.health/placement`; the reconciler submits
// ensure-engine for every active tenant whose value differs.
//
// Breaking values: a reconciler that never submits leaves `submitted` [] for the stale tenant; one that compares the wrong way
// (or ignores the annotation) submits for the CURRENT tenant, or never for the stale one; a gateway rendered without the
// annotation reads back '' and the reconciler re-applies it on every pass (the "settled" assertion fails).

import { describe, expect, it } from 'vitest';
import { reconcileDicomPlacementOnce, placementReconcileKey, DICOM_RECONCILE_REQUESTED_BY } from '../src/jobs/dicom-placement-reconcile.js';
import { renderGatewayManifest } from '../src/jobs/dicom-tenant-gateway.js';
import { ENSURE_ENGINE_KIND } from '../src/jobs/dicom-tenant-engine.js';
import { RestAksRunCommand } from '../src/jobs/aks-run-command.js';
import { RunCommandDicomEngineHost } from '../src/jobs/dicom-tenant-host.js';
import { ANN_PLACEMENT, loadEnginePlacement, placementTerm } from '../src/jobs/engine-placement.js';
import type { StampDoc, TenantDoc } from '../src/registry/types.js';
import { MemoryCollection } from './helpers.js';

const POOL = loadEnginePlacement({ LOOM_HEALTH_CP_ENGINE_NODE_LABEL: 'workload=engines', LOOM_HEALTH_CP_ENGINE_NODE_TAINT: 'workload=engines:NoSchedule' });
const NOW = new Date('2026-12-03T10:00:00.000Z');
const ts = '2026-12-03T00:00:00.000Z';

function gwAnnotation(placement: typeof POOL): string | undefined {
  const items = (JSON.parse(renderGatewayManifest({ tenantId: 'acme-health', image: `acr.example/gw@sha256:${'d'.repeat(64)}`, namespace: 'loom-health', pdpUrl: 'http://pdp.loom-health.svc.cluster.local', stampBaseUrl: 'https://x.example/', placement })) as { items: Array<{ kind: string; metadata: { annotations?: Record<string, string> } }> }).items;
  return items.find((i) => i.kind === 'Deployment')?.metadata.annotations?.[ANN_PLACEMENT];
}

function setup(listed: Array<{ tenantId: string; placement: string }>, placement: typeof POOL | null = POOL, tenantIds = ['acme-health', 'beta-clinic']) {
  const stamps = new MemoryCollection<StampDoc>();
  const tenants = new MemoryCollection<TenantDoc>();
  stamps.docs.set('dev01', { id: 'dev01', displayName: 'Dev', cloud: 'commercial', region: 'eastus2', class: 'S', status: 'healthy', baseUrl: 'https://x.example', engineVersions: {}, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  for (const id of tenantIds) tenants.docs.set(id, { id, displayName: id, stampId: 'dev01', status: 'active', quotas: { maxRequestsPerMinute: 600, maxStorageGiB: 100 }, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  const submits: Array<{ kind: string; subjectId: string; idempotencyKey: string; requestedBy: string }> = [];
  const jobs = {
    list: async () => [],
    retry: async () => {
      throw new Error('unexpected retry');
    },
    submit: async (r: { kind: string; subjectId: string; idempotencyKey: string; requestedBy: string }) => {
      submits.push(r);
      return { job: { id: `j${submits.length}`, state: 'queued', attempts: 0 }, created: true };
    },
  };
  const deps = { stamps, tenants, jobs: jobs as never, log: () => {}, now: () => NOW, engine: { enginePlacement: placement ?? undefined, listGatewayPlacements: async () => listed } };
  return { deps, submits };
}

describe('DICOM placement reconciler (#5627)', () => {
  it('the gateway Deployment carries the placement term it was rendered with (positive control for the lift below)', () => {
    expect(gwAnnotation(POOL)).toBe(placementTerm(POOL));
    expect(gwAnnotation(undefined)).toBe('none');
    expect(placementTerm(POOL)).not.toBe('none');
  });

  it('a tenant whose gateway has no placement (applied before the pool) gets ensure-engine; a current one gets nothing', async () => {
    const s = setup([
      { tenantId: 'acme-health', placement: '' },
      { tenantId: 'beta-clinic', placement: placementTerm(POOL) },
    ]);
    const pass = await reconcileDicomPlacementOnce(s.deps);
    expect(pass.submitted).toEqual(['acme-health']);
    expect(pass.current).toEqual(['beta-clinic']);
    expect(s.submits).toEqual([
      { kind: ENSURE_ENGINE_KIND, subjectType: 'tenant', subjectId: 'acme-health', idempotencyKey: placementReconcileKey(placementTerm(POOL), '', NOW), input: {}, requestedBy: DICOM_RECONCILE_REQUESTED_BY },
    ]);
  });

  it('a stamp without the pool and gateways without an annotation is current: nothing is re-applied', async () => {
    const s = setup([{ tenantId: 'acme-health', placement: '' }], null, ['acme-health']);
    const pass = await reconcileDicomPlacementOnce(s.deps);
    expect([pass.current, pass.submitted]).toEqual([['acme-health'], []]);
  });

  it('a tenant with no DICOM gateway is not touched, and an inactive tenant is skipped', async () => {
    const s = setup([{ tenantId: 'acme-health', placement: '' }], POOL, ['acme-health', 'beta-clinic']);
    (s.deps.tenants as MemoryCollection<TenantDoc>).docs.set('acme-health', { ...(s.deps.tenants as MemoryCollection<TenantDoc>).docs.get('acme-health')!, status: 'destroying' });
    const pass = await reconcileDicomPlacementOnce(s.deps);
    expect(pass.submitted).toEqual([]);
    expect(pass.skipped).toEqual([{ tenantId: 'acme-health', reason: 'tenant_destroying' }]);
  });

  it('the in-flight ceiling defers the rest to a later pass', async () => {
    const s = setup([
      { tenantId: 'acme-health', placement: '' },
      { tenantId: 'beta-clinic', placement: '' },
    ]);
    const pass = await reconcileDicomPlacementOnce({ ...s.deps, maxInflight: 1 });
    expect([pass.submitted, pass.deferred]).toEqual([['acme-health'], ['beta-clinic']]);
  });
});

describe('RunCommandDicomEngineHost.listGatewayPlacements', () => {
  const host = (logs: string, exitCode = 0) =>
    new RunCommandDicomEngineHost({
      run: { run: async () => ({ exitCode, logs }) } as unknown as RestAksRunCommand,
      target: async () => ({ resourceGroup: 'rg', cluster: 'c', postgresFqdn: 'pg.example.postgres.database.azure.com', pgAdminName: 'id-pgadmin' }),
      stampTarget: async () => ({ resourceGroup: 'rg', cluster: 'c' }),
      pg: { runPgJob: async () => '' },
      images: { archive: 'a@sha256:' + 'a'.repeat(64), ldap: 'b@sha256:' + 'b'.repeat(64), pgClient: 'c@sha256:' + 'c'.repeat(64), gateway: 'd@sha256:' + 'd'.repeat(64) },
      pdpUrl: 'http://pdp.loom-health.svc.cluster.local',
      placement: POOL,
    });

  it('parses tenant + annotation lines and requires the completion marker', async () => {
    const out = await host(`LOOM_GW=acme-health\tPLC=abc123\nLOOM_GW=beta-clinic\tPLC=\nLOOM_LIST_DONE=1\n`).listGatewayPlacements('dev01');
    expect(out).toEqual([
      { tenantId: 'acme-health', placement: 'abc123' },
      { tenantId: 'beta-clinic', placement: '' },
    ]);
    await expect(host(`LOOM_GW=acme-health\tPLC=abc123\n`).listGatewayPlacements('dev01')).rejects.toThrow(/completion marker/);
  });

  it('exposes the placement it renders', () => {
    expect(host('').enginePlacement).toEqual(POOL);
  });
});
