// dicom-tenant.ensure-storage (W3-2, ADR-004): the per-tenant DICOM pixel storage lifecycle, as a control-plane job next to
// tenant.create. Conventions copied from fhir-tenant-jobs.ts: resolve -> act -> read every thing back -> receipts carry ids
// and counts only -> fail closed with a message that states only what was established (deploy-integrity R6/R7).
//
// The storage ACCOUNT, its CMK, versioning, soft delete, private endpoint and lifecycle policy are created by tenant.bicep
// (tenant.create). This job owns what ARM-at-deploy cannot keep true on its own:
//   1. the blob CONTAINER, created through ARM (the data plane is unreachable: the tenant policy forces public access Disabled
//      and shared key OFF), so a container deleted out of band is re-created on the next run (auto-bind self-heal);
//   2. the `dicom_content_hash` table in the tenant database (a SQL object, not ARM; ADR-004: SHA-256 per instance at STOW);
//   3. the READ-BACK of the posture the acceptance names: CMK, versioning, soft delete, public access Disabled, shared key
//      OFF, a lifecycle rule receipt, and a blob endpoint whose suffix is the one of THIS cloud.
//
// Never an account key, never a SAS. Access is Entra/RBAC over the private endpoint only.
//
// Registered by compose.ts when a DicomStorageHost and ContentHashHost are supplied (main.ts builds both whenever the FHIR engine host
// exists: its PgSqlRunner is the one PostgreSQL Job runner, shared with the FHIR role steps) and chained from tenant.create, so a new
// tenant gets its container, posture check and content-hash table with no user step. tenant.destroy removes them with the account and database.

import { DefaultAzureCredential } from '@azure/identity';
import { z } from 'zod';
import type { Cloud } from '../config.js';
import type { StampDoc, TenantDoc } from '../registry/types.js';
import type { Collection } from '../store/types.js';
import type { PgSqlRunner, PgStep } from './fhir-engine-host.js';
import type { TenantArmConfig } from './tenant-arm-config.js';
import { classifyArm, stampResourceGroup, tenantNames, type TenantArm } from './tenant-arm.js';
import { JobFailure, TENANT_ENGINE_GROUP, type JobContext, type JobHandler } from './types.js';

/** `environment().suffixes.storage` per cloud. GCC is public-cloud Azure under a government-community identity. */
export const STORAGE_SUFFIX_BY_CLOUD: Record<Cloud, string> = {
  commercial: 'core.windows.net',
  gcc: 'core.windows.net',
  'gcc-high': 'core.usgovcloudapi.net',
  il5: 'core.usgovcloudapi.net',
  dod: 'core.usgovcloudapi.net',
};

/** The one container of a tenant's pixel account (tenant.bicep `containers: ['pixel']`). */
export const PIXEL_CONTAINER = 'pixel';
export const LIFECYCLE_RULE = 'dicom-pixel-tiering';
export const CONTENT_HASH_TABLE = 'dicom_content_hash';
/** Floor for soft delete: tenant.bicep / storage.bicep default is 30 days. */
export const MIN_SOFT_DELETE_DAYS = 30;

/** `https://<account>.blob.<suffix>` for the cloud. */
export function dicomBlobEndpoint(accountName: string, cloud: Cloud): string {
  if (!/^[a-z0-9]{3,24}$/.test(accountName)) throw new JobFailure('bad_account_name', 'refusing a malformed storage account name');
  return `https://${accountName}.blob.${STORAGE_SUFFIX_BY_CLOUD[cloud]}`;
}

const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
const DICOM_UID = /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))*$/;

/**
 * The documented blob path (ADR-004): `<tenant>/<yyyy>/<studyUid>/<seriesUid>/<sopUid>`, inside container `pixel`.
 * `yyyy` is the UTC year the instance was RECEIVED (the tenant-year sharding unit), never the study date: a late
 * import of an old study must not land in a year the account-per-year policy has already retired.
 */
export function dicomBlobPath(tenant: string, receivedAt: Date, studyUid: string, seriesUid: string, sopUid: string): string {
  if (!TENANT_SLUG.test(tenant)) throw new JobFailure('bad_tenant', 'refusing a malformed tenant slug in a blob path');
  for (const uid of [studyUid, seriesUid, sopUid]) {
    if (uid.length > 64 || !DICOM_UID.test(uid)) throw new JobFailure('bad_uid', 'refusing a DICOM UID that is not dotted-decimal of at most 64 characters in a blob path');
  }
  if (Number.isNaN(receivedAt.getTime())) throw new JobFailure('bad_date', 'refusing an invalid receipt date in a blob path');
  return `${tenant}/${String(receivedAt.getUTCFullYear()).padStart(4, '0')}/${studyUid}/${seriesUid}/${sopUid}`;
}

/**
 * The dcm4chee `dcmStoragePathFormat` (AttributesFormat syntax, dcm4che 5.35.2) that lays blobs out as `dicomBlobPath` documents.
 * Pinned from the source, not remembered: StorageDescriptor.DEFAULT_PATH_FORMAT_STR is
 * `{now,date,yyyy/MM/dd}/{0020000D,hash}/{0020000E,hash}/{00080018,hash}` (a date tree and HASHED uids), which is NOT ADR-004.
 * `{now,date,yyyy}` is the receipt year (the archive JVM's zone: the container runs UTC); `{0020000D}` / `{0020000E}` / `{00080018}`
 * are the raw Study / Series / SOP Instance UIDs. The tenant slug is a literal prefix, validated like dicomBlobPath (no quote or brace).
 */
export function dicomStoragePathFormat(tenant: string): string {
  if (!TENANT_SLUG.test(tenant)) throw new JobFailure('bad_tenant', 'refusing a malformed tenant slug in a storage path format');
  return `${tenant}/{now,date,yyyy}/{0020000D}/{0020000E}/{00080018}`;
}

/** Posture of a tenant pixel account as ARM reports it. Booleans/numbers/identifiers only. */
export interface StoragePosture {
  accountExists: boolean;
  /** `properties.encryption.keySource`. */
  keySource?: string;
  /** `properties.encryption.keyvaultproperties.keyname`. */
  cmkKeyName?: string;
  publicNetworkAccess?: string;
  allowSharedKeyAccess?: boolean;
  /** `properties.primaryEndpoints.blob`. */
  blobEndpoint?: string;
  versioningEnabled?: boolean;
  blobSoftDeleteEnabled?: boolean;
  blobSoftDeleteDays?: number;
  containerSoftDeleteEnabled?: boolean;
  containerExists: boolean;
  /** Versions of SOFT-DELETED containers with the checked name (ARM list with $include=deleted). Present = restoring beats creating. */
  softDeletedContainerVersions?: string[];
  /** Names of the enabled lifecycle rules. */
  lifecycleRules: string[];
}

/** The Azure side of the job (ARM). Production adapter: RestDicomStorageHost. Tests inject a fake. */
export interface DicomStorageHost {
  readPosture(accountId: string, container: string): Promise<StoragePosture>;
  /** Idempotent PUT of the container through ARM (publicAccess None). */
  ensureContainer(accountId: string, container: string): Promise<void>;
}

export interface ContentHashReadback {
  exists: boolean;
  /** Column names in ordinal order. */
  columns: string[];
  /** Primary-key column names. */
  primaryKey: string[];
}

/** The tenant-database side of the job. Production adapter: not in this lane (needs the PG Job runner). */
export interface ContentHashHost {
  ensureContentHashTable(tenantId: string, databaseName: string): Promise<void>;
  readContentHashTable(tenantId: string, databaseName: string): Promise<ContentHashReadback>;
}

/** Columns of dicom_content_hash, in order. The reader compares against this list. */
export const CONTENT_HASH_COLUMNS = ['sop_instance_uid', 'study_instance_uid', 'series_instance_uid', 'blob_path', 'sha256', 'size_bytes', 'created_at', 'last_verified_at'] as const;

/**
 * The SQL of the content-hash table (ADR-004: SHA-256 per instance at STOW, verified on export and on the quarterly integrity
 * sample). One row per SOP instance; `sha256` is lower-case hex of the stored bytes (a check constraint refuses anything else).
 * Idempotent (IF NOT EXISTS), run in the TENANT database only.
 */
export function contentHashSteps(databaseName: string): PgStep[] {
  if (!/^lhds_[a-z0-9_]{1,40}$/.test(databaseName)) throw new JobFailure('bad_database_name', 'refusing a malformed tenant database name; nothing was sent');
  return [
    {
      db: databaseName,
      sql: [
        `CREATE TABLE IF NOT EXISTS public.${CONTENT_HASH_TABLE} (`,
        '  sop_instance_uid text PRIMARY KEY CHECK (length(sop_instance_uid) <= 64),',
        '  study_instance_uid text NOT NULL CHECK (length(study_instance_uid) <= 64),',
        '  series_instance_uid text NOT NULL CHECK (length(series_instance_uid) <= 64),',
        '  blob_path text NOT NULL,',
        "  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),",
        '  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),',
        '  created_at timestamptz NOT NULL DEFAULT now(),',
        '  last_verified_at timestamptz',
        ');',
        `CREATE INDEX IF NOT EXISTS ${CONTENT_HASH_TABLE}_study_idx ON public.${CONTENT_HASH_TABLE} (study_instance_uid);`,
      ].join('\n'),
    },
  ];
}

/** What a healthy posture must show for this tenant in this cloud; every problem is named, none is guessed. */
export function assessPosture(p: StoragePosture, want: { cmkKeyName: string; cloud: Cloud }): string[] {
  if (!p.accountExists) return ['the pixel storage account does not exist'];
  const problems: string[] = [];
  if (p.keySource !== 'Microsoft.Keyvault') problems.push(`encryption keySource is ${p.keySource ?? 'unreported'}, expected Microsoft.Keyvault (CMK)`);
  if (p.cmkKeyName !== want.cmkKeyName) problems.push(`CMK key name is ${p.cmkKeyName ?? 'unreported'}, expected ${want.cmkKeyName}`);
  if (p.publicNetworkAccess !== 'Disabled') problems.push(`publicNetworkAccess is ${p.publicNetworkAccess ?? 'unreported'}, expected Disabled`);
  if (p.allowSharedKeyAccess !== false) problems.push('shared key access is not reported OFF');
  if (p.versioningEnabled !== true) problems.push('blob versioning is not reported on');
  if (p.blobSoftDeleteEnabled !== true || (p.blobSoftDeleteDays ?? 0) < MIN_SOFT_DELETE_DAYS) {
    problems.push(`blob soft delete is not on for at least ${MIN_SOFT_DELETE_DAYS} days (enabled=${String(p.blobSoftDeleteEnabled)}, days=${String(p.blobSoftDeleteDays)})`);
  }
  if (p.containerSoftDeleteEnabled !== true) problems.push('container soft delete is not reported on');
  const suffix = STORAGE_SUFFIX_BY_CLOUD[want.cloud];
  if (!p.blobEndpoint || !new RegExp(`^https://[a-z0-9]{3,24}\\.blob\\.${suffix.replaceAll('.', '\\.')}/?$`).test(p.blobEndpoint)) {
    problems.push(`blob endpoint host does not end in .blob.${suffix} for cloud ${want.cloud}`);
  }
  // The lifecycle rule is NOT a posture requirement: tenant.bicep deploys no policy when cool and purge days are both 0, so
  // its absence is a legitimate tenant policy. The job records it in a receipt (lifecycle=present|absent) instead.
  return problems;
}

export interface DicomTenantJobDeps {
  stamps: Collection<StampDoc>;
  tenants: Collection<TenantDoc>;
  arm: TenantArm;
  storage: DicomStorageHost;
  hashes: ContentHashHost;
}

export const ENSURE_STORAGE_KIND = 'dicom-tenant.ensure-storage';

export function dicomTenantHandlers(deps: DicomTenantJobDeps): JobHandler[] {
  return [ensureStorageHandler(deps)];
}

export function ensureStorageHandler(deps: DicomTenantJobDeps): JobHandler {
  return {
    kind: ENSURE_STORAGE_KIND,
    subjectType: 'tenant',
    inputSchema: z.object({}).strict(),
    exclusiveGroup: TENANT_ENGINE_GROUP,
    async run(ctx: JobContext): Promise<void> {
      const tenant = await deps.tenants.get(ctx.job.subjectId);
      if (!tenant) throw new JobFailure('tenant_missing', 'the tenant record no longer exists');
      const stamp = await deps.stamps.get(tenant.stampId);
      if (!stamp) throw new JobFailure('stamp_missing', 'the tenant references a stamp that is not registered');
      const rg = stampResourceGroup(stamp.id, stamp.region);
      let tm;
      try {
        tm = await deps.arm.getTenantManifest(rg, tenant.id);
      } catch (e) {
        throw classifyArm(e);
      }
      if (tm.state !== 'found') {
        throw new JobFailure(
          'tenant_manifest_missing',
          `the tenant deployment lhds-tenant-${tenant.id} ${tm.state === 'absent' ? 'was not found' : 'returned no usable outputs'} in ${rg}; it is the source of the pixel account. Run tenant.create for ${tenant.id} first. No container or table was created.`,
        );
      }
      const names = tenantNames(stamp.id, tenant.id);
      const accountId = tm.value.pixelAccountId;
      const accountName = tm.value.pixelAccountName;
      await ctx.receipt('manifest.readback', `account=${accountName} container=${PIXEL_CONTAINER} endpoint=${dicomBlobEndpoint(accountName, stamp.cloud)}`);

      let before: StoragePosture;
      try {
        before = await deps.storage.readPosture(accountId, PIXEL_CONTAINER);
      } catch (e) {
        throw classifyArm(e);
      }
      if (!before.accountExists) {
        throw new JobFailure('pixel_account_missing', `the pixel storage account ${accountName} named by the tenant deployment was not found; run tenant.create for ${tenant.id}. Nothing was created.`);
      }
      if (before.containerExists) {
        await ctx.receipt('container.unchanged', `container=${PIXEL_CONTAINER}`);
      } else {
        // A soft-deleted container holds the tenant's PHI. Creating a new empty one under the same name would make restoring the
        // original require deleting the new one first, so NEVER create over it: name the restore and leave the job retryable.
        const deleted = before.softDeletedContainerVersions ?? [];
        if (deleted.length > 0) {
          const v = deleted[deleted.length - 1] as string;
          throw new JobFailure(
            'container_soft_deleted',
            `container ${PIXEL_CONTAINER} on ${accountName} is not present but ${deleted.length} soft-deleted version(s) of it exist (deleted version id${deleted.length > 1 ? 's' : ''}: ${deleted.join(', ')}). Nothing was created. Restore it from inside the stamp network: az storage container restore --account-name ${accountName} --name ${PIXEL_CONTAINER} --deleted-version ${v} --auth-mode login (data plane Restore Container: PUT https://${accountName}.blob.<suffix>/${PIXEL_CONTAINER}?restype=container&comp=undelete with headers x-ms-deleted-container-name: ${PIXEL_CONTAINER} and x-ms-deleted-container-version: ${v}), then re-run dicom-tenant.ensure-storage. The job is retryable.`,
          );
        }
        try {
          await deps.storage.ensureContainer(accountId, PIXEL_CONTAINER);
        } catch (e) {
          throw classifyArm(e);
        }
        await ctx.receipt('container.ensured', `container=${PIXEL_CONTAINER}`);
      }

      let after: StoragePosture;
      try {
        after = await deps.storage.readPosture(accountId, PIXEL_CONTAINER);
      } catch (e) {
        throw classifyArm(e);
      }
      if (!after.containerExists) {
        throw new JobFailure('readback_mismatch', `container ${PIXEL_CONTAINER} was ensured but a read back does not show it on ${accountName}`);
      }
      await ctx.receipt('lifecycle.readback', `rule=${LIFECYCLE_RULE} lifecycle=${after.lifecycleRules.includes(LIFECYCLE_RULE) ? 'present' : 'absent'}`);
      const problems = assessPosture(after, { cmkKeyName: names.keyNames[0] as string, cloud: stamp.cloud });
      await ctx.receipt('posture.readback', `problems=${problems.length} versioning=${String(after.versioningEnabled)} softDeleteDays=${String(after.blobSoftDeleteDays)} keySource=${after.keySource ?? 'unreported'}`);
      if (problems.length > 0) {
        throw new JobFailure('storage_posture', `the pixel account ${accountName} does not meet the DICOM storage posture: ${problems.join('; ')}. The content-hash table was NOT created.`);
      }

      const db = names.databaseName;
      let table = await deps.hashes.readContentHashTable(tenant.id, db);
      if (!hashTableOk(table)) {
        await deps.hashes.ensureContentHashTable(tenant.id, db);
        await ctx.receipt('hashtable.ensured', `table=${CONTENT_HASH_TABLE} database=${db}`);
        table = await deps.hashes.readContentHashTable(tenant.id, db);
      } else {
        await ctx.receipt('hashtable.unchanged', `table=${CONTENT_HASH_TABLE}`);
      }
      await ctx.receipt('hashtable.readback', `exists=${table.exists} columns=${table.columns.length}`);
      if (!hashTableOk(table)) {
        throw new JobFailure('readback_mismatch', `${CONTENT_HASH_TABLE} in ${db} does not have the expected columns and sop_instance_uid primary key after it was ensured`);
      }
    },
  };
}

function hashTableOk(t: ContentHashReadback): boolean {
  return t.exists && t.columns.join(',') === CONTENT_HASH_COLUMNS.join(',') && t.primaryKey.join(',') === 'sop_instance_uid';
}

// ── ARM adapter ──────────────────────────────────────────────────────────────

export interface RestDicomStorageHostOptions {
  /** `https://management.azure.com` or `https://management.usgovcloudapi.net` (ARM_ENDPOINT_BY_CLOUD). */
  armEndpoint: string;
  token: (scope: string) => Promise<string>;
  fetchFn?: typeof fetch;
}

const STORAGE_API = '2024-01-01';
const ACCOUNT_ID = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9._()-]{1,90}\/providers\/Microsoft\.Storage\/storageAccounts\/[a-z0-9]{3,24}$/i;
const CONTAINER_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});

export class RestDicomStorageHost implements DicomStorageHost {
  private readonly f: typeof fetch;
  constructor(private readonly o: RestDicomStorageHostOptions) {
    this.f = o.fetchFn ?? fetch;
  }

  private url(accountId: string, sub: string, extra = ''): string {
    if (!ACCOUNT_ID.test(accountId)) throw new JobFailure('bad_resource_id', 'refusing a malformed storage account id');
    return `${this.o.armEndpoint.replace(/\/+$/, '')}${accountId}${sub}?api-version=${STORAGE_API}${extra}`;
  }

  private async call(method: 'GET' | 'PUT', url: string, what: string, body?: Json): Promise<{ status: number; json: Json }> {
    const tok = await this.o.token(`${this.o.armEndpoint.replace(/\/+$/, '')}/.default`);
    const r = await this.f(url, {
      method,
      headers: { authorization: `Bearer ${tok}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (r.status === 404 && method === 'GET') return { status: 404, json: {} };
    if (r.status < 200 || r.status >= 300) {
      // The body is not forwarded: only the verb, the status and the step are established.
      throw new JobFailure(r.status === 401 || r.status === 403 ? 'arm_forbidden' : 'arm_error', `ARM answered HTTP ${r.status} to ${what}`);
    }
    return { status: r.status, json: obj(await r.json().catch(() => ({}))) };
  }

  async readPosture(accountId: string, container: string): Promise<StoragePosture> {
    if (!CONTAINER_NAME.test(container)) throw new JobFailure('bad_container', 'refusing a malformed container name');
    const acct = await this.call('GET', this.url(accountId, ''), 'read the storage account');
    if (acct.status === 404) return { accountExists: false, containerExists: false, lifecycleRules: [] };
    const props = obj(acct.json.properties);
    const enc = obj(props.encryption);
    const blobSvc = obj(obj((await this.call('GET', this.url(accountId, '/blobServices/default'), 'read blob service properties')).json).properties);
    const del = obj(blobSvc.deleteRetentionPolicy);
    const cdel = obj(blobSvc.containerDeleteRetentionPolicy);
    const cont = await this.call('GET', this.url(accountId, `/blobServices/default/containers/${container}`), 'read the container');
    // Blob Containers - List, $include=deleted: soft-deleted containers come back with deleted=true and a version id.
    const listed = await this.call('GET', this.url(accountId, '/blobServices/default/containers', '&$include=deleted'), 'list containers including soft-deleted');
    const softDeleted = (Array.isArray(listed.json.value) ? (listed.json.value as unknown[]) : [])
      .map(obj)
      .filter((c) => c.name === container && obj(c.properties).deleted === true && typeof obj(c.properties).version === 'string')
      .map((c) => obj(c.properties).version as string);
    const pol = await this.call('GET', this.url(accountId, '/managementPolicies/default'), 'read the lifecycle policy');
    const rules = Array.isArray(obj(obj(obj(pol.json).properties).policy).rules) ? (obj(obj(obj(pol.json).properties).policy).rules as unknown[]) : [];
    return {
      accountExists: true,
      ...(typeof enc.keySource === 'string' ? { keySource: enc.keySource } : {}),
      ...(typeof obj(enc.keyvaultproperties).keyname === 'string' ? { cmkKeyName: obj(enc.keyvaultproperties).keyname as string } : {}),
      ...(typeof props.publicNetworkAccess === 'string' ? { publicNetworkAccess: props.publicNetworkAccess } : {}),
      ...(typeof props.allowSharedKeyAccess === 'boolean' ? { allowSharedKeyAccess: props.allowSharedKeyAccess } : {}),
      ...(typeof obj(props.primaryEndpoints).blob === 'string' ? { blobEndpoint: obj(props.primaryEndpoints).blob as string } : {}),
      ...(typeof blobSvc.isVersioningEnabled === 'boolean' ? { versioningEnabled: blobSvc.isVersioningEnabled } : {}),
      ...(typeof del.enabled === 'boolean' ? { blobSoftDeleteEnabled: del.enabled } : {}),
      ...(typeof del.days === 'number' ? { blobSoftDeleteDays: del.days } : {}),
      ...(typeof cdel.enabled === 'boolean' ? { containerSoftDeleteEnabled: cdel.enabled } : {}),
      containerExists: cont.status !== 404,
      softDeletedContainerVersions: softDeleted,
      lifecycleRules: rules
        .map(obj)
        .filter((r) => r.enabled === true && typeof r.name === 'string')
        .map((r) => r.name as string),
    };
  }

  async ensureContainer(accountId: string, container: string): Promise<void> {
    if (!CONTAINER_NAME.test(container)) throw new JobFailure('bad_container', 'refusing a malformed container name');
    await this.call('PUT', this.url(accountId, `/blobServices/default/containers/${container}`), 'create the container', { properties: { publicAccess: 'None' } });
  }
}

// ── PostgreSQL adapter (content-hash table) ──────────────────────────────────

/** The read-back SQL: markers only, no row data. Run in the tenant database. */
export function readContentHashSteps(databaseName: string): PgStep[] {
  if (!/^lhds_[a-z0-9_]{1,40}$/.test(databaseName)) throw new JobFailure('bad_database_name', 'refusing a malformed tenant database name; nothing was sent');
  const reg = `to_regclass('public.${CONTENT_HASH_TABLE}')`;
  return [
    {
      db: databaseName,
      sql: [
        `SELECT 'LOOM_HASH_EXISTS=' || CASE WHEN ${reg} IS NOT NULL THEN 't' ELSE 'f' END;`,
        `SELECT 'LOOM_HASH_COL=' || column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${CONTENT_HASH_TABLE}' ORDER BY ordinal_position;`,
        `SELECT 'LOOM_HASH_PK=' || a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indrelid = ${reg} AND i.indisprimary ORDER BY a.attnum;`,
      ].join('\n'),
    },
  ];
}

/** ContentHashHost over the shared PostgreSQL Job runner (runs as the stamp PG administrator, in the tenant database only). */
export class PgContentHashHost implements ContentHashHost {
  constructor(private readonly pg: PgSqlRunner) {}

  async ensureContentHashTable(tenantId: string, databaseName: string): Promise<void> {
    await this.pg.runPgJob(tenantId, contentHashSteps(databaseName));
  }

  async readContentHashTable(tenantId: string, databaseName: string): Promise<ContentHashReadback> {
    const logs = await this.pg.runPgJob(tenantId, readContentHashSteps(databaseName));
    const ex = /^LOOM_HASH_EXISTS=([tf])$/m.exec(logs);
    if (!ex) throw new JobFailure('pg_job_unproven', `the PostgreSQL read-back job completed but printed no LOOM_HASH_EXISTS line, so whether ${CONTENT_HASH_TABLE} exists is NOT established`);
    return {
      exists: ex[1] === 't',
      columns: [...logs.matchAll(/^LOOM_HASH_COL=(\S+)$/gm)].map((m) => m[1] as string),
      primaryKey: [...logs.matchAll(/^LOOM_HASH_PK=(\S+)$/gm)].map((m) => m[1] as string),
    };
  }
}

/** Production wiring: the ARM storage adapter and the PG adapter over the one shared runner. */
export function dicomHostsFromConfig(t: TenantArmConfig, authorityHost: string, pg: PgSqlRunner): { storage: DicomStorageHost; hashes: ContentHashHost } {
  const credential = new DefaultAzureCredential({ authorityHost: `https://${authorityHost}` });
  return {
    storage: new RestDicomStorageHost({ armEndpoint: t.armEndpoint, token: async (scope) => (await credential.getToken(scope)).token }),
    hashes: new PgContentHashHost(pg),
  };
}
