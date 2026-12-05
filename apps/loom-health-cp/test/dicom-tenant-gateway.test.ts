// W3-4 (#5555): the per-tenant DICOMweb gateway workload the control plane delivers next to each tenant's archive.
//
// assertion-design.md: each load-bearing assertion names the value that breaks it. Facts owned by OTHER code are LIFTED at runtime,
// never transcribed: the gateway's own loadConfig/archiveBase and its /healthz route (apps/loom-health-dicom-gateway), the archive
// NetworkPolicy (renderArchivePolicy), the bundle bases (tenantBases), the FHIR engine's ingress peers (renderEngineNetworkPolicy).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { archiveBase, loadConfig } from '../../loom-health-dicom-gateway/src/config.js';
import {
  dicomEngineHandlers,
  dicomNames,
  ENSURE_ENGINE_KIND,
  renderArchivePolicy,
  TEARDOWN_KIND,
  ARCHIVE_TABLES,
  type ArchiveSchemaReadback,
  type DicomAccessReadback,
  type DicomEngineHost,
  type DicomEngineRead,
  type DicomEngineSpec,
} from '../src/jobs/dicom-tenant-engine.js';
import {
  gatewayApplyScript,
  gatewayArchiveUrlTemplate,
  gatewayEnv,
  gatewayPodLabels,
  GATEWAY_HEALTH_PATH,
  gatewayPublicBase,
  renderGatewayManifest,
  renderGatewayPolicy,
} from '../src/jobs/dicom-tenant-gateway.js';
import { RunCommandDicomEngineHost } from '../src/jobs/dicom-tenant-host.js';
import type { AksRunCommand } from '../src/jobs/aks-run-command.js';
import { renderEngineNetworkPolicy, type EngineTarget } from '../src/jobs/fhir-engine-host.js';
import { ENGINE_EDGE_PEERS, ENGINE_INGRESS_PEERS } from '../src/jobs/fhir-tenant-config.js';
import { JobRunner } from '../src/jobs/runner.js';
import { stampResourceGroup, tenantNames, type TenantArm, type TenantManifest } from '../src/jobs/tenant-arm.js';
import { CONTENT_HASH_COLUMNS, LIFECYCLE_RULE, type ContentHashHost, type DicomStorageHost, type StoragePosture } from '../src/jobs/dicom-tenant-storage.js';
import type { JobDoc } from '../src/jobs/types.js';
import type { StampDoc, TenantDoc } from '../src/registry/types.js';
import { tenantBases } from '../src/pdp/pdp-stamp-data.js';
import { MemoryCollection } from './helpers.js';

const dir = dirname(fileURLToPath(import.meta.url));

const STAMP = 'dev01';
const SLUG = 'acme-health';
const OTHER = 'zeta-clinic';
const NS = 'loom-health';
const PDP = 'http://loom-health-pdp.loom-health.svc.cluster.local';
const STAMP_BASE = 'https://stamp.health.example/';
const DIGEST = (c: string) => `acr.example/loom-health-dicom-gateway@sha256:${c.repeat(64)}`;
const GW_IMAGE = DIGEST('d');
const input = (tenantId = SLUG) => ({ tenantId, image: GW_IMAGE, namespace: NS, pdpUrl: PDP, stampBaseUrl: STAMP_BASE });

type Item = { kind: string; metadata: { name: string; namespace: string; labels: Record<string, string> }; spec: any };
const items = (tenantId = SLUG): Item[] => (JSON.parse(renderGatewayManifest(input(tenantId))) as { items: Item[] }).items;
const of = (list: Item[], kind: string): Item => {
  const hit = list.find((i) => i.kind === kind);
  if (!hit) throw new Error(`no ${kind} in the gateway manifest`);
  return hit;
};
const envOf = (tenantId = SLUG): Record<string, string> => Object.fromEntries(gatewayEnv(input(tenantId)).map((e) => [e.name, e.value]));

describe('names and the fixed contract', () => {
  it('Deployment, Service and NetworkPolicy are dcm-<tenant>-gw in loom-health on 8080', () => {
    expect(dicomNames(SLUG).gateway).toBe('dcm-acme-health-gw'); // breaks if the name drifts from the contract other lanes build against
    const l = items();
    for (const k of ['Deployment', 'Service', 'NetworkPolicy']) {
      expect(of(l, k).metadata.name, k).toBe('dcm-acme-health-gw');
      expect(of(l, k).metadata.namespace, k).toBe(NS);
    }
    expect(of(l, 'Service').spec.ports).toEqual([{ name: 'http', port: 8080, targetPort: 'http' }]);
    expect(of(l, 'Service').spec.selector).toEqual({ app: 'dcm-acme-health-gw' });
  });
  it('the archive and the gateway of one tenant have different names (a collision would make one overwrite the other)', () => {
    const n = dicomNames(SLUG);
    expect(n.gateway).not.toBe(n.archive);
    expect(n.gateway).not.toBe(n.ldap);
    expect(n.gateway).not.toBe(n.refresher);
  });
});

describe('pod labels vs the archive NetworkPolicy', () => {
  const pod = of(items(), 'Deployment').spec.template.metadata.labels as Record<string, string>;
  it('the gateway pod carries app, the gateway name label AND the tenant label', () => {
    expect(pod).toEqual({ app: 'dcm-acme-health-gw', 'app.kubernetes.io/name': 'loom-health-dicom-gateway', 'loom.health/tenant': SLUG });
  });
  it('LIFTED from renderArchivePolicy: the pod satisfies every label the archive policy requires; dropping the tenant label would make it fail', () => {
    const arc = renderArchivePolicy(SLUG, NS, {}) as { spec: { ingress: Array<{ from: Array<{ podSelector: { matchLabels: Record<string, string> } }> }> } };
    const want = arc.spec.ingress[0]?.from[0]?.podSelector.matchLabels ?? {};
    expect(Object.keys(want).length).toBe(2); // positive control: the archive policy really requires two labels
    for (const [k, v] of Object.entries(want)) expect(pod[k], k).toBe(v);
    const { 'loom.health/tenant': _drop, ...withoutTenant } = pod;
    expect(Object.entries(want).every(([k, v]) => (withoutTenant as Record<string, string>)[k] === v)).toBe(false); // the mutation is detectable
  });
  it('another tenant gateway does NOT satisfy this tenant archive policy', () => {
    const arc = renderArchivePolicy(SLUG, NS, {}) as { spec: { ingress: Array<{ from: Array<{ podSelector: { matchLabels: Record<string, string> } }> }> } };
    const want = arc.spec.ingress[0]?.from[0]?.podSelector.matchLabels ?? {};
    const other = gatewayPodLabels(OTHER);
    expect(Object.entries(want).every(([k, v]) => other[k] === v)).toBe(false);
  });
  it('the Deployment selector, the Service selector and the policy podSelector all match the pod template', () => {
    const l = items();
    for (const [k, v] of Object.entries(of(l, 'Deployment').spec.selector.matchLabels)) expect(pod[k], k).toBe(v);
    for (const [k, v] of Object.entries(of(l, 'Service').spec.selector)) expect(pod[k], k).toBe(v);
    for (const [k, v] of Object.entries(of(l, 'NetworkPolicy').spec.podSelector.matchLabels)) expect(pod[k], k).toBe(v);
  });
});

describe('gateway environment', () => {
  it('PDP url is the BASE (no path); the gateway appends the decision path itself, so a path here would double it', () => {
    expect(envOf().LOOM_DICOM_GW_PDP_URL).toBe(PDP);
    expect(new URL(envOf().LOOM_DICOM_GW_PDP_URL as string).pathname).toBe('/');
    expect(() => gatewayEnv({ ...input(), pdpUrl: `${PDP}/v1/data/lhds/authz/decision` })).toThrow(/no path/);
    expect(() => gatewayEnv({ ...input(), pdpUrl: 'not a url' })).toThrow(/not a URL/);
  });
  it('LIFTED from the PDP bundle derivation: <PUBLIC_BASE>/<tenant>/dicomweb equals the stamp base the bundle holds, trailing slash or not', () => {
    for (const base of ['https://stamp.health.example', 'https://stamp.health.example/', 'https://stamp.health.example//']) {
      const pub = gatewayPublicBase(base);
      expect(`${pub}/${SLUG}/dicomweb`, base).toBe(tenantBases(base, SLUG)[1]); // breaks if either side changes how the base is formed
    }
    expect(envOf().LOOM_DICOM_GW_PUBLIC_BASE).toBe('https://stamp.health.example');
  });
  it('LIFTED from the gateway: its own loadConfig accepts the env and its archiveBase resolves to the archive Service dcm-<tenant> on 8080 with NO path', () => {
    const cfg = loadConfig(envOf());
    const archive = archiveBase(cfg, SLUG);
    expect(archive).toBe(`http://${dicomNames(SLUG).archive}.${NS}.svc:8080`); // breaks if the template names another Service or port
    expect(archiveBase(cfg, OTHER)).toBe(`http://${dicomNames(OTHER).archive}.${NS}.svc:8080`); // a different tenant reaches ITS archive, not this one
    expect(archiveBase(cfg, OTHER)).not.toBe(archive);
    expect(new URL(archive).pathname).toBe('/'); // the gateway appends /dcm4chee-arc/aets/<AET>/rs; a path here would double it
    expect(cfg.archiveAet).toBe('DCM4CHEE');
    expect(cfg.port).toBe(8080);
    expect(gatewayArchiveUrlTemplate(NS)).toContain('{tenant}');
  });
  it('the gateway has no Azure credentials: no storage, no identity variable, and no token mount', () => {
    const names = Object.keys(envOf());
    expect(names.length).toBeGreaterThan(0); // positive control
    expect(names.filter((n) => !n.startsWith('LOOM_DICOM_GW_'))).toEqual([]);
    const pod = of(items(), 'Deployment').spec.template;
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.metadata.labels['azure.workload.identity/use']).toBeUndefined();
  });
});

describe('hardened pod spec', () => {
  const spec = of(items(), 'Deployment').spec.template.spec;
  const c = spec.containers[0];
  it('non-root numeric user, read-only rootfs, no privilege escalation, ALL caps dropped, seccomp RuntimeDefault', () => {
    expect(spec.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } });
    expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, privileged: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } });
  });
  it('requests and a memory limit are set; the image is the digest passed in', () => {
    expect(c.resources.requests.cpu).toBeTruthy();
    expect(c.resources.limits.memory).toBeTruthy();
    expect(c.image).toBe(GW_IMAGE);
  });
  it('probes hit the gateway health route LIFTED from its server source, on the container port', () => {
    const server = readFileSync(resolve(dir, '../../loom-health-dicom-gateway/src/server.ts'), 'utf8');
    expect(server).toContain(`url.pathname === '${GATEWAY_HEALTH_PATH}'`); // breaks if the gateway renames its health route
    for (const p of ['readinessProbe', 'livenessProbe', 'startupProbe']) {
      expect(c[p].httpGet, p).toEqual({ path: GATEWAY_HEALTH_PATH, port: 8080 });
    }
    expect(c.ports).toEqual([{ name: 'http', containerPort: 8080 }]);
  });
});

describe('gateway NetworkPolicy', () => {
  const pol = of(items(), 'NetworkPolicy').spec;
  it('admits 8080 only, to this tenant gateway pod only', () => {
    expect(pol.policyTypes).toEqual(['Ingress']);
    expect(pol.ingress).toHaveLength(1);
    expect(pol.ingress[0].ports).toEqual([{ protocol: 'TCP', port: 8080 }]); // breaks if any other port (or a second one) is admitted
    expect(pol.podSelector.matchLabels).toEqual({ app: 'dcm-acme-health-gw', 'loom.health/tenant': SLUG });
  });
  it('LIFTED from the FHIR engine policy: exactly the same ingress peers, including the aks-command probe peer and the stamp edge', () => {
    const fhir = renderEngineNetworkPolicy({ name: 'fhir-x', tenantId: SLUG, namespace: NS, labels: {}, edgePeers: ENGINE_EDGE_PEERS }) as { spec: { ingress: Array<{ from: unknown[] }> } };
    expect(pol.ingress[0].from).toEqual(fhir.spec.ingress[0]?.from);
    expect(JSON.stringify(pol.ingress[0].from)).toContain('aks-command'); // positive control: the #5441 peer is there
    expect(pol.ingress[0].from.length).toBe(ENGINE_INGRESS_PEERS.length + ENGINE_EDGE_PEERS.length);
  });
  it('refuses an unscoped peer, which would admit every pod or namespace', () => {
    expect(() => renderGatewayPolicy(SLUG, NS, {}, [{ namespaceSelector: { matchLabels: {} } }])).toThrow(/empty namespace selector/);
    expect(() => renderGatewayPolicy(SLUG, NS, {}, [{ namespaceSelector: { matchLabels: { a: 'b' } }, podSelector: { matchLabels: {} } }])).toThrow(/empty pod selector/);
  });
});

// ── host (kubectl through runCommand) ────────────────────────────────────────

const TARGET: EngineTarget = { resourceGroup: 'rg-x', cluster: 'aks-x', postgresFqdn: 'pg.example.postgres.database.azure.com', pgAdminName: 'lhds-pg-admin' };
const spec = (slug = SLUG): DicomEngineSpec => ({
  tenantId: slug,
  databaseName: tenantNames(STAMP, slug).databaseName,
  identity: { name: tenantNames(STAMP, slug).identityName, clientId: '11111111-2222-3333-4444-555555555555', principalId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
  blob: { account: 'sthpxacmehealth0a1b2c3d', endpoint: 'https://sthpxacmehealth0a1b2c3d.blob.core.windows.net', suffix: 'core.windows.net', container: 'pixel' },
  stampBaseUrl: STAMP_BASE,
});
const IMAGES = { archive: DIGEST('a'), ldap: DIGEST('b'), pgClient: DIGEST('c'), gateway: GW_IMAGE };

function hostRig(script: (cmd: string) => { exitCode: number; logs: string }, extra: { gatewayRolloutSeconds?: number } = {}) {
  const cmds: string[] = [];
  const run: AksRunCommand = {
    run: async (_t, cmd) => {
      cmds.push(cmd);
      return script(cmd);
    },
  };
  const host = new RunCommandDicomEngineHost({ run, target: async () => TARGET, pg: { runPgJob: async () => 'LOOM_PG_DONE=1' }, images: IMAGES, pdpUrl: PDP, ...extra });
  return { host, cmds };
}

describe('RunCommandDicomEngineHost: gateway', () => {
  const n = dicomNames(SLUG);
  it('apply sends the rendered gateway manifest (image, env, names) in one kubectl apply and requires the applied marker', async () => {
    const { host, cmds } = hostRig(() => ({ exitCode: 0, logs: 'LOOM_GATEWAY_APPLIED=1' }));
    await host.applyGateway(spec());
    expect(cmds).toHaveLength(1);
    const c = cmds[0] ?? '';
    expect(c).toContain('kubectl apply -f -');
    expect(c).toContain(GW_IMAGE);
    expect(c).toContain(`"name":"${n.gateway}"`);
    expect(c).toContain('LOOM_DICOM_GW_PDP_URL');
    expect(c).not.toContain(IMAGES.archive); // the gateway manifest never carries the archive image
  });
  it('apply fails (with the cause class) on a non-zero exit, and on exit 0 WITHOUT the marker (a blind success is not accepted)', async () => {
    await expect(hostRig(() => ({ exitCode: 1, logs: 'error: boom' })).host.applyGateway(spec())).rejects.toMatchObject({ code: 'dicom_gateway_apply_failed' });
    await expect(hostRig(() => ({ exitCode: 0, logs: '' })).host.applyGateway(spec())).rejects.toMatchObject({ code: 'dicom_gateway_apply_failed' });
    await expect(hostRig(() => ({ exitCode: 1, logs: 'Error from server (Forbidden): x' })).host.applyGateway(spec())).rejects.toMatchObject({ code: 'permission' });
  });
  it('rollout waits for the gateway Deployment with a BOUNDED timeout, and a failure says readiness is not established', async () => {
    const ok = hostRig(() => ({ exitCode: 0, logs: '' }), { gatewayRolloutSeconds: 90 });
    await ok.host.rolloutGateway(spec());
    expect(ok.cmds[0]).toBe(`kubectl rollout status deployment/${n.gateway} -n loom-health --timeout=90s`);
    const bad = hostRig(() => ({ exitCode: 1, logs: 'timed out waiting' }));
    await expect(bad.host.rolloutGateway(spec())).rejects.toMatchObject({ code: 'dicom_gateway_rollout_failed', message: expect.stringContaining('NOT established') });
    expect(bad.cmds[0]).toMatch(/--timeout=\d+s$/); // an unbounded wait is the failure this arm catches
  });
  it('remove deletes Deployment, Service and NetworkPolicy of the gateway only (never the archive objects)', async () => {
    const { host, cmds } = hostRig(() => ({ exitCode: 0, logs: '' }));
    await host.removeGateway(SLUG);
    for (const o of [`deployment/${n.gateway}`, `service/${n.gateway}`, `networkpolicy/${n.gateway}`]) expect(cmds[0], o).toContain(o);
    expect(cmds[0]).toContain('--ignore-not-found');
    expect(cmds[0]).not.toContain(`deployment/${n.archive} `);
    await expect(hostRig(() => ({ exitCode: 1, logs: 'nope' })).host.removeGateway(SLUG)).rejects.toMatchObject({ code: 'dicom_gateway_remove_failed' });
  });
  it('read: gatewayPresent matches the exact name; the archive Deployment alone does not credit the gateway, and the reverse', async () => {
    const onlyArchive = hostRig(() => ({ exitCode: 0, logs: `deployment.apps/${n.archive}\n` }));
    expect(await onlyArchive.host.readEngine(SLUG)).toMatchObject({ archivePresent: true, gatewayPresent: false }); // breaks if gateway presence is a prefix match
    const onlyGateway = hostRig(() => ({ exitCode: 0, logs: `deployment.apps/${n.gateway}\n` }));
    expect(await onlyGateway.host.readEngine(SLUG)).toMatchObject({ archivePresent: false, gatewayPresent: true });
    expect(onlyGateway.cmds[0]).toContain(`deployment/${n.gateway}`);
  });
  it('the gateway image must be pinned by digest like the others', () => {
    expect(() => new RunCommandDicomEngineHost({ run: { run: async () => ({ exitCode: 0, logs: '' }) }, target: async () => TARGET, pg: { runPgJob: async () => '' }, images: { ...IMAGES, gateway: 'acr.example/loom-health-dicom-gateway:1.0' }, pdpUrl: PDP })).toThrow(/gateway image must be pinned by digest/);
  });
  it('gatewayApplyScript refuses a manifest containing its heredoc delimiter', () => {
    expect(() => gatewayApplyScript('x LOOM_GATEWAY_EOF y')).toThrow(/delimiter/);
  });
});

// ── jobs ─────────────────────────────────────────────────────────────────────

class Storage implements DicomStorageHost {
  async readPosture(): Promise<StoragePosture> {
    return {
      accountExists: true, keySource: 'Microsoft.Keyvault', cmkKeyName: tenantNames(STAMP, SLUG).keyNames[0] as string, publicNetworkAccess: 'Disabled', allowSharedKeyAccess: false,
      blobEndpoint: 'https://sthpxacmehealth0a1b2c3d.blob.core.windows.net/', versioningEnabled: true, blobSoftDeleteEnabled: true, blobSoftDeleteDays: 30, containerSoftDeleteEnabled: true, containerExists: true, lifecycleRules: [LIFECYCLE_RULE],
    };
  }
  async ensureContainer(): Promise<void> {}
}
class Hashes implements ContentHashHost {
  async ensureContentHashTable(): Promise<void> {}
  async readContentHashTable() {
    return { exists: true, columns: [...CONTENT_HASH_COLUMNS], primaryKey: ['sop_instance_uid'] };
  }
}

class Engine implements DicomEngineHost {
  calls: string[] = [];
  specs: DicomEngineSpec[] = [];
  present: DicomEngineRead = { archivePresent: false, ldapPresent: false, refresherPresent: false, gatewayPresent: false };
  failGatewayRollout = false;
  gatewayLeftBehind = false;
  access: DicomAccessReadback = { roleExists: false, connectableDatabases: [], tablePrivileges: [], updatableColumns: [] };
  async ensureDatabaseAccess(): Promise<void> {
    this.access = { roleExists: true, connectableDatabases: [tenantNames(STAMP, SLUG).databaseName], tablePrivileges: ['INSERT', 'SELECT'], updatableColumns: ['last_verified_at'] };
  }
  async readDatabaseAccess(): Promise<DicomAccessReadback> {
    return this.access;
  }
  // The archive schema is the same in every gateway scenario: present, exactly this version's tables, granted.
  async ensureArchiveSchema(): Promise<void> {}
  async readArchiveSchema(): Promise<ArchiveSchemaReadback> {
    return { tables: [...ARCHIVE_TABLES], privilegeGaps: [], excess: [], sequenceGaps: [] };
  }
  async removeDatabaseAccess(): Promise<void> {
    this.calls.push('removeAccess');
    this.access = { roleExists: false, connectableDatabases: [], tablePrivileges: [], updatableColumns: [] };
  }
  async applyEngine(s: DicomEngineSpec): Promise<void> {
    this.calls.push('applyEngine');
    this.specs.push(s);
    this.present = { ...this.present, archivePresent: true, ldapPresent: true, refresherPresent: true };
  }
  async syncDescriptor(): Promise<{ mode: 'created' | 'refreshed' }> {
    this.calls.push('sync');
    return { mode: 'refreshed' };
  }
  async rolloutArchive(): Promise<void> {
    this.calls.push('rolloutArchive');
  }
  async applyGateway(s: DicomEngineSpec): Promise<void> {
    this.calls.push('applyGateway');
    this.specs.push(s);
    this.present = { ...this.present, gatewayPresent: true };
  }
  async rolloutGateway(): Promise<void> {
    this.calls.push('rolloutGateway');
    if (this.failGatewayRollout) throw Object.assign(new Error('gateway not ready'), { code: 'dicom_gateway_rollout_failed' });
  }
  async removeGateway(): Promise<void> {
    this.calls.push('removeGateway');
    if (!this.gatewayLeftBehind) this.present = { ...this.present, gatewayPresent: false };
  }
  async readEngine(): Promise<DicomEngineRead> {
    this.calls.push('readEngine');
    return this.present;
  }
  async removeEngine(): Promise<void> {
    this.calls.push('removeEngine');
    this.present = { ...this.present, archivePresent: false, ldapPresent: false, refresherPresent: false };
  }
}

function rig(tenantStatus: TenantDoc['status'] = 'active') {
  const stamps = new MemoryCollection<StampDoc>();
  const tenants = new MemoryCollection<TenantDoc>();
  const ts = '2026-12-01T00:00:00.000Z';
  stamps.docs.set(STAMP, { id: STAMP, displayName: 'Dev', cloud: 'commercial', region: 'eastus2', class: 'S', status: 'healthy', baseUrl: 'https://stamp.health.example', engineVersions: {}, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  tenants.docs.set(SLUG, { id: SLUG, displayName: 'Acme', stampId: STAMP, status: tenantStatus, quotas: { maxRequestsPerMinute: 600, maxStorageGiB: 100 }, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  const manifest = {
    pixelAccountId: `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/${stampResourceGroup(STAMP, 'eastus2')}/providers/Microsoft.Storage/storageAccounts/sthpxacmehealth0a1b2c3d`,
    pixelAccountName: 'sthpxacmehealth0a1b2c3d',
    identityPrincipalId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    identityClientId: '11111111-2222-3333-4444-555555555555',
  } as TenantManifest;
  const arm = { getTenantManifest: async () => ({ state: 'found' as const, value: manifest }) } as unknown as TenantArm;
  const engine = new Engine();
  const runner = new JobRunner(new MemoryCollection<JobDoc>(), async (_t, i) => i === SLUG, () => {});
  for (const h of dicomEngineHandlers({ stamps, tenants, arm, storage: new Storage(), hashes: new Hashes(), engine })) runner.register(h);
  const run = async (kind: string, key: string, inp: Record<string, unknown> = {}) => {
    const { job } = await runner.submit({ kind, subjectType: 'tenant', subjectId: SLUG, idempotencyKey: key, input: inp, requestedBy: 't' });
    await runner.idle();
    return runner.get(job.id);
  };
  return { engine, run };
}

describe('ensure-engine delivers the gateway', () => {
  it('applies the gateway only AFTER the archive is rolled out, waits for it, and reads it back', async () => {
    const { engine, run } = rig();
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    const c = engine.calls;
    expect(c.indexOf('rolloutArchive')).toBeGreaterThanOrEqual(0); // positive control
    expect(c.indexOf('applyGateway')).toBeGreaterThan(c.indexOf('rolloutArchive')); // breaks if the gateway is applied before the archive is ready
    expect(c.indexOf('rolloutGateway')).toBeGreaterThan(c.indexOf('applyGateway'));
    expect(c.indexOf('readEngine')).toBeGreaterThan(c.indexOf('rolloutGateway'));
    expect(job.receipts.map((r) => r.step)).toEqual(expect.arrayContaining(['gateway.applied', 'engine.readback']));
    expect(job.receipts.find((r) => r.step === 'engine.readback')?.detail).toContain('gateway=true');
  });
  it('hands the host the REGISTRY stamp base url (the value the PDP bundle bases derive from)', async () => {
    const { engine, run } = rig();
    await run(ENSURE_ENGINE_KIND, 'k1');
    const gw = engine.specs.at(-1);
    expect(gw?.stampBaseUrl).toBe('https://stamp.health.example');
    expect(`${gatewayPublicBase(gw?.stampBaseUrl ?? '')}/${SLUG}/dicomweb`).toBe(tenantBases('https://stamp.health.example', SLUG)[1]);
  });
  it('self-heal: a gateway deleted out of band is re-created by the next ensure (the apply runs every time, not only when absent from the first read)', async () => {
    const { engine, run } = rig();
    await run(ENSURE_ENGINE_KIND, 'k1');
    engine.present = { ...engine.present, gatewayPresent: false }; // deleted out of band
    engine.calls.length = 0;
    const again = await run(ENSURE_ENGINE_KIND, 'k2');
    expect(again.state, JSON.stringify(again.error)).toBe('succeeded');
    expect(engine.calls).toContain('applyGateway');
    expect(engine.present.gatewayPresent).toBe(true);
  });
  it('a gateway that does not read back fails the job closed, naming the gateway', async () => {
    const { engine, run } = rig();
    engine.applyGateway = async () => {
      engine.calls.push('applyGateway'); // reports success but creates nothing
    };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.error?.code).toBe('readback_mismatch');
    expect(job.error?.message).toContain('gateway=false');
  });
  it('a gateway that never becomes ready fails the job (the bounded wait is not swallowed) and nothing is read back as success', async () => {
    const { engine, run } = rig();
    engine.failGatewayRollout = true;
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.state).toBe('failed');
    expect(engine.calls).not.toContain('readEngine');
  });
});

describe('teardown removes the gateway BEFORE the archive', () => {
  it('order: removeGateway, then removeEngine, then the read-back, then the principal', async () => {
    const { engine, run } = rig('destroying');
    engine.present = { archivePresent: true, ldapPresent: true, refresherPresent: true, gatewayPresent: true };
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(engine.calls).toEqual(['removeGateway', 'removeEngine', 'readEngine', 'removeAccess']); // breaks if the archive is removed first
  });
  it('a gateway left behind fails closed and the principal is KEPT', async () => {
    const { engine, run } = rig('destroying');
    engine.present = { archivePresent: true, ldapPresent: true, refresherPresent: true, gatewayPresent: true };
    engine.gatewayLeftBehind = true;
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.error?.code).toBe('teardown_incomplete');
    expect(engine.calls).not.toContain('removeAccess');
  });
});
