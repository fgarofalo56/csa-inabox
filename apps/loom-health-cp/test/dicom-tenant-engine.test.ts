// W3-4: per-tenant DICOM engine delivery (renderers, NetworkPolicy, least-privilege grant, ensure-engine / teardown jobs, host, config).
//
// assertion-design.md: each load-bearing assertion names the value that breaks it. Chart facts (hardening values, env names) are
// LIFTED from apps/loom-health-dicom at runtime, never transcribed. LHDS_DICOM_ENGINE_SRC points the source-text tests at a sandbox
// copy for a mutation run; product code never reads it.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  archiveRolloutBudgetSeconds,
  ARCHIVE_TABLES,
  type ArchiveSchemaReadback,
  assessAccess,
  dicomEngineHandlers,
  dicomEnsureKind,
  dicomNames,
  ENSURE_ENGINE_KIND,
  GATEWAY_NAME_LABEL,
  HARDENING,
  hashGrantSteps,
  readHashGrantSteps,
  REFRESH_SCHEDULE,
  renderDicomManifest,
  storageTokenScript,
  TEARDOWN_KIND,
  type DicomAccessReadback,
  type DicomEngineHost,
  type DicomEngineRead,
  type DicomEngineSpec,
} from '../src/jobs/dicom-tenant-engine.js';
import { applyScript, loadDicomEngineConfig, POD_LOG_TAIL_BYTES, RunCommandDicomEngineHost } from '../src/jobs/dicom-tenant-host.js';
import { CONTENT_HASH_COLUMNS, type ContentHashHost, type DicomStorageHost, type StoragePosture, LIFECYCLE_RULE, STORAGE_SUFFIX_BY_CLOUD } from '../src/jobs/dicom-tenant-storage.js';
import type { AksRunCommand } from '../src/jobs/aks-run-command.js';
import type { PgSqlRunner, PgStep, EngineTarget } from '../src/jobs/fhir-engine-host.js';
import { JDBC_AUTH_PLUGIN } from '../src/jobs/fhir-tenant-config.js';
import { JobRunner } from '../src/jobs/runner.js';
import { stampResourceGroup, tenantNames, type TenantArm, type TenantManifest } from '../src/jobs/tenant-arm.js';
import type { JobDoc } from '../src/jobs/types.js';
import { JobFailure } from '../src/jobs/types.js';
import type { StampDoc, TenantDoc } from '../src/registry/types.js';
import { compose } from '../src/compose.js';
import { ADMIN_APP, AUDIENCE, AUTHORITY, MemoryCollection, memoryStores, TENANT, testKeyResolver } from './helpers.js';

const dir = dirname(fileURLToPath(import.meta.url));
const chartDir = resolve(dir, '../../loom-health-dicom');
const read = (p: string): string => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const srcPath = process.env.LHDS_DICOM_ENGINE_SRC ? resolve(process.env.LHDS_DICOM_ENGINE_SRC) : resolve(dir, '../src/jobs/dicom-tenant-engine.ts');
const engineSrc = read(srcPath);

const STAMP = 'dev01';
const SLUG = 'acme-health';
const OTHER = 'zeta-clinic';
const ACCT = 'sthpxacmehealth0a1b2c3d';
const DB = tenantNames(STAMP, SLUG).databaseName;
const IDN = tenantNames(STAMP, SLUG).identityName;
const CLIENT = '11111111-2222-3333-4444-555555555555';
const PRINCIPAL = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const DIGEST = (c: string) => `acr.example/loom-health-dicom@sha256:${c.repeat(64)}`;
const IMAGES = { archive: DIGEST('a'), ldap: DIGEST('b'), pgClient: DIGEST('c'), gateway: DIGEST('d') };
const PDP_URL = 'http://loom-health-pdp.loom-health.svc.cluster.local';
const NONE: DicomEngineRead = { archivePresent: false, ldapPresent: false, refresherPresent: false, gatewayPresent: false };

const spec = (slug = SLUG): DicomEngineSpec => ({
  tenantId: slug,
  databaseName: tenantNames(STAMP, slug).databaseName,
  identity: { name: tenantNames(STAMP, slug).identityName, clientId: CLIENT, principalId: PRINCIPAL },
  blob: { account: ACCT, endpoint: `https://${ACCT}.blob.core.windows.net`, suffix: STORAGE_SUFFIX_BY_CLOUD.commercial, container: 'pixel' },
  stampBaseUrl: 'https://x.example',
});

type Item = { kind: string; metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> }; spec: any };
const render = (slug = SLUG): Item[] => (JSON.parse(renderDicomManifest({ spec: spec(slug), images: IMAGES, namespace: 'loom-health', postgresFqdn: 'pg.example.postgres.database.azure.com' })) as { items: Item[] }).items;
const byKind = (items: Item[], kind: string, name?: string): Item => {
  const hit = items.find((i) => i.kind === kind && (name === undefined || i.metadata.name === name));
  if (!hit) throw new Error(`no ${kind}${name ? ` ${name}` : ''} in the manifest`);
  return hit;
};

describe('rendered manifest', () => {
  const items = render();
  const n = dicomNames(SLUG);

  it('has the ten objects of the engine (the delivery CronJob template included), every one namespaced and named for THIS tenant', () => {
    expect(items.map((i) => i.kind).sort()).toEqual(['CronJob', 'CronJob', 'Deployment', 'NetworkPolicy', 'NetworkPolicy', 'PersistentVolumeClaim', 'Service', 'Service', 'ServiceAccount', 'StatefulSet']);
    for (const i of items) expect(i.metadata.name, i.kind).toContain(SLUG); // breaks if a name stops carrying the tenant slug (two tenants would collide)
  });

  it('two tenants share no object name (a shared name would let tenant B overwrite tenant A)', () => {
    const a = new Set(items.map((i) => `${i.kind}/${i.metadata.name}`));
    const b = render(OTHER).map((i) => `${i.kind}/${i.metadata.name}`);
    expect(b).toHaveLength(items.length);
    expect(b.filter((x) => a.has(x))).toEqual([]);
  });

  it('the archive connects as the tenant identity, passwordlessly, to the tenant database only', () => {
    const arc = byKind(items, 'Deployment', n.archive).spec.template.spec.containers[0];
    const env = Object.fromEntries(arc.env.map((e: { name: string; value?: string }) => [e.name, e.value]));
    expect(env.POSTGRES_DB).toBe(DB); // breaks if it points at another tenant's database or a shared one
    expect(env.POSTGRES_USER).toBe(IDN);
    // Whole-string equality (no substring probes). BREAKS when: the plugin parameter is dropped, sslmode changes, a password parameter is added,
    // or a leading "?" returns (the image's setenv.sh adds its own, and "??sslmode=" makes pgjdbc silently ignore sslmode).
    expect(env.POSTGRES_JDBC_PARAMS).toBe(`sslmode=require&currentSchema=dcm4chee&authenticationPluginClassName=${JDBC_AUTH_PLUGIN}`);
    const params = new URLSearchParams(env.POSTGRES_JDBC_PARAMS);
    expect([...params.keys()]).toEqual(['sslmode', 'currentSchema', 'authenticationPluginClassName']); // positive: both present; the absence of "password" is this exact list
    // BREAKS when: currentSchema is dropped or points elsewhere (the archive would then read/write public, where HAPI's tables live).
    expect(params.get('currentSchema')).toBe('dcm4chee');
    expect(params.get('authenticationPluginClassName')).toBe('com.azure.identity.extensions.jdbc.postgresql.AzurePostgresqlAuthenticationPlugin'); // literal, not the imported const: renaming the const must not move the test
    // BREAKS when: POSTGRES_PASSWORD is unset or empty (setenv.sh then injects the well-known default "pacs" into the PHI pod), is "pacs", or is a secretKeyRef.
    // The literal is asserted, not the imported constant, so changing the constant cannot move the test.
    expect(env.POSTGRES_PASSWORD).toBe('entra-token-only');
    expect(env.POSTGRES_PASSWORD).not.toBe('pacs'); // password auth is Disabled on the stamp; a literal here would be a fake credential
  });

  it('the ServiceAccount is the one the tenant.bicep federated credential names, carrying the tenant identity client id', () => {
    const sa = byKind(items, 'ServiceAccount');
    expect(sa.metadata.name).toBe(n.archive);
    expect(sa.metadata.annotations?.['azure.workload.identity/client-id']).toBe(CLIENT);
    for (const k of ['Deployment']) expect(byKind(items, k).spec.template.spec.serviceAccountName).toBe(n.archive);
    expect(byKind(items, 'CronJob').spec.jobTemplate.spec.template.spec.serviceAccountName).toBe(n.archive);
  });

  it('the archive pod label opts into workload identity and carries the tenant label the policies select on', () => {
    const labels = byKind(items, 'Deployment').spec.template.metadata.labels;
    expect(labels['azure.workload.identity/use']).toBe('true');
    expect(labels['loom.health/tenant']).toBe(SLUG);
  });

  it('hardened defaults equal the chart values (lifted from apps/loom-health-dicom/chart/values.yaml)', () => {
    const values = read(resolve(chartDir, 'chart/values.yaml'));
    expect(values).toMatch(/^ {2}aeEnforce: true$/m);
    expect(HARDENING.aeEnforce).toBe('true');
    expect(values).toContain(`aeAllowedCalling: [${HARDENING.aeAllowedCalling}]`);
    expect(values).toContain(`hl7AllowedSending: ["${HARDENING.hl7AllowedSending}"]`);
    expect(values).toMatch(/^ {2}hl7Auth: true$/m);
    expect(values).toMatch(/^ {2}dimseEnabled: false$/m);
    expect(values).toContain(`javaOpts: "${HARDENING.javaOpts}"`);
    const harden = byKind(items, 'Deployment').spec.template.spec.initContainers[0];
    expect(harden.name).toBe('harden');
    const env = Object.fromEntries(harden.env.map((e: { name: string; value?: string }) => [e.name, e.value]));
    expect([env.AE_ENFORCE, env.HL7_AUTH, env.DIMSE_ENABLED]).toEqual(['true', 'true', 'false']); // breaks if the init container loosens any of them
  });

  it('the archive env names equal the chart archive env names', () => {
    const tpl = read(resolve(chartDir, 'chart/templates/workloads.tpl'));
    const block = /name: arc\n[\s\S]*?readinessProbe/.exec(tpl)?.[0] ?? '';
    const chartNames = [...block.matchAll(/(?:\{name: |- name: |name: )([A-Z][A-Z_]+)\b/g)].map((m) => m[1] as string);
    const unique = [...new Set(chartNames)].sort();
    expect(unique.length).toBeGreaterThan(8); // positive control: the block was actually lifted
    const arc = byKind(items, 'Deployment').spec.template.spec.containers[0];
    const mine = arc.env.map((e: { name: string }) => e.name).sort();
    expect(mine).toEqual(unique); // POSTGRES_PASSWORD is now rendered by both (chart: secretKeyRef; CP: the Entra sentinel, never the image default)
  });

  it('descriptor refresh period leaves two token lifetimes of margin (89 min token: a 60 min period would break this)', () => {
    const m = /^\*\/(\d+) \* \* \* \*$/.exec(REFRESH_SCHEDULE);
    expect(m, REFRESH_SCHEDULE).not.toBeNull();
    const period = Number(m?.[1]);
    expect(period * 2).toBeLessThan(89);
    const cj = byKind(items, 'CronJob');
    expect(cj.spec.schedule).toBe(REFRESH_SCHEDULE);
    expect(cj.spec.concurrencyPolicy).toBe('Forbid'); // two overlapping refreshes could interleave LDAP writes
  });

  it('the token reaches the sync container through a file, never an env var or a printed line', () => {
    const pod = byKind(items, 'CronJob').spec.jobTemplate.spec.template.spec;
    const envNames = pod.containers[0].env.map((e: { name: string }) => e.name);
    expect(envNames).not.toContain('TOKEN');
    expect(envNames).toContain('TOKEN_FILE');
    const script = storageTokenScript();
    expect(script).toContain('> /work/token'); // positive control: the token is written to the file
    const lines = script.split('\n');
    // Breaks on an input line such as `echo "$TOKEN"` (the token on stdout, so in the job log).
    expect(lines.filter((l) => /\becho\s+[^;}]*\$TOKEN/.test(l))).toEqual([]);
    // Breaks on `printf '%s' "$TOKEN"` with no redirect to the file (or any other redirect): every printf carrying $TOKEN must end in `> /work/token`.
    const printing = lines.filter((l) => /\bprintf\b/.test(l) && l.includes('$TOKEN'));
    expect(printing.length).toBeGreaterThan(0); // positive control: the writing line exists
    for (const l of printing) expect(l.trimEnd().endsWith('> /work/token'), l).toBe(true);
    expect(pod.initContainers[0].image).toBe(IMAGES.pgClient);
    expect(pod.containers[0].image).toBe(IMAGES.ldap);
  });

  it('the descriptor endpoint env is the cloud-specific suffix passed in, not a literal in the renderer', () => {
    expect(engineSrc).not.toContain('core.windows.net'); // breaks if a Commercial suffix is hard-coded here (Gov would leak it)
    expect(engineSrc).not.toContain('usgovcloudapi.net');
    const gov = { ...spec(), blob: { ...spec().blob, endpoint: `https://${ACCT}.blob.${STORAGE_SUFFIX_BY_CLOUD['gcc-high']}`, suffix: STORAGE_SUFFIX_BY_CLOUD['gcc-high'] } };
    const cj = (JSON.parse(renderDicomManifest({ spec: gov, images: IMAGES, namespace: 'loom-health', postgresFqdn: 'pg.example' })) as { items: Item[] }).items.find((i) => i.kind === 'CronJob');
    const env = cj?.spec.jobTemplate.spec.template.spec.containers[0].env.find((e: { name: string }) => e.name === 'BLOB_ENDPOINT');
    expect(env.value).toBe(`https://${ACCT}.blob.core.usgovcloudapi.net`);
  });
});

describe('NetworkPolicy per engine', () => {
  const n = dicomNames(SLUG);
  const items = render();
  const arc = byKind(items, 'NetworkPolicy', n.archive).spec;
  const ldap = byKind(items, 'NetworkPolicy', n.ldap).spec;

  it('admits ONLY this tenant gateway pods and its refresher pod to the archive, on 8080 only', () => {
    expect(arc.policyTypes).toEqual(['Ingress']); // breaks if Ingress is dropped (policy would select nothing)
    expect(arc.ingress).toHaveLength(1);
    expect(arc.ingress[0].from).toEqual([{ podSelector: { matchLabels: { [GATEWAY_NAME_LABEL.key]: GATEWAY_NAME_LABEL.value, 'loom.health/tenant': SLUG } } }, { podSelector: { matchLabels: { app: n.refresher, 'loom.health/tenant': SLUG } } }]);
    expect(arc.ingress[0].ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
  });
  it('a gateway of ANOTHER tenant is not admitted: the selector carries this tenant id, not a wildcard', () => {
    // Breaks if the tenant label is dropped from the selector (every tenant gateway could then reach every archive).
    expect(JSON.stringify(arc.ingress[0].from)).toContain(`"loom.health/tenant":"${SLUG}"`);
    expect(JSON.stringify(render(OTHER).filter((i) => i.kind === 'NetworkPolicy').map((i) => i.spec.ingress[0].from))).not.toContain(SLUG);
  });
  it('HL7 (2575) and DIMSE (11112) are admitted to nobody', () => {
    const ports = JSON.stringify(arc.ingress.flatMap((r: { ports: unknown[] }) => r.ports));
    expect(ports).toContain('8080'); // positive control
    expect(ports).not.toContain('2575');
    expect(ports).not.toContain('11112');
  });
  it('the LDAP store admits only this tenant archive and refresher pods, on 389', () => {
    expect(ldap.ingress[0].ports).toEqual([{ protocol: 'TCP', port: 389 }]);
    expect(ldap.ingress[0].from.map((f: { podSelector: { matchLabels: { app: string } } }) => f.podSelector.matchLabels.app).sort()).toEqual([n.archive, n.refresher].sort());
    for (const f of ldap.ingress[0].from) expect(f.podSelector.matchLabels['loom.health/tenant']).toBe(SLUG);
  });
  it('the policies select pods the workloads actually label (a selector matching nothing would admit everything for free)', () => {
    const dep = byKind(items, 'Deployment').spec.template.metadata.labels;
    for (const [k, v] of Object.entries(arc.podSelector.matchLabels)) expect(dep[k], k).toBe(v);
    const sts = byKind(items, 'StatefulSet').spec.template.metadata.labels;
    for (const [k, v] of Object.entries(ldap.podSelector.matchLabels)) expect(sts[k], k).toBe(v);
  });
});

describe('least-privilege grant on dicom_content_hash', () => {
  it('grants SELECT, INSERT and UPDATE of last_verified_at ONLY; never DELETE, ALL, or a sha256 update', () => {
    const sql = hashGrantSteps(DB, IDN)[0]?.sql ?? '';
    expect(sql).toContain(`GRANT SELECT, INSERT ON TABLE public.dicom_content_hash TO "${IDN}"`);
    expect(sql).toContain(`GRANT UPDATE (last_verified_at) ON TABLE public.dicom_content_hash TO "${IDN}"`);
    expect(sql).not.toMatch(/DELETE|ALL|TRUNCATE|UPDATE \(sha256|blob_path/i);
    expect(CONTENT_HASH_COLUMNS).toContain('last_verified_at'); // the granted column exists in the DDL
  });
  it('refuses a name that could inject SQL', () => {
    expect(() => hashGrantSteps(DB, 'x"; DROP TABLE y; --')).toThrow(/malformed/);
    expect(() => hashGrantSteps('postgres', IDN)).toThrow(/malformed/);
    expect(() => readHashGrantSteps(DB, "x'; --")).toThrow(/malformed/);
  });
  it('the read-back SQL does not raise for a role that does not exist (CASE guards has_table_privilege)', () => {
    const sql = readHashGrantSteps(DB, IDN)[0]?.sql ?? '';
    expect((sql.match(/CASE WHEN EXISTS \(SELECT 1 FROM pg_roles/g) ?? []).length).toBe(2); // 1 would leave one query able to raise
  });
  const good: DicomAccessReadback = { roleExists: true, connectableDatabases: [DB], tablePrivileges: ['INSERT', 'SELECT'], updatableColumns: ['last_verified_at'] };
  it('assessAccess: exactly the intended access is clean, and each deviation is named', () => {
    expect(assessAccess(good, { databaseName: DB })).toEqual([]);
    expect(assessAccess({ ...good, tablePrivileges: ['DELETE', 'INSERT', 'SELECT'] }, { databaseName: DB }).join(';')).toContain('[DELETE,INSERT,SELECT]');
    expect(assessAccess({ ...good, tablePrivileges: ['SELECT'] }, { databaseName: DB }).join(';')).toContain('[SELECT]');
    expect(assessAccess({ ...good, updatableColumns: ['last_verified_at', 'sha256'] }, { databaseName: DB }).join(';')).toContain('sha256');
    expect(assessAccess({ ...good, connectableDatabases: [DB, 'lhds_other'] }, { databaseName: DB }).join(';')).toContain('lhds_other');
    expect(assessAccess({ ...good, roleExists: false }, { databaseName: DB })).toEqual(['the PostgreSQL principal does not exist']);
  });
});

// ── jobs ─────────────────────────────────────────────────────────────────────

class FakeStorage implements DicomStorageHost {
  async readPosture(): Promise<StoragePosture> {
    return {
      accountExists: true, keySource: 'Microsoft.Keyvault', cmkKeyName: tenantNames(STAMP, SLUG).keyNames[0] as string, publicNetworkAccess: 'Disabled', allowSharedKeyAccess: false,
      blobEndpoint: `https://${ACCT}.blob.core.windows.net/`, versioningEnabled: true, blobSoftDeleteEnabled: true, blobSoftDeleteDays: 30, containerSoftDeleteEnabled: true, containerExists: true, lifecycleRules: [LIFECYCLE_RULE],
    };
  }
  async ensureContainer(): Promise<void> {}
}
class FakeHashes implements ContentHashHost {
  async ensureContentHashTable(): Promise<void> {}
  async readContentHashTable() {
    return { exists: true, columns: [...CONTENT_HASH_COLUMNS], primaryKey: ['sop_instance_uid'] };
  }
}

class FakeEngine implements DicomEngineHost {
  calls: string[] = [];
  access: DicomAccessReadback = { roleExists: false, connectableDatabases: [], tablePrivileges: [], updatableColumns: [] };
  /** What ensureDatabaseAccess produces; a test sets a wrong shape to prove the read-back is not trusted blindly. */
  afterEnsure: DicomAccessReadback = { roleExists: true, connectableDatabases: [DB], tablePrivileges: ['INSERT', 'SELECT'], updatableColumns: ['last_verified_at'] };
  mode: 'created' | 'refreshed' = 'created';
  present: DicomEngineRead = { ...NONE };
  removeLeavesArchive = false;
  restarts: boolean[] = [];
  specs: DicomEngineSpec[] = [];
  async ensureDatabaseAccess(): Promise<void> {
    this.calls.push('ensureAccess');
    this.access = this.afterEnsure;
  }
  /** Set by a test to make the next read-backs throw (a real psql failure). */
  readFailure: JobFailure | undefined;
  /** What the admin-connection database probe reports after a removal; undefined = the marker is absent from the read. */
  afterRemoveDatabaseExists: boolean | undefined;
  async readDatabaseAccess(): Promise<DicomAccessReadback> {
    this.calls.push('readAccess');
    if (this.readFailure) throw this.readFailure;
    return this.access;
  }
  /** The archive schema as the database holds it. An empty database; a test sets another shape to prove each refusal. */
  schema: ArchiveSchemaReadback = { tables: [], legacyPublicTables: [], privilegeGaps: [], excess: [], sequenceGaps: [] };
  /** What ensureArchiveSchema produces. A test sets a wrong shape to prove the read-back is not trusted blindly. */
  afterSchemaEnsure: ArchiveSchemaReadback = { tables: [...ARCHIVE_TABLES], legacyPublicTables: [], privilegeGaps: [], excess: [], sequenceGaps: [] };
  async ensureArchiveSchema(): Promise<void> {
    this.calls.push('ensureSchema');
    this.schema = this.afterSchemaEnsure;
  }
  async readArchiveSchema(): Promise<ArchiveSchemaReadback> {
    this.calls.push('readSchema');
    return this.schema;
  }
  async removeDatabaseAccess(): Promise<void> {
    this.calls.push('removeAccess');
    this.access = { roleExists: false, ...(this.afterRemoveDatabaseExists === undefined ? {} : { databaseExists: this.afterRemoveDatabaseExists }), connectableDatabases: [], tablePrivileges: [], updatableColumns: [] };
  }
  async applyEngine(s: DicomEngineSpec): Promise<void> {
    this.calls.push('apply');
    this.specs.push(s);
    this.present = { archivePresent: true, ldapPresent: true, refresherPresent: true, gatewayPresent: this.present.gatewayPresent };
  }
  gatewayApplies = 0;
  async applyGateway(): Promise<void> {
    this.calls.push('applyGateway');
    this.gatewayApplies++;
    this.present = { ...this.present, gatewayPresent: true };
  }
  async rolloutGateway(): Promise<void> {
    this.calls.push('rolloutGateway');
  }
  async removeGateway(): Promise<void> {
    this.calls.push('removeGateway');
    this.present = { ...this.present, gatewayPresent: false };
  }
  async syncDescriptor(): Promise<{ mode: 'created' | 'refreshed' }> {
    this.calls.push('sync');
    return { mode: this.mode };
  }
  async rolloutArchive(_s: DicomEngineSpec, restart: boolean): Promise<void> {
    this.calls.push('rollout');
    this.restarts.push(restart);
  }
  async readEngine(): Promise<DicomEngineRead> {
    this.calls.push('readEngine');
    return this.present;
  }
  async removeEngine(): Promise<void> {
    this.calls.push('removeEngine');
    if (!this.removeLeavesArchive) this.present = { ...NONE, gatewayPresent: this.present.gatewayPresent };
  }
}

function jobsRig(opts: { manifest?: Partial<TenantManifest>; tenantStatus?: TenantDoc['status'] } = {}) {
  const stamps = new MemoryCollection<StampDoc>();
  const tenants = new MemoryCollection<TenantDoc>();
  const ts = '2026-12-01T00:00:00.000Z';
  stamps.docs.set(STAMP, { id: STAMP, displayName: 'Dev', cloud: 'commercial', region: 'eastus2', class: 'S', status: 'healthy', baseUrl: 'https://x.example', engineVersions: {}, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  tenants.docs.set(SLUG, { id: SLUG, displayName: 'Acme', stampId: STAMP, status: opts.tenantStatus ?? 'active', quotas: { maxRequestsPerMinute: 600, maxStorageGiB: 100 }, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  const manifest = { pixelAccountId: `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/${stampResourceGroup(STAMP, 'eastus2')}/providers/Microsoft.Storage/storageAccounts/${ACCT}`, pixelAccountName: ACCT, identityPrincipalId: PRINCIPAL, identityClientId: CLIENT, ...opts.manifest } as TenantManifest;
  const arm = { getTenantManifest: async () => ({ state: 'found' as const, value: manifest }) } as unknown as TenantArm;
  const engine = new FakeEngine();
  const runner = new JobRunner(new MemoryCollection<JobDoc>(), async (_t, i) => i === SLUG, () => {});
  for (const h of dicomEngineHandlers({ stamps, tenants, arm, storage: new FakeStorage(), hashes: new FakeHashes(), engine })) runner.register(h);
  const run = async (kind: string, key: string, input: Record<string, unknown> = {}) => {
    const { job } = await runner.submit({ kind, subjectType: 'tenant', subjectId: SLUG, idempotencyKey: key, input, requestedBy: 't' });
    await runner.idle();
    return runner.get(job.id);
  };
  return { engine, run, tenants };
}

describe('dicom-tenant.ensure-engine', () => {
  it('first run: access, apply, descriptor, then a RESTART of the archive (the new descriptor needs the AE rebound), in that order', async () => {
    const { engine, run } = jobsRig();
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(engine.calls).toEqual(['readAccess', 'ensureAccess', 'readAccess', 'readSchema', 'ensureSchema', 'readSchema', 'apply', 'sync', 'rollout', 'applyGateway', 'rolloutGateway', 'readEngine']);
    expect(engine.restarts).toEqual([true]); // breaks if a freshly created descriptor does not restart the archive
    expect(engine.specs[0]?.identity).toEqual({ name: IDN, clientId: CLIENT, principalId: PRINCIPAL });
    expect(engine.specs[0]?.blob.endpoint).toBe(`https://${ACCT}.blob.core.windows.net`);
    const steps = job.receipts.map((r) => r.step);
    expect(steps).toEqual(expect.arrayContaining(['container.unchanged', 'access.ensured', 'access.readback', 'archive.schema.ensured', 'archive.schema.readback', 'engine.applied', 'descriptor.synced', 'engine.readback']));
    expect(JSON.stringify(job.receipts)).not.toMatch(/password|eyJ|token=|sig=/i);
  });

  it('self-heal: a second run with access in place and a refreshed descriptor does NOT re-grant and does NOT restart the archive', async () => {
    const { engine, run } = jobsRig();
    await run(ENSURE_ENGINE_KIND, 'k1');
    engine.calls.length = 0;
    engine.restarts.length = 0;
    engine.mode = 'refreshed';
    const job = await run(ENSURE_ENGINE_KIND, 'k2');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(engine.calls).not.toContain('ensureAccess'); // breaks if it re-grants every time
    expect(engine.calls).toContain('apply'); // re-applied: an engine object deleted out of band comes back
    expect(engine.restarts).toEqual([false]); // breaks if every refresh restarts the archive (it would drop STOWs in flight)
  });

  it('fails closed, applying NOTHING, when the access read-back shows more than the intended privileges', async () => {
    const { engine, run } = jobsRig();
    engine.afterEnsure = { roleExists: true, connectableDatabases: [DB], tablePrivileges: ['DELETE', 'INSERT', 'SELECT'], updatableColumns: ['last_verified_at'] };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.error?.code).toBe('readback_mismatch');
    expect(job.error?.message).toContain('[DELETE,INSERT,SELECT]');
    expect(engine.calls).not.toContain('apply'); // breaks if the engine is delivered on an unproven grant
  });

  it('archive schema: runs AFTER the access grant and BEFORE the engine is applied (red if the archive can start on an empty database)', async () => {
    const { engine, run } = jobsRig();
    await run(ENSURE_ENGINE_KIND, 'k1');
    expect(engine.calls.indexOf('ensureSchema')).toBeGreaterThan(engine.calls.indexOf('ensureAccess'));
    expect(engine.calls.indexOf('ensureSchema')).toBeLessThan(engine.calls.indexOf('apply'));
  });

  it('archive schema: a database that already holds exactly this schema with the grants is NOT re-applied (self-heal never re-runs DDL)', async () => {
    const { engine, run } = jobsRig();
    engine.schema = { tables: [...ARCHIVE_TABLES], legacyPublicTables: [], privilegeGaps: [], excess: [], sequenceGaps: [] };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(engine.calls).not.toContain('ensureSchema'); // breaks if every ensure re-applies
    expect(engine.calls).toContain('apply'); // positive control: the job still delivered the engine
  });

  it('archive schema: present but a grant is missing re-applies the step ONCE (the step is idempotent), then reads back clean', async () => {
    const { engine, run } = jobsRig();
    engine.schema = { tables: [...ARCHIVE_TABLES], legacyPublicTables: [], privilegeGaps: ['patient:DELETE'], excess: [], sequenceGaps: [] };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(engine.calls.filter((c) => c === 'ensureSchema')).toHaveLength(1);
    expect(JSON.stringify(job.receipts)).toContain('tables=41/41');
  });

  it('archive schema: ANOTHER table set (partial, or another version) is refused untouched: no ensure, no engine, a message that says nothing was altered', async () => {
    const { engine, run } = jobsRig();
    engine.schema = { tables: ARCHIVE_TABLES.slice(1), legacyPublicTables: [], privilegeGaps: [], excess: [], sequenceGaps: [] }; // one table short of the version
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.error?.code).toBe('archive_schema_conflict');
    expect(job.error?.message).toContain('NOT altered');
    expect(engine.calls).not.toContain('ensureSchema'); // breaks if a partial schema is "completed" by running the create script over it
    expect(engine.calls).not.toContain('apply');
  });

  it('archive schema: archive tables left in public by an earlier release are refused untouched (legacy_public): no ensure, no engine, nothing moved', async () => {
    const { engine, run } = jobsRig();
    engine.schema = { tables: [], legacyPublicTables: ['patient', 'study'], privilegeGaps: [], excess: [], sequenceGaps: [] };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.error?.code).toBe('archive_schema_legacy_public');
    expect(job.error?.message).toContain('Nothing was moved');
    expect(engine.calls).not.toContain('ensureSchema'); // breaks if a fresh schema is created beside live data in public
    expect(engine.calls).not.toContain('apply');
  });

  it('archive schema: the dcm4chee schema present AND stale public copies is NOT refused (the own schema is authoritative)', async () => {
    const { engine, run } = jobsRig();
    engine.schema = { tables: [...ARCHIVE_TABLES], legacyPublicTables: ['patient'], privilegeGaps: [], excess: [], sequenceGaps: [] };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
  });

  it('archive schema: a read-back that still shows a missing grant after the ensure fails closed, delivering no engine', async () => {
    const { engine, run } = jobsRig();
    engine.afterSchemaEnsure = { tables: [...ARCHIVE_TABLES], legacyPublicTables: [], privilegeGaps: ['instance:INSERT'], excess: [], sequenceGaps: [] };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.error?.code).toBe('readback_mismatch');
    expect(job.error?.message).toContain('instance:INSERT');
    expect(engine.calls).not.toContain('apply');
  });

  it('archive schema: an over-grant (TRUNCATE) read back after the ensure fails closed', async () => {
    const { engine, run } = jobsRig();
    engine.afterSchemaEnsure = { tables: [...ARCHIVE_TABLES], legacyPublicTables: [], privilegeGaps: [], excess: ['patient:TRUNCATE'], sequenceGaps: [] };
    expect((await run(ENSURE_ENGINE_KIND, 'k1')).error?.message).toContain('more than DML');
    expect(engine.calls).not.toContain('apply');
  });

  it('refuses a tenant manifest without the DICOM identity, naming the redeploy, delivering nothing', async () => {
    const { engine, run } = jobsRig({ manifest: { identityClientId: undefined } });
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.error?.code).toBe('tenant_manifest_dicom_identity_missing');
    expect(job.error?.message).toContain('tenant.create');
    expect(engine.calls).toEqual([]);
  });

  it('refuses a malformed client id (not a GUID) rather than rendering it into a ServiceAccount annotation', async () => {
    const { engine, run } = jobsRig({ manifest: { identityClientId: 'not-a-guid' } });
    expect((await run(ENSURE_ENGINE_KIND, 'k1')).error?.code).toBe('tenant_manifest_dicom_identity_missing');
    expect(engine.calls).toEqual([]);
  });

  it('a destroying tenant is not given an engine', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    expect((await run(ENSURE_ENGINE_KIND, 'k1')).error?.code).toBe('tenant_not_active');
    expect(engine.calls).toEqual([]);
  });

  it('an engine whose objects do not read back after the apply fails the job', async () => {
    const { engine, run } = jobsRig();
    engine.applyEngine = async () => {
      engine.calls.push('apply');
    };
    const job = await run(ENSURE_ENGINE_KIND, 'k1');
    expect(job.error?.code).toBe('readback_mismatch');
  });
});

describe('dicom-tenant.teardown', () => {
  it('removes the engine, reads it back, THEN removes the principal, in that order', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(engine.calls).toEqual(['removeGateway', 'removeEngine', 'readEngine', 'removeAccess', 'readAccess']); // breaks if the principal is dropped while the engine may still use it
  });
  it('an engine object left behind fails closed and the principal is KEPT', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    engine.removeLeavesArchive = true;
    engine.present = { ...NONE, archivePresent: true };
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.error?.code).toBe('teardown_incomplete');
    expect(engine.calls).not.toContain('removeAccess');
  });
  it('refuses a tenant that is not destroying, and a wrong confirmation, changing nothing', async () => {
    const a = jobsRig({ tenantStatus: 'active' });
    expect((await a.run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG })).error?.code).toBe('tenant_not_destroying');
    expect(a.engine.calls).toEqual([]);
    const b = jobsRig({ tenantStatus: 'destroying' });
    expect((await b.run(TEARDOWN_KIND, 'd1', { confirmTenantId: 'someone-else' })).error?.code).toBe('confirmation_mismatch');
    expect(b.engine.calls).toEqual([]);
  });
  it('a principal that still exists after removal fails the job (the read-back is not trusted blindly)', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    engine.removeDatabaseAccess = async () => {
      engine.calls.push('removeAccess');
    };
    engine.access = { roleExists: true, connectableDatabases: [DB], tablePrivileges: [], updatableColumns: [] };
    expect((await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG })).error?.code).toBe('teardown_incomplete');
  });
});

// ── host (kubectl through runCommand) ────────────────────────────────────────

const TARGET: EngineTarget = { resourceGroup: 'rg-x', cluster: 'aks-x', postgresFqdn: 'pg.example.postgres.database.azure.com', pgAdminName: 'lhds-pg-admin' };

const podSection = (name: string, phase: string, text: string): string => `=== POD ${name} PHASE ${phase}
${text}
`;

function hostRig(script: (cmd: string) => { exitCode: number; logs: string }, log?: (event: string, fields: Record<string, string | number>) => void) {
  const cmds: string[] = [];
  const run: AksRunCommand = {
    run: async (_t, cmd) => {
      cmds.push(cmd);
      return script(cmd);
    },
  };
  const pgSteps: PgStep[][] = [];
  const pg: PgSqlRunner = {
    runPgJob: async (_t, steps) => {
      pgSteps.push(steps);
      return 'LOOM_ROLE_EXISTS=t\nLOOM_ROLE_DB=' + DB + '\nLOOM_PRIV=INSERT\nLOOM_PRIV=SELECT\nLOOM_COLUPD=last_verified_at\nLOOM_PG_DONE=1';
    },
  };
  const host = new RunCommandDicomEngineHost({ run, target: async () => TARGET, pg, images: IMAGES, pdpUrl: PDP_URL, sleep: async () => {}, jobPollMs: 0, jobMaxPolls: 3, ...(log ? { log } : {}) });
  return { host, cmds, pgSteps };
}

describe('RunCommandDicomEngineHost', () => {
  const n = dicomNames(SLUG);

  it('apply: the LDAP secret is generated IN the pod, only if absent; no secret value is in the command text', async () => {
    const { host, cmds } = hostRig(() => ({ exitCode: 0, logs: 'LOOM_APPLIED=1' }));
    await host.applyEngine(spec());
    const c = cmds[0] ?? '';
    expect(c).toContain(`kubectl get secret/${n.ldapSecret} -n loom-health --ignore-not-found -o name`); // the existence check: breaks if the secret is re-created (rotated) every run
    expect(c).toContain('/dev/urandom'); // generated in the pod
    expect(c.indexOf('kubectl create secret')).toBeLessThan(c.indexOf('kubectl apply -f -')); // the pods that mount it must find it
    expect(c).toContain(`kubectl rollout status statefulset/${n.ldap}`);
    expect(c).not.toMatch(/--from-literal=rootpass=[A-Za-z0-9]{8,}/); // the value is "$P", never a literal
  });

  it('apply: a failure before the apply marker is "apply failed"; after it, "LDAP rollout failed, cause not established"', async () => {
    await expect(hostRig(() => ({ exitCode: 1, logs: 'error: boom' })).host.applyEngine(spec())).rejects.toMatchObject({ code: 'dicom_apply_failed' });
    const r = hostRig(() => ({ exitCode: 1, logs: 'LOOM_APPLIED=1\ntimed out' }));
    await expect(r.host.applyEngine(spec())).rejects.toMatchObject({ code: 'dicom_ldap_rollout_failed' });
  });

  it('apply: a Kubernetes refusal is reported as permission, naming what the control plane holds', async () => {
    const r = hostRig(() => ({ exitCode: 1, logs: 'Error from server (Forbidden): secrets is forbidden' }));
    await expect(r.host.applyEngine(spec())).rejects.toMatchObject({ code: 'permission' });
  });

  it('descriptor: runs a Job FROM the delivery CronJob (the refresher pod template with reload=never) and returns the mode it printed', async () => {
    const out = (mode: string) => (cmd: string) => {
      if (cmd.includes('kubectl get job/')) return { exitCode: 0, logs: 'SUCCEEDED=1 FAILED= JOBFAILED=' };
      if (cmd.includes('kubectl logs')) return { exitCode: 0, logs: `${podSection('p1', 'Succeeded', `LOOM_TOKEN_WRITTEN=1\nLOOM_DESCRIPTOR=${mode}\nLOOM_CREDENTIAL_READBACK=1\nLOOM_AE_BOUND=1`)}` };
      return { exitCode: 0, logs: '' };
    };
    const a = hostRig(out('created'));
    expect(await a.host.syncDescriptor(spec())).toEqual({ mode: 'created' });
    expect(a.cmds[0]).toMatch(new RegExp(`^kubectl create job ${n.refresher}-[0-9a-f]{6} --from=cronjob/${n.delivery} -n loom-health$`));
    expect(a.cmds.some((c) => c.startsWith('kubectl delete job/'))).toBe(true); // the one-shot Job is cleaned up
    expect(await hostRig(out('refreshed')).host.syncDescriptor(spec())).toEqual({ mode: 'refreshed' });
  });

  it('descriptor: a Job that succeeded but printed no read-back markers is NOT accepted (green over nothing)', async () => {
    const r = hostRig((cmd) => {
      if (cmd.includes('kubectl get job/')) return { exitCode: 0, logs: 'SUCCEEDED=1 FAILED= JOBFAILED=' };
      if (cmd.includes('kubectl logs')) return { exitCode: 0, logs: podSection('p1', 'Succeeded', 'LOOM_DESCRIPTOR=created') };
      return { exitCode: 0, logs: '' };
    });
    await expect(r.host.syncDescriptor(spec())).rejects.toMatchObject({ code: 'dicom_descriptor_unproven' });
  });

  it('descriptor: a failed Job reports its output with any JWT masked', async () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln';
    const r = hostRig((cmd) => {
      if (cmd.includes('kubectl get job/')) return { exitCode: 0, logs: 'SUCCEEDED= FAILED=3 JOBFAILED=True' };
      if (cmd.includes('kubectl logs')) return { exitCode: 0, logs: podSection('p1', 'Failed', `FAIL the credential read back differs ${jwt}`) };
      return { exitCode: 0, logs: '' };
    });
    const e = await r.host.syncDescriptor(spec()).catch((x: JobFailure) => x);
    expect((e as JobFailure).code).toBe('dicom_descriptor_unproven');
    expect((e as JobFailure).message).toContain('<jwt>');
    expect((e as JobFailure).message).not.toContain(jwt);
  });

  it('descriptor: the failure carries the TAIL of EVERY pod (not the head of one), redacted, in the error and in a log line', async () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln';
    const noise = '[pod/p1/token] Connecting to login.microsoftonline.com (20.190.155.1:443)\n'.repeat(30); // > the old 400-char head
    const logs =
      podSection('p1', 'Failed', `${noise}[pod/p1/sync] FAIL LDAP did not return the AE within 240s`) +
      podSection('p2', 'Failed', `${noise}[pod/p2/sync] FAIL ldapsearch exited 255 token=${jwt} access_token=aaaaaaaaaaaaaaaa dcmProperty: credential=SECRETVALUE99`);
    const cmds: string[] = [];
    const lines: Array<{ event: string; fields: Record<string, string | number> }> = [];
    const r = hostRig((cmd) => {
      cmds.push(cmd);
      if (cmd.includes('kubectl get job/')) return { exitCode: 0, logs: 'SUCCEEDED= FAILED=3 JOBFAILED=True' };
      if (cmd.includes('kubectl logs')) return { exitCode: 0, logs };
      return { exitCode: 0, logs: '' };
    }, (event, fields) => lines.push({ event, fields }));
    const e = (await r.host.syncDescriptor(spec()).catch((x: JobFailure) => x)) as JobFailure;
    expect(e.message).toContain('p1=Failed, p2=Failed'); // every pod, by name
    expect(e.message).toContain('FAIL LDAP did not return the AE within 240s'); // pod 1's tail
    expect(e.message).toContain('FAIL ldapsearch exited 255'); // pod 2's tail
    for (const secret of [jwt, 'aaaaaaaaaaaaaaaa', 'SECRETVALUE99']) expect(e.message).not.toContain(secret);
    const logged = lines.find((l) => l.event === 'dicom_engine.descriptor_failed');
    expect(logged?.fields.pods).toBe('p1:Failed,p2:Failed');
    expect(String(logged?.fields.tail)).toContain('FAIL ldapsearch exited 255');
    for (const secret of [jwt, 'aaaaaaaaaaaaaaaa', 'SECRETVALUE99']) expect(String(logged?.fields.tail)).not.toContain(secret);
    // the capture command asks for EVERY pod and the init containers, with a bounded tail
    const cap = cmds.find((c) => c.includes('kubectl logs')) ?? '';
    expect(cap).toContain('-l job-name=');
    expect(cap).toContain('--all-containers --prefix');
    expect(cap).toContain(`tail -c ${POD_LOG_TAIL_BYTES}`);
    expect(cap).not.toContain('kubectl logs -n loom-health job/'); // the single-pod form that hid the cause
  });

  it('descriptor: one failed pod is NOT terminal; the Job is only judged failed on its own Failed condition, and a retry that succeeds is accepted', async () => {
    let polls = 0;
    const r = hostRig((cmd) => {
      if (cmd.includes('kubectl get job/')) {
        polls += 1;
        return { exitCode: 0, logs: polls === 1 ? 'SUCCEEDED= FAILED=1 JOBFAILED=' : 'SUCCEEDED=1 FAILED=1 JOBFAILED=' }; // attempt 1 failed, attempt 2 running, then done
      }
      if (cmd.includes('kubectl logs')) {
        return { exitCode: 0, logs: podSection('p1', 'Failed', 'LOOM_DESCRIPTOR=created\nFAIL reload') + podSection('p2', 'Succeeded', 'LOOM_DESCRIPTOR=refreshed\nLOOM_CREDENTIAL_READBACK=1\nLOOM_AE_BOUND=1') };
      }
      return { exitCode: 0, logs: '' };
    });
    expect(await r.host.syncDescriptor(spec())).toEqual({ mode: 'refreshed' }); // markers come from the pod that SUCCEEDED
    expect(polls).toBe(2);
  });

  it('descriptor: markers printed by a FAILED pod are not proof even when the Job succeeded without printing them', async () => {
    const r = hostRig((cmd) => {
      if (cmd.includes('kubectl get job/')) return { exitCode: 0, logs: 'SUCCEEDED=1 FAILED=1 JOBFAILED=' };
      if (cmd.includes('kubectl logs')) {
        return { exitCode: 0, logs: podSection('p1', 'Failed', 'LOOM_DESCRIPTOR=created\nLOOM_CREDENTIAL_READBACK=1\nLOOM_AE_BOUND=1') + podSection('p2', 'Succeeded', 'nothing useful') };
      }
      return { exitCode: 0, logs: '' };
    });
    await expect(r.host.syncDescriptor(spec())).rejects.toMatchObject({ code: 'dicom_descriptor_unproven' });
  });

  it('archive rollout restarts ONLY when asked', async () => {
    const a = hostRig(() => ({ exitCode: 0, logs: '' }));
    await a.host.rolloutArchive(spec(), true);
    await a.host.rolloutArchive(spec(), false);
    expect(a.cmds[0]).toContain(`kubectl rollout restart deployment/${n.archive}`);
    expect(a.cmds[1]).not.toContain('rollout restart');
    expect(a.cmds[1]).toContain(`kubectl rollout status deployment/${n.archive}`); // positive control: it still waits
  });

  it('remove: deletes every object and fails closed when one is still listed afterwards', async () => {
    const ok = hostRig(() => ({ exitCode: 0, logs: '' }));
    await ok.host.removeEngine(SLUG);
    for (const obj of [`cronjob/${n.refresher}`, `cronjob/${n.delivery}`, `statefulset/${n.ldap}`, `deployment/${n.archive}`, `networkpolicy/${n.archive}`, `networkpolicy/${n.ldap}`, `secret/${n.ldapSecret}`, `pvc/${n.storageClaim}`]) {
      expect(ok.cmds[0], obj).toContain(obj);
    }
    expect(ok.cmds[0]).toContain('loom.health/component=ldap'); // the StatefulSet PVCs are not deleted with it
    const left = hostRig((cmd) => (cmd.startsWith('kubectl get') ? { exitCode: 0, logs: `deployment.apps/${n.archive}\n` } : { exitCode: 0, logs: '' }));
    await expect(left.host.removeEngine(SLUG)).rejects.toMatchObject({ code: 'teardown_incomplete' });
  });

  it('read: reports which of the three objects exist, by exact name (a prefix match would credit another tenant)', async () => {
    const r = hostRig(() => ({ exitCode: 0, logs: `deployment.apps/${n.archive}\ncronjob.batch/${n.refresher}-extra\n` }));
    expect(await r.host.readEngine(SLUG)).toEqual({ ...NONE, archivePresent: true });
  });

  it('PostgreSQL: ensure sends the principal steps AND the grant in one job; read parses the markers', async () => {
    const r = hostRig(() => ({ exitCode: 0, logs: '' }));
    await r.host.ensureDatabaseAccess({ tenantId: SLUG, databaseName: DB, roleName: IDN, principalId: PRINCIPAL });
    const sql = (r.pgSteps[0] ?? []).map((s) => s.sql).join('\n');
    expect(sql).toContain('pgaadauth_create_principal_with_oid');
    expect(sql).toContain('GRANT UPDATE (last_verified_at)');
    expect(await r.host.readDatabaseAccess(SLUG, IDN, DB)).toEqual({ roleExists: true, connectableDatabases: [DB], tablePrivileges: ['INSERT', 'SELECT'], updatableColumns: ['last_verified_at'] });
  });

  it('PostgreSQL: a read-back that printed no LOOM_ROLE_EXISTS is "not established", not "absent"', async () => {
    const run: AksRunCommand = { run: async () => ({ exitCode: 0, logs: '' }) };
    const host = new RunCommandDicomEngineHost({ run, target: async () => TARGET, pg: { runPgJob: async () => 'LOOM_PG_DONE=1' }, images: IMAGES, pdpUrl: PDP_URL });
    await expect(host.readDatabaseAccess(SLUG, IDN, DB)).rejects.toMatchObject({ code: 'pg_job_unproven' });
  });

  it('refuses a tag-pinned image (a digest is the only thing that cannot move under a running tenant)', () => {
    expect(() => new RunCommandDicomEngineHost({ run: { run: async () => ({ exitCode: 0, logs: '' }) }, target: async () => TARGET, pg: { runPgJob: async () => '' }, images: { ...IMAGES, archive: 'acr.example/loom-health-dicom:5.35.2' }, pdpUrl: PDP_URL })).toThrow(/pinned by digest/);
  });

  it('applyScript refuses a manifest containing the heredoc delimiter', () => {
    expect(() => applyScript('x LOOM_MANIFEST_EOF y', { namespace: 'ns', ldapSecret: 's', ldap: 'l', rolloutSeconds: 1 })).toThrow(/delimiter/);
  });
});

describe('loadDicomEngineConfig', () => {
  const env = (e: Record<string, string>) => e as NodeJS.ProcessEnv;
  it('is OFF (undefined) with neither image set: the default state of every deploy', () => {
    expect(loadDicomEngineConfig('commercial', env({}))).toBeUndefined();
  });
  const all = { LOOM_HEALTH_CP_DICOM_IMAGE: IMAGES.archive, LOOM_HEALTH_CP_DICOM_LDAP_IMAGE: IMAGES.ldap, LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE: IMAGES.gateway };
  it('is ON with all three digest-pinned images', () => {
    expect(loadDicomEngineConfig('commercial', env(all))).toEqual({ archiveImage: IMAGES.archive, ldapImage: IMAGES.ldap, gatewayImage: IMAGES.gateway });
  });
  it('refuses any one or two images without the third, naming exactly the missing variable (two images are NOT enough)', () => {
    expect(() => loadDicomEngineConfig('commercial', env({ LOOM_HEALTH_CP_DICOM_IMAGE: IMAGES.archive }))).toThrow(/LOOM_HEALTH_CP_DICOM_LDAP_IMAGE, LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE/);
    // breaks if the gateway image is dropped from the check: archive + ldap would then start a host with no gateway image
    const { LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE: _g, ...two } = all;
    expect(() => loadDicomEngineConfig('commercial', env(two))).toThrow(/missing: LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE$/);
    const { LOOM_HEALTH_CP_DICOM_LDAP_IMAGE: _l, ...other } = all;
    expect(() => loadDicomEngineConfig('commercial', env(other))).toThrow(/missing: LOOM_HEALTH_CP_DICOM_LDAP_IMAGE$/);
  });
  it('refuses a tag reference', () => {
    expect(() => loadDicomEngineConfig('commercial', env({ ...all, LOOM_HEALTH_CP_DICOM_IMAGE: 'r/x:1' }))).toThrow(/pinned by digest/);
  });
  it('refuses a TAG gateway image, naming the gateway variable', () => {
    expect(() => loadDicomEngineConfig('commercial', env({ ...all, LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE: 'acr.example/loom-health-dicom-gateway:1.0' }))).toThrow(/LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE must be pinned by digest/);
  });
});

describe('chain kind', () => {
  it('tenant.create chains ensure-engine when an engine host exists, ensure-storage otherwise (the kinds are different strings)', () => {
    expect(dicomEnsureKind(true)).toBe(ENSURE_ENGINE_KIND); // breaks if the engine is never chained: auto-bind would need a user step
    expect(dicomEnsureKind(false)).toBe('dicom-tenant.ensure-storage');
    expect(dicomEnsureKind(true)).not.toBe(dicomEnsureKind(false));
  });
});

describe('compose wiring', () => {
  const build = (engine: DicomEngineHost | undefined) =>
    compose({
      stores: memoryStores(),
      auth: { authorityHost: AUTHORITY, entraTenantId: TENANT, audiences: [AUDIENCE], allowedCallerAppIds: [ADMIN_APP], keyResolver: testKeyResolver },
      sloAvailabilityTarget: 0.999,
      log: () => {},
      tenantArm: {} as TenantArm,
      dicom: { storage: new FakeStorage(), hashes: new FakeHashes(), ...(engine ? { engine } : {}) },
    });
  it('registers ensure-engine and teardown only when the engine host is supplied; ensure-storage stays either way', () => {
    const on = build(new FakeEngine()).jobs.kinds();
    const off = build(undefined).jobs.kinds();
    expect(on).toEqual(expect.arrayContaining([ENSURE_ENGINE_KIND, TEARDOWN_KIND, 'dicom-tenant.ensure-storage']));
    expect(off).toContain('dicom-tenant.ensure-storage'); // positive control for the absence checks
    expect(off).not.toContain(ENSURE_ENGINE_KIND);
    expect(off).not.toContain(TEARDOWN_KIND);
  });
});

describe('flag OFF at compose level (no engine host)', () => {
  it('tenant.create chains ensure-storage, keeps its handler, and registers neither ensure-engine nor teardown', async () => {
    const stores = memoryStores();
    const ts = '2026-12-01T00:00:00.000Z';
    stores.tenants.docs.set(SLUG, { id: SLUG, displayName: 'Acme', stampId: STAMP, status: 'active', quotas: { maxRequestsPerMinute: 600, maxStorageGiB: 100 }, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' } as TenantDoc);
    const c = compose({
      stores,
      auth: { authorityHost: AUTHORITY, entraTenantId: TENANT, audiences: [AUDIENCE], allowedCallerAppIds: [ADMIN_APP], keyResolver: testKeyResolver },
      sloAvailabilityTarget: 0.999,
      log: () => {},
      tenantArm: {} as TenantArm,
      dicom: { storage: new FakeStorage(), hashes: new FakeHashes() },
    });
    const kinds = c.jobs.kinds();
    expect(kinds).toContain('dicom-tenant.ensure-storage'); // breaks if the storage handler is dropped when the flag is off
    expect(kinds).not.toContain(ENSURE_ENGINE_KIND);
    expect(kinds).not.toContain(TEARDOWN_KIND);
    expect(c.dicomChain).toBeDefined();
    const { jobId } = await c.dicomChain!.submitEnsure(SLUG, 'dicom-create-1');
    // Breaks if compose picks ensure-engine with the flag off (the job kind would then be unregistered and never run).
    expect((await c.jobs.get(jobId))?.kind).toBe('dicom-tenant.ensure-storage');
    expect(c.dicomChain!.kind).toBe('dicom-tenant.ensure-storage');
  });
});

describe('teardown of a tenant created before this PR (flag on)', () => {
  it('role absent from the start and no engine objects: teardown succeeds and removes nothing it cannot find', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    expect(engine.access.roleExists).toBe(false); // the precondition: no principal was ever created
    expect(engine.present).toEqual(NONE);
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(job.receipts.find((r) => r.step === 'dicom.access.removed')?.detail).toContain('exists=false');
  });
  it('the removal SQL cannot error on a missing role: every DROP / REASSIGN sits inside an IF EXISTS (pg_roles) guard', () => {
    const r = hostRigForRemoval();
    return r.then((steps) => {
      const sql = steps.map((s) => s.sql);
      expect(sql.length).toBeGreaterThan(0); // positive control: steps were produced
      for (const s of sql) {
        expect(s).toMatch(/DROP|REASSIGN/);
        expect(s).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = '/); // breaks if a bare DROP ROLE is issued: it errors on an absent role
        expect(s).not.toMatch(/REVOKE/);
      }
      // The tenant database step is skipped when the database is already gone.
      expect(steps.some((s) => s.requireDb === DB)).toBe(true);
    });
  });
});

async function hostRigForRemoval(): Promise<PgStep[]> {
  const seen: PgStep[][] = [];
  const host = new RunCommandDicomEngineHost({ run: { run: async () => ({ exitCode: 0, logs: '' }) }, target: async () => TARGET, pg: { runPgJob: async (_t, steps) => { seen.push(steps); return 'LOOM_PG_DONE=1'; } }, images: IMAGES, pdpUrl: PDP_URL });
  await host.removeDatabaseAccess(SLUG, IDN, DB);
  return seen[0] ?? [];
}

describe('teardown of a tenant whose database was never created (#5633)', () => {
  it('database_exists=false: teardown succeeds and the receipt records outcome=not_found', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    engine.afterRemoveDatabaseExists = false;
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    // Breaks if the not_found receipt is removed, or if it is emitted for a database that exists (next test).
    const d = job.receipts.find((r) => r.step === 'dicom.access.removed')?.detail ?? '';
    expect(d).toContain('outcome=not_found');
    expect(d).toContain('database_exists=false');
  });
  it('positive control: an existing database is NOT reported not_found', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    engine.afterRemoveDatabaseExists = true;
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    const d = job.receipts.find((r) => r.step === 'dicom.access.removed')?.detail ?? '';
    expect(d).toContain('database_exists=true');
    expect(d).not.toContain('not_found');
  });
  it('a real connection failure in the read-back fails the job closed with the true message', async () => {
    const { engine, run } = jobsRig({ tenantStatus: 'destroying' });
    engine.readFailure = new JobFailure('pg_job_failed', 'psql: error: connection to server failed: timeout expired');
    const job = await run(TEARDOWN_KIND, 'd1', { confirmTenantId: SLUG });
    expect(job.state).toBe('failed');
    expect(JSON.stringify(job.error)).toContain('timeout expired');
  });
});

describe('W3-4 delivery vs refresh, and archive boot readiness (#5555, probe 47407995974)', () => {
  const items = render();
  const n = dicomNames(SLUG);
  const cron = (name: string) => items.find((i) => i.kind === 'CronJob' && i.metadata.name === name) as Item;
  const envOf = (c: Item) => Object.fromEntries((c.spec.jobTemplate.spec.template.spec.containers[0].env as Array<{ name: string; value?: string }>).map((e) => [e.name, e.value]));

  it('the DELIVERY template says never, the CronJob refresher says always (red if either flips or the env is dropped: value would be undefined)', () => {
    expect(envOf(cron(n.delivery)).LOOM_DESCRIPTOR_RELOAD).toBe('never');
    expect(envOf(cron(n.refresher)).LOOM_DESCRIPTOR_RELOAD).toBe('always');
  });

  it('the delivery template is SUSPENDED and the refresher is not; the one-shot is created from the delivery template, never the refresher', async () => {
    expect(cron(n.delivery).spec.suspend).toBe(true);
    expect(cron(n.refresher).spec.suspend).not.toBe(true);
    expect(cron(n.refresher).spec.schedule).toBe(REFRESH_SCHEDULE);
    const cmds: string[] = [];
    const r = hostRig((cmd) => {
      cmds.push(cmd);
      if (cmd.includes('kubectl get job/')) return { exitCode: 0, logs: 'SUCCEEDED=1 FAILED= JOBFAILED=' };
      if (cmd.includes('kubectl logs')) return { exitCode: 0, logs: podSection('p1', 'Succeeded', 'LOOM_DESCRIPTOR=refreshed\nLOOM_CREDENTIAL_READBACK=1\nLOOM_AE_BOUND=1') };
      return { exitCode: 0, logs: '' };
    });
    await r.host.syncDescriptor(spec());
    const create = cmds.find((c) => c.startsWith('kubectl create job')) as string;
    expect(create).toContain(`--from=cronjob/${n.delivery}`);
    expect(create).not.toContain(`--from=cronjob/${n.refresher} `);
  });

  it('delivery and refresher pods differ ONLY in the reload mode (red if the delivery pod drifts, e.g. loses the token init container)', () => {
    const strip = (c: Item) => JSON.stringify(c.spec.jobTemplate.spec.template.spec).replace(/"LOOM_DESCRIPTOR_RELOAD","value":"(?:always|never)"/, 'X');
    expect(strip(cron(n.delivery))).toBe(strip(cron(n.refresher)));
    expect(cron(n.delivery).spec.jobTemplate.spec.template.metadata.labels.app).toBe(n.refresher); // the NetworkPolicies admit this label
  });

  it('archive probes: timeoutSeconds >= 10 on BOTH (the K8s default 1 s failed the first DB count), and a startupProbe that allows >= 600 s of boot', () => {
    const arc = byKind(items, 'Deployment').spec.template.spec.containers[0];
    for (const k of ['readinessProbe', 'startupProbe']) {
      expect(arc[k].httpGet.path, k).toBe('/dcm4chee-arc/aets/DCM4CHEE/rs/instances/count');
      expect(arc[k].timeoutSeconds, `${k}.timeoutSeconds (undefined = default 1 s)`).toBeGreaterThanOrEqual(10);
    }
    expect(arc.startupProbe.failureThreshold * arc.startupProbe.periodSeconds).toBeGreaterThanOrEqual(600);
    expect(arc.readinessProbe.initialDelaySeconds).toBeUndefined(); // startupProbe now gates the boot
  });

  it('the chart carries the same probe timeouts and failure thresholds as the renderer (red if one drifts)', () => {
    const tpl = read(resolve(chartDir, 'chart/templates/workloads.tpl'));
    const arc = byKind(items, 'Deployment').spec.template.spec.containers[0];
    for (const k of ['startupProbe', 'readinessProbe']) {
      const f = new RegExp(`${k}:\\n[^]*?failureThreshold: (\\d+)`).exec(tpl);
      expect(f, `${k} in the chart`).not.toBeNull();
      expect(Number(f?.[1])).toBe(arc[k].failureThreshold);
      const t = new RegExp(`${k}:\\n[^]*?timeoutSeconds: (\\d+)`).exec(tpl);
      expect(Number(t?.[1])).toBe(arc[k].timeoutSeconds);
    }
  });
});
