// W3-2: DICOM tenant storage (layout, cloud suffix, posture assessment, ensure-storage job, ARM adapter).
//
// assertion-design.md: each load-bearing assertion names the value that breaks it. The bicep-source tests lift
// their literals out of tenant.bicep at runtime. LHDS_TENANT_BICEP points them at a sandbox copy (temp/) for a
// mutation run; product code never reads it.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  assessPosture,
  CONTENT_HASH_COLUMNS,
  CONTENT_HASH_TABLE,
  contentHashSteps,
  dicomBlobEndpoint,
  dicomBlobPath,
  dicomTenantHandlers,
  ENSURE_STORAGE_KIND,
  LIFECYCLE_RULE,
  PIXEL_CONTAINER,
  RestDicomStorageHost,
  STORAGE_SUFFIX_BY_CLOUD,
  type ContentHashHost,
  type ContentHashReadback,
  type DicomStorageHost,
  type StoragePosture,
} from '../src/jobs/dicom-tenant-storage.js';
import { JobRunner } from '../src/jobs/runner.js';
import { stampResourceGroup, tenantNames, type TenantArm, type TenantManifest } from '../src/jobs/tenant-arm.js';
import type { JobDoc } from '../src/jobs/types.js';
import type { StampDoc, TenantDoc } from '../src/registry/types.js';
import type { Cloud } from '../src/config.js';
import { compose } from '../src/compose.js';
import { PgContentHashHost, readContentHashSteps } from '../src/jobs/dicom-tenant-storage.js';
import type { PgStep } from '../src/jobs/fhir-engine-host.js';
import { ADMIN_APP, AUDIENCE, AUTHORITY, MemoryCollection, memoryStores, TENANT, testKeyResolver } from './helpers.js';

const dir = dirname(fileURLToPath(import.meta.url));
const bicepPath = process.env.LHDS_TENANT_BICEP ? resolve(process.env.LHDS_TENANT_BICEP) : resolve(dir, '../../../platform/fiab/bicep/modules/health/tenant.bicep');
const bicep = readFileSync(bicepPath, 'utf8').replace(/\r\n/g, '\n');
// Comment-stripped: a literal mentioned in prose must not satisfy or fail a code check.
const bicepCode = bicep.split('\n').filter((l) => !l.trimStart().startsWith('//')).join('\n');

const STAMP = 'dev01';
const SLUG = 'acme-health';
const ACCT = 'sthpxacmehealth0a1b2c3d';
const ACCT_ID = `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/${stampResourceGroup(STAMP, 'eastus2')}/providers/Microsoft.Storage/storageAccounts/${ACCT}`;
const KEY0 = tenantNames(STAMP, SLUG).keyNames[0] as string;
const DB = tenantNames(STAMP, SLUG).databaseName;

const GOOD = (cloud: Cloud = 'commercial'): StoragePosture => ({
  accountExists: true,
  keySource: 'Microsoft.Keyvault',
  cmkKeyName: KEY0,
  publicNetworkAccess: 'Disabled',
  allowSharedKeyAccess: false,
  blobEndpoint: `https://${ACCT}.blob.${STORAGE_SUFFIX_BY_CLOUD[cloud]}/`,
  versioningEnabled: true,
  blobSoftDeleteEnabled: true,
  blobSoftDeleteDays: 30,
  containerSoftDeleteEnabled: true,
  containerExists: true,
  lifecycleRules: [LIFECYCLE_RULE],
});

describe('blob path layout', () => {
  const when = new Date('2026-03-04T12:00:00Z');
  it('is <tenant>/<yyyy>/<study>/<series>/<sop>, year = UTC year of RECEIPT', () => {
    expect(dicomBlobPath(SLUG, when, '1.2.3', '1.2.3.4', '1.2.3.4.5')).toBe('acme-health/2026/1.2.3/1.2.3.4/1.2.3.4.5');
    // Breaks if the year came from a local-time getter: 23:30Z on Dec 31 is already 2027 in UTC+1 but must stay 2026.
    expect(dicomBlobPath(SLUG, new Date('2026-12-31T23:30:00Z'), '1.2', '1.3', '1.4')).toContain('/2026/');
    expect(dicomBlobPath(SLUG, new Date('2027-01-01T00:00:00Z'), '1.2', '1.3', '1.4')).toContain('/2027/');
  });
  it('matches the pathLayout bicep records (lifted from tenant.bicep, placeholders substituted)', () => {
    const m = /pathLayout: '\$\{tenantSlug\}\/<yyyy>\/<studyUid>\/<seriesUid>\/<sopUid>'/.exec(bicepCode);
    if (!m) throw new Error('pathLayout output not found in tenant.bicep');
    const lifted = m[0].replace(/^pathLayout: '/, '').replace(/'$/, '').replace('${tenantSlug}', SLUG);
    // A different segment order in bicep or TS changes one side and breaks this equality.
    expect(lifted.replace('<yyyy>', '2026').replace('<studyUid>', '1.2').replace('<seriesUid>', '1.3').replace('<sopUid>', '1.4')).toBe(dicomBlobPath(SLUG, when, '1.2', '1.3', '1.4'));
  });
  it('refuses a UID or tenant that could escape the prefix (.., slash, over 64 chars)', () => {
    expect(() => dicomBlobPath(SLUG, when, '1.2/../3', '1.3', '1.4')).toThrow(/UID/);
    expect(() => dicomBlobPath(SLUG, when, '1.2', '1.3', '1.'.repeat(33) + '1')).toThrow(/UID/);
    expect(() => dicomBlobPath('../other', when, '1.2', '1.3', '1.4')).toThrow(/tenant/);
    expect(() => dicomBlobPath(SLUG, new Date('x'), '1.2', '1.3', '1.4')).toThrow(/date/);
  });
});

describe('cloud endpoint suffix', () => {
  it('Gov clouds use blob.core.usgovcloudapi.net and never the Commercial suffix', () => {
    for (const c of ['gcc-high', 'il5', 'dod'] as Cloud[]) {
      const e = dicomBlobEndpoint(ACCT, c);
      // Breaks when the Commercial suffix leaks into a Gov endpoint.
      expect(e).toBe(`https://${ACCT}.blob.core.usgovcloudapi.net`);
      expect(e).not.toContain('core.windows.net');
    }
    expect(dicomBlobEndpoint(ACCT, 'commercial')).toBe(`https://${ACCT}.blob.core.windows.net`);
    expect(dicomBlobEndpoint(ACCT, 'gcc')).toBe(`https://${ACCT}.blob.core.windows.net`);
  });
  it('posture assessment rejects a Commercial-suffix endpoint on a Gov tenant (and the reverse)', () => {
    const leaked = { ...GOOD('commercial') };
    expect(assessPosture(leaked, { cmkKeyName: KEY0, cloud: 'gcc-high' }).join(';')).toContain('.blob.core.usgovcloudapi.net');
    expect(assessPosture(GOOD('gcc-high'), { cmkKeyName: KEY0, cloud: 'gcc-high' })).toEqual([]);
    expect(assessPosture(GOOD('gcc-high'), { cmkKeyName: KEY0, cloud: 'commercial' }).join(';')).toContain('.blob.core.windows.net');
  });
  it('tenant.bicep builds the endpoint from the environment suffix and carries no literal storage suffix in code', () => {
    // Breaks when someone hard-codes core.windows.net (or the Gov one) into the output.
    expect(bicepCode).toMatch(/blobEndpoint: 'https:\/\/\$\{pixelAccountName\}\.blob\.\$\{environment\(\)\.suffixes\.storage\}'/);
    expect(bicepCode).not.toContain('core.windows.net');
    expect(bicepCode).not.toContain('usgovcloudapi.net');
  });
});

describe('bicep and TS agree on the DICOM storage names (lifted from tenant.bicep)', () => {
  it('container, lifecycle rule, prefix and hash table', () => {
    expect(bicepCode).toContain(`containers: ['${PIXEL_CONTAINER}']`);
    expect(bicepCode).toContain(`container: '${PIXEL_CONTAINER}'`);
    expect(bicepCode).toContain(`name: '${LIFECYCLE_RULE}'`);
    expect(bicepCode).toContain(`prefixMatch: ['${PIXEL_CONTAINER}/']`);
    expect(bicepCode).toContain(`contentHashTable: '${CONTENT_HASH_TABLE}'`);
    expect(bicepCode).toContain(`cmkKeyName: keyNameList[0]`);
  });
  it('the lifecycle policy waits for the account module (an existing handle carries no edge, #5380)', () => {
    const block = /resource pixelLifecycle[\s\S]*?\n}\n/.exec(bicepCode)?.[0] ?? '';
    expect(block).toMatch(/dependsOn: \[\s*pixelStorage\s*\]/);
  });
});

describe('assessPosture', () => {
  const want = { cmkKeyName: KEY0, cloud: 'commercial' as Cloud };
  it('a healthy posture has no problems (positive control)', () => {
    expect(assessPosture(GOOD(), want)).toEqual([]);
  });
  // Each row: the single field value that must turn the assessment red, and the phrase it must produce.
  const rows: Array<[string, Partial<StoragePosture>, RegExp]> = [
    ['Microsoft.Storage key source (no CMK)', { keySource: 'Microsoft.Storage' }, /keySource is Microsoft\.Storage/],
    ['another tenant key', { cmkKeyName: 't-other-st-pixel' }, /CMK key name is t-other-st-pixel/],
    ['public network Enabled', { publicNetworkAccess: 'Enabled' }, /publicNetworkAccess is Enabled/],
    ['shared key allowed', { allowSharedKeyAccess: true }, /shared key/],
    ['versioning off', { versioningEnabled: false }, /versioning/],
    ['soft delete off', { blobSoftDeleteEnabled: false }, /soft delete/],
    ['soft delete 29 days', { blobSoftDeleteDays: 29 }, /at least 30 days/],
    ['container soft delete off', { containerSoftDeleteEnabled: false }, /container soft delete/],
  ];
  for (const [label, patch, re] of rows) {
    it(`turns red on: ${label}`, () => {
      const problems = assessPosture({ ...GOOD(), ...patch }, want);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(re);
    });
  }
  it('a missing account is the only problem reported', () => {
    expect(assessPosture({ accountExists: false, containerExists: false, lifecycleRules: [] }, want)).toEqual(['the pixel storage account does not exist']);
  });
});

describe('content hash table', () => {
  it('DDL creates the documented table idempotently, in the tenant database only, with a sha256 shape check', () => {
    const steps = contentHashSteps(DB);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.db).toBe(DB);
    const sql = steps[0]?.sql ?? '';
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${CONTENT_HASH_TABLE}`);
    expect(sql).toContain('sop_instance_uid text PRIMARY KEY');
    expect(sql).toContain("sha256 ~ '^[0-9a-f]{64}$'");
    // The reader's expected column order is the DDL order: a reordered or dropped column breaks this.
    const cols = [...sql.matchAll(/^ {2}([a-z_0-9]+) (?:text|char|bigint|timestamptz)/gm)].map((m) => m[1]);
    expect(cols).toEqual([...CONTENT_HASH_COLUMNS]);
  });
  it('refuses a database name that is not a tenant database', () => {
    expect(() => contentHashSteps('postgres')).toThrow(/malformed tenant database/);
    expect(() => contentHashSteps('lhds_x"; drop table y; --')).toThrow(/malformed/);
  });
});

// ── job ──────────────────────────────────────────────────────────────────────

class FakeStorage implements DicomStorageHost {
  posture: StoragePosture = GOOD();
  ensureCalls = 0;
  async readPosture(): Promise<StoragePosture> {
    return { ...this.posture, lifecycleRules: [...this.posture.lifecycleRules] };
  }
  async ensureContainer(): Promise<void> {
    this.ensureCalls++;
    this.posture = { ...this.posture, containerExists: true };
  }
}

class FakeHashes implements ContentHashHost {
  table: ContentHashReadback = { exists: false, columns: [], primaryKey: [] };
  ensureCalls = 0;
  /** What a created table looks like; a test sets a wrong shape to prove the read-back is not trusted blindly. */
  created: ContentHashReadback = { exists: true, columns: [...CONTENT_HASH_COLUMNS], primaryKey: ['sop_instance_uid'] };
  async ensureContentHashTable(): Promise<void> {
    this.ensureCalls++;
    this.table = this.created;
  }
  async readContentHashTable(): Promise<ContentHashReadback> {
    return this.table;
  }
}

function setup(cloud: Cloud = 'commercial', manifestState: 'found' | 'absent' = 'found') {
  const stamps = new MemoryCollection<StampDoc>();
  const tenants = new MemoryCollection<TenantDoc>();
  const jobsStore = new MemoryCollection<JobDoc>();
  const ts = '2026-11-29T00:00:00.000Z';
  stamps.docs.set(STAMP, { id: STAMP, displayName: 'Dev', cloud, region: 'eastus2', class: 'S', status: 'healthy', baseUrl: 'https://x.example', engineVersions: {}, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  tenants.docs.set(SLUG, { id: SLUG, displayName: 'Acme', stampId: STAMP, status: 'active', quotas: { maxRequestsPerMinute: 600, maxStorageGiB: 100 }, createdAt: ts, updatedAt: ts, updatedBy: 't', _etag: 'e0' });
  const manifest = { pixelAccountId: ACCT_ID, pixelAccountName: ACCT } as TenantManifest;
  const arm = {
    getTenantManifest: async () => (manifestState === 'found' ? { state: 'found' as const, value: manifest } : { state: 'absent' as const }),
  } as unknown as TenantArm;
  const storage = new FakeStorage();
  const hashes = new FakeHashes();
  const runner = new JobRunner(jobsStore, async (_t, i) => i === SLUG, () => {});
  for (const h of dicomTenantHandlers({ stamps, tenants, arm, storage, hashes })) runner.register(h);
  const run = async (key: string) => {
    const { job } = await runner.submit({ kind: ENSURE_STORAGE_KIND, subjectType: 'tenant', subjectId: SLUG, idempotencyKey: key, input: {}, requestedBy: 't' });
    await runner.idle();
    return runner.get(job.id);
  };
  return { storage, hashes, run };
}

describe('dicom-tenant.ensure-storage', () => {
  it('first run: creates a missing container and the hash table, reads both back, receipts carry ids only', async () => {
    const { storage, hashes, run } = setup();
    storage.posture = { ...GOOD(), containerExists: false };
    const job = await run('k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect([storage.ensureCalls, hashes.ensureCalls]).toEqual([1, 1]); // 0 would mean it skipped creating
    expect(job.receipts.map((r) => r.step)).toEqual(['manifest.readback', 'container.ensured', 'lifecycle.readback', 'posture.readback', 'hashtable.ensured', 'hashtable.readback']);
    expect(job.receipts[0]?.detail).toBe(`account=${ACCT} container=pixel endpoint=https://${ACCT}.blob.core.windows.net`);
    expect(JSON.stringify(job.receipts)).not.toMatch(/key=|sas|sig=|password/i);
  });

  it('a missing lifecycle rule is a receipt, not a failure (cool 0 + purge 0 deploys no policy)', async () => {
    const { storage, run } = setup();
    storage.posture = { ...GOOD(), lifecycleRules: [] };
    const job = await run('k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(job.receipts.find((r) => r.step === 'lifecycle.readback')?.detail).toBe(`rule=${LIFECYCLE_RULE} lifecycle=absent`);
  });

  it('does NOT create a container over a soft-deleted one: fails naming the restore and the deleted version id, retryably', async () => {
    const { storage, hashes, run } = setup();
    storage.posture = { ...GOOD(), containerExists: false, softDeletedContainerVersions: ['01DBE4F0A1B2C3D4', '01DBE4F0FFFF0000'] };
    const job = await run('k1');
    expect(job.error?.code).toBe('container_soft_deleted');
    // Breaks when the check is removed: ensureCalls becomes 1 and a new empty container shadows the PHI one.
    expect(storage.ensureCalls).toBe(0);
    expect(hashes.ensureCalls).toBe(0);
    expect(job.error?.message).toContain(`az storage container restore --account-name ${ACCT} --name pixel --deleted-version 01DBE4F0FFFF0000`);
    expect(job.error?.message).toContain('comp=undelete');
    expect(job.error?.message).toContain('01DBE4F0A1B2C3D4');
    // Retryable: once the operator restores it (container exists, nothing soft-deleted) the same job kind succeeds.
    storage.posture = GOOD();
    expect((await run('k2')).state).toBe('succeeded');
  });

  it('is idempotent and self-heals: a re-run changes nothing; a container deleted out of band is re-created', async () => {
    const { storage, hashes, run } = setup();
    expect((await run('k1')).state).toBe('succeeded');
    const second = await run('k2');
    expect(second.receipts.map((r) => r.step)).toEqual(['manifest.readback', 'container.unchanged', 'lifecycle.readback', 'posture.readback', 'hashtable.unchanged', 'hashtable.readback']);
    expect([storage.ensureCalls, hashes.ensureCalls]).toEqual([0, 1]); // container existed from the start; table created once
    storage.posture = { ...storage.posture, containerExists: false };
    const third = await run('k3');
    expect(third.state, JSON.stringify(third.error)).toBe('succeeded');
    expect(storage.ensureCalls).toBe(1); // 0 would mean it trusted a stale binding
  });

  it('fails closed on a weak posture BEFORE creating the hash table, naming the problem', async () => {
    const { storage, hashes, run } = setup();
    storage.posture = { ...GOOD(), versioningEnabled: false };
    const job = await run('k1');
    expect(job.error?.code).toBe('storage_posture');
    expect(job.error?.message).toContain('versioning');
    expect(job.error?.message).toContain('NOT created');
    expect(hashes.ensureCalls).toBe(0);
  });

  it('fails on a Gov tenant whose account reports a Commercial endpoint (the suffix leak)', async () => {
    const { storage, run } = setup('gcc-high');
    storage.posture = GOOD('commercial');
    const job = await run('k1');
    expect(job.error?.code).toBe('storage_posture');
    expect(job.error?.message).toContain('.blob.core.usgovcloudapi.net');
  });

  it('records the Gov endpoint in the receipt for a gcc-high tenant', async () => {
    const { storage, run } = setup('gcc-high');
    storage.posture = GOOD('gcc-high');
    const job = await run('k1');
    expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
    expect(job.receipts[0]?.detail).toContain(`https://${ACCT}.blob.core.usgovcloudapi.net`);
  });

  it('refuses a hash table with the wrong shape after ensure (readback is not trusted blindly)', async () => {
    const { hashes, run } = setup();
    hashes.created = { exists: true, columns: ['sop_instance_uid'], primaryKey: [] };
    const job = await run('k1');
    expect(job.error?.code).toBe('readback_mismatch');
  });

  it('fails closed when the tenant deployment is absent, creating nothing', async () => {
    const { storage, hashes, run } = setup('commercial', 'absent');
    const job = await run('k1');
    expect(job.error?.code).toBe('tenant_manifest_missing');
    expect([storage.ensureCalls, hashes.ensureCalls]).toEqual([0, 0]);
  });
});

describe('RestDicomStorageHost', () => {
  function fake(responses: Record<string, { status: number; body?: unknown }>) {
    const calls: Array<{ method: string; url: string; auth: string | null; body?: string }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({ method: init.method ?? 'GET', url, auth: headers.get('authorization'), ...(init.body ? { body: String(init.body) } : {}) });
      if (init.method === 'PUT') return new Response('{}', { status: 200 });
      const key = Object.keys(responses).find((k) => url.includes(k));
      const r = key ? responses[key] : { status: 404 };
      return new Response(JSON.stringify(r?.body ?? {}), { status: r?.status ?? 404 });
    }) as unknown as typeof fetch;
    return { calls, host: (arm = 'https://management.usgovcloudapi.net') => new RestDicomStorageHost({ armEndpoint: arm, token: async (s) => `tok:${s}`, fetchFn }) };
  }

  it('reads CMK, versioning, soft delete, container and lifecycle from ARM, against the Gov endpoint', async () => {
    const { calls, host } = fake({
      '/blobServices/default/containers/pixel': { status: 200, body: { name: 'pixel' } },
      '/blobServices/default?': { status: 200, body: { properties: { isVersioningEnabled: true, deleteRetentionPolicy: { enabled: true, days: 30 }, containerDeleteRetentionPolicy: { enabled: true, days: 30 } } } },
      '/managementPolicies/default': { status: 200, body: { properties: { policy: { rules: [{ name: LIFECYCLE_RULE, enabled: true }, { name: 'off', enabled: false }] } } } },
      [`/storageAccounts/${ACCT}?`]: {
        status: 200,
        body: { properties: { encryption: { keySource: 'Microsoft.Keyvault', keyvaultproperties: { keyname: KEY0 } }, publicNetworkAccess: 'Disabled', allowSharedKeyAccess: false, primaryEndpoints: { blob: `https://${ACCT}.blob.core.usgovcloudapi.net/` } } },
      },
    });
    const p = await host().readPosture(ACCT_ID, 'pixel');
    expect(assessPosture(p, { cmkKeyName: KEY0, cloud: 'gcc-high' })).toEqual([]);
    expect(p.lifecycleRules).toEqual([LIFECYCLE_RULE]); // 2 entries would mean a disabled rule counted
    expect(calls.every((c) => c.url.startsWith('https://management.usgovcloudapi.net/subscriptions/'))).toBe(true);
    expect(calls[0]?.auth).toBe('Bearer tok:https://management.usgovcloudapi.net/.default');
  });

  it('reports a missing container, and ensureContainer PUTs publicAccess None through ARM (never the data plane)', async () => {
    const { calls, host } = fake({
      '/blobServices/default/containers/pixel': { status: 404 },
      '/blobServices/default?': { status: 200, body: { properties: {} } },
      '/managementPolicies/default': { status: 404 },
      [`/storageAccounts/${ACCT}?`]: { status: 200, body: { properties: {} } },
    });
    expect((await host().readPosture(ACCT_ID, 'pixel')).containerExists).toBe(false);
    await host().ensureContainer(ACCT_ID, 'pixel');
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.url).toContain('/blobServices/default/containers/pixel?api-version=');
    expect(JSON.parse(put?.body ?? '{}')).toEqual({ properties: { publicAccess: 'None' } });
    expect(calls.some((c) => c.url.includes('.blob.'))).toBe(false);
  });

  it('lists soft-deleted containers ($include=deleted) and surfaces only deleted versions of the checked name', async () => {
    const { calls, host } = fake({
      '/blobServices/default/containers?': {
        status: 200,
        body: {
          value: [
            { name: 'pixel', properties: { deleted: true, version: 'V-OLD' } },
            { name: 'pixel', properties: { deleted: false, version: 'V-LIVE' } },
            { name: 'other', properties: { deleted: true, version: 'V-OTHER' } },
          ],
        },
      },
      '/blobServices/default/containers/pixel': { status: 404 },
      '/blobServices/default?': { status: 200, body: { properties: {} } },
      [`/storageAccounts/${ACCT}?`]: { status: 200, body: { properties: {} } },
    });
    const p = await host().readPosture(ACCT_ID, 'pixel');
    expect(p.softDeletedContainerVersions).toEqual(['V-OLD']); // V-LIVE or V-OTHER here means the filter is wrong
    expect(calls.some((c) => c.url.includes('$include=deleted'))).toBe(true);
  });

  it('refuses a malformed account id or container name before any request', async () => {
    const { calls, host } = fake({});
    await expect(host().readPosture('/subscriptions/x/../../evil', 'pixel')).rejects.toThrow(/malformed storage account id/);
    await expect(host().ensureContainer(ACCT_ID, '../x')).rejects.toThrow(/malformed container/);
    expect(calls).toHaveLength(0);
  });

  it('a 403 is arm_forbidden and never echoes the body', async () => {
    const { host } = fake({ [`/storageAccounts/${ACCT}?`]: { status: 403, body: { error: { message: 'secret-detail-xyz' } } } });
    const e = await host().readPosture(ACCT_ID, 'pixel').catch((x: unknown) => x as { code: string; message: string });
    expect((e as { code: string }).code).toBe('arm_forbidden');
    expect((e as { message: string }).message).not.toContain('secret-detail-xyz');
  });
});

describe('PgContentHashHost (over the shared PG Job runner)', () => {
  function runner(out: string) {
    const calls: Array<{ tenantId: string; steps: PgStep[] }> = [];
    return {
      calls,
      pg: {
        runPgJob: async (tenantId: string, steps: PgStep[]) => {
          calls.push({ tenantId, steps });
          return out;
        },
      },
    };
  }
  it('ensure sends exactly the DDL steps, for the tenant, in the tenant database', async () => {
    const { calls, pg } = runner('LOOM_PG_DONE=1');
    await new PgContentHashHost(pg).ensureContentHashTable(SLUG, DB);
    expect(calls).toHaveLength(1); // 0 would mean it never ran the SQL
    expect(calls[0]?.tenantId).toBe(SLUG);
    expect(calls[0]?.steps).toEqual(contentHashSteps(DB));
    expect(calls[0]?.steps.every((x) => x.db === DB)).toBe(true); // postgres here would mean DDL ran in the wrong database
  });
  it('read parses existence, ordered columns and primary key from the markers', async () => {
    const out = ['LOOM_HASH_EXISTS=t', ...CONTENT_HASH_COLUMNS.map((c) => `LOOM_HASH_COL=${c}`), 'LOOM_HASH_PK=sop_instance_uid', 'LOOM_PG_DONE=1'].join('\n');
    expect(await new PgContentHashHost(runner(out).pg).readContentHashTable(SLUG, DB)).toEqual({ exists: true, columns: [...CONTENT_HASH_COLUMNS], primaryKey: ['sop_instance_uid'] });
    expect(await new PgContentHashHost(runner('LOOM_HASH_EXISTS=f\nLOOM_PG_DONE=1').pg).readContentHashTable(SLUG, DB)).toEqual({ exists: false, columns: [], primaryKey: [] });
  });
  it('a read-back that printed no EXISTS marker is unproven, never reported as absent', async () => {
    await expect(new PgContentHashHost(runner('LOOM_PG_DONE=1').pg).readContentHashTable(SLUG, DB)).rejects.toMatchObject({ code: 'pg_job_unproven' });
  });
  it('the read SQL targets the same table and schema the DDL creates', () => {
    const sql = readContentHashSteps(DB)[0]?.sql ?? '';
    expect(sql).toContain(`to_regclass('public.${CONTENT_HASH_TABLE}')`);
    expect(sql).toContain(`table_name = '${CONTENT_HASH_TABLE}'`);
  });
});

describe('compose wiring of dicom-tenant.ensure-storage', () => {
  const build = (dicom: { storage: DicomStorageHost; hashes: ContentHashHost } | undefined, tenantArm: TenantArm | undefined) =>
    compose({
      stores: memoryStores(),
      auth: { authorityHost: AUTHORITY, entraTenantId: TENANT, audiences: [AUDIENCE], allowedCallerAppIds: [ADMIN_APP], keyResolver: testKeyResolver },
      sloAvailabilityTarget: 0.999,
      log: () => {},
      tenantArm,
      dicom,
    });
  const hosts = { storage: new FakeStorage(), hashes: new FakeHashes() };
  it('registers the kind when the DICOM hosts and the ARM adapter are present, and not otherwise', () => {
    expect(build(hosts, {} as TenantArm).jobs.kinds()).toContain(ENSURE_STORAGE_KIND);
    // Breaks if registration ignores either input: the kind would then appear in one of these.
    expect(build(undefined, {} as TenantArm).jobs.kinds()).not.toContain(ENSURE_STORAGE_KIND);
    expect(build(hosts, undefined).jobs.kinds()).not.toContain(ENSURE_STORAGE_KIND);
  });
});
