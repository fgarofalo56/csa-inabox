/**
 * Azure SQL Database family client — TDS query against
 * <server>.database.windows.net (Commercial) or .database.usgovcloudapi.net
 * (Gov), plus ARM REST for server/database/MI listing, mirroring, and
 * geo-replication wiring.
 *
 * Auth: console UAMI via ChainedTokenCredential (same pattern as
 * synapse-sql-client). The UAMI must be granted as an AAD-only admin on
 * each Azure SQL server it queries, and Reader at the subscription level
 * for the listing calls.
 *
 * v3.0 scope:
 *   - listServers / listDatabases / getDatabase           — ARM REST
 *   - listManagedInstances                                — ARM REST (list-only)
 *   - executeQuery(server, database, sql)                 — TDS + AAD token
 *   - enableMirroring(server, db)                         — Azure-native change replication: runs the REAL `sys.sp_change_feed_enable_db` DDL (the CDC primitive Fabric mirroring consumes, but it is an Azure SQL feature). NO Microsoft Fabric workspace and NO `LOOM_*_LIVE` flag is required — the Azure-native path is the default. Captured changes are landed to ADLS Bronze by the Loom mirroring engine (lib/azure/mirror-engine.ts).
 *   - enableReplication(server, db, replica)              — ARM create geo-secondary
 *   - enableSqlServer2025Features(server, db)             — runs SET options for JSON_AGG / regex / vector (no-op on SQL Server 2022 or older — caller gets a MessageBar).
 */

import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { ChainedTokenCredential, DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import sql from 'mssql';
import { tsql, type TrustedSql } from '@/lib/sql/trusted-sql';
import { armBase, getSqlSuffix } from './cloud-endpoints';
import type { RestorableWindow, RestoreStatus } from './sql-restore-model';
import { normalizeRestoreStatus } from './sql-restore-model';
import { admitSqlHost, SqlHostRefusedError } from './sql-host-policy';
import { explicitPool, type SqlExplicitAuth } from './sql-explicit-auth';

function arm(): string {
  // Sovereign-cloud ARM base (cloud-endpoints honors LOOM_ARM_ENDPOINT + AZURE_CLOUD).
  // Commercial: ARM commercial host   Gov: management.usgovcloudapi.net
  return armBase();
}

function sqlHostSuffix(): string {
  // LOOM_AZURE_SQL_HOST_SUFFIX: explicit per-instance override (rare edge cases).
  // Default: cloud-aware from LOOM_CLOUD / AZURE_CLOUD via getSqlSuffix().
  //   Commercial / GCC      → database.windows.net
  //   GCC-High / IL5 / DoD  → database.usgovcloudapi.net
  return process.env.LOOM_AZURE_SQL_HOST_SUFFIX || getSqlSuffix();
}

/** TDS AAD token scope, cloud-correct (https://<sql-suffix>/.default). */
function sqlScope(): string {
  return `https://${sqlHostSuffix()}/.default`;
}

const uamiClientId = process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID;
const credential = uamiClientId
  ? new ChainedTokenCredential(new AcaManagedIdentityCredential(), new ManagedIdentityCredential({ clientId: uamiClientId }), new DefaultAzureCredential())
  : new DefaultAzureCredential();

export class AzureSqlError extends Error {
  status: number;
  body?: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'AzureSqlError';
    this.status = status;
    this.body = body;
  }
}

async function armToken(): Promise<string> {
  const t = await credential.getToken(`${arm()}/.default`);
  if (!t?.token) throw new AzureSqlError('Failed to acquire AAD token for ARM', 401);
  return t.token;
}

async function armRequest<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  return (await armCall<T>(path, init)).json;
}

/** Did a create PUT make a new database? ARM answers 200, or names an update, when it changed an existing one. */
function madeNew(status: number, json: any): boolean {
  return status !== 200 && !/^(update|upgrade|alter)/i.test(String(json?.operation ?? ''));
}

/** A database name as one URL path segment; `.` and `..` would address its parent. */
function databaseSegment(name: string): string {
  if (/^\.{1,2}$/.test(name)) throw new AzureSqlError(`'${name}' is not a database name.`, 400);
  return encodeURIComponent(name);
}

async function armCall<T = any>(path: string, init: RequestInit = {}): Promise<{ status: number; json: T }> {
  const token = await armToken();
  const url = `${arm()}${path}`;
  const res = await armCountedFetch(url, {
    ...init,
    headers: {
      'authorization': `Bearer ${token}`,
      'content-type': 'application/json',
      'accept': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    },
    cache: 'no-store',
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* leave as text */ }
  if (!res.ok) {
    const msg = (json?.error?.message || text || 'ARM call failed').toString();
    throw new AzureSqlError(msg, res.status, json || text);
  }
  return { status: res.status, json: json as T };
}

// ============================================================
// Listing (ARM)
// ============================================================

export interface AzureSqlServer {
  id: string;
  name: string;
  location: string;
  fqdn: string;
  state?: string;
  administratorLogin?: string;
  publicNetworkAccess?: 'Enabled' | 'Disabled';
  version?: string;
}

export async function listServers(subscriptionId?: string): Promise<AzureSqlServer[]> {
  const sub = subscriptionId || process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) throw new AzureSqlError('LOOM_SUBSCRIPTION_ID not set', 400);
  const res = await armRequest<{ value: any[] }>(
    `/subscriptions/${sub}/providers/Microsoft.Sql/servers?api-version=2023-08-01-preview`,
  );
  return (res.value || []).map((s) => ({
    id: s.id,
    name: s.name,
    location: s.location,
    fqdn: s.properties?.fullyQualifiedDomainName || `${s.name}.${sqlHostSuffix()}`,
    state: s.properties?.state,
    administratorLogin: s.properties?.administratorLogin,
    publicNetworkAccess: s.properties?.publicNetworkAccess,
    version: s.properties?.version,
  }));
}

export interface AzureSqlDatabase {
  id: string;
  name: string;
  location: string;
  sku?: { name: string; tier: string; family?: string; capacity?: number };
  status?: string;
  maxSizeBytes?: number;
  collation?: string;
  createMode?: string;
  zoneRedundant?: boolean;
  /** Serverless auto-pause delay in minutes (-1 = never pause). GP serverless only. */
  autoPauseDelay?: number;
  /** Serverless minimum vCores. GP serverless only. */
  minCapacity?: number;
  /** When this database was created; a later one with the same name has another date. */
  creationDate?: string;
  tags?: Record<string, string>;
}

export async function listDatabases(serverIdOrName: string): Promise<AzureSqlDatabase[]> {
  const path = serverIdOrName.startsWith('/')
    ? `${serverIdOrName}/databases?api-version=2023-08-01-preview`
    : await defaultServerScopePath(serverIdOrName, 'databases');
  const res = await armRequest<{ value: any[] }>(path);
  return (res.value || [])
    .filter((d) => d.name !== 'master')
    .map((d) => ({
      id: d.id,
      name: d.name,
      location: d.location,
      sku: d.sku ? { name: d.sku.name, tier: d.sku.tier, family: d.sku.family, capacity: d.sku.capacity } : undefined,
      status: d.properties?.status,
      maxSizeBytes: d.properties?.maxSizeBytes,
      collation: d.properties?.collation,
      createMode: d.properties?.createMode,
      zoneRedundant: d.properties?.zoneRedundant,
      autoPauseDelay: d.properties?.autoPauseDelay,
      minCapacity: d.properties?.minCapacity,
    }));
}

export async function getDatabase(serverIdOrName: string, dbName: string): Promise<AzureSqlDatabase> {
  const base = serverIdOrName.startsWith('/')
    ? serverIdOrName
    : await defaultServerScope(serverIdOrName);
  const res = await armRequest<any>(`${base}/databases/${databaseSegment(dbName)}?api-version=2023-08-01-preview`);
  return {
    id: res.id,
    name: res.name,
    location: res.location,
    sku: res.sku ? { name: res.sku.name, tier: res.sku.tier, family: res.sku.family, capacity: res.sku.capacity } : undefined,
    status: res.properties?.status,
    maxSizeBytes: res.properties?.maxSizeBytes,
    collation: res.properties?.collation,
    createMode: res.properties?.createMode,
    zoneRedundant: res.properties?.zoneRedundant,
    autoPauseDelay: res.properties?.autoPauseDelay,
    minCapacity: res.properties?.minCapacity,
    creationDate: res.properties?.creationDate,
    tags: res.tags,
  };
}

export interface ManagedInstance {
  id: string;
  name: string;
  location: string;
  state?: string;
  fqdn?: string;
  sku?: { name: string; tier: string };
}

export async function listManagedInstances(subscriptionId?: string): Promise<ManagedInstance[]> {
  const sub = subscriptionId || process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) throw new AzureSqlError('LOOM_SUBSCRIPTION_ID not set', 400);
  const res = await armRequest<{ value: any[] }>(
    `/subscriptions/${sub}/providers/Microsoft.Sql/managedInstances?api-version=2023-08-01-preview`,
  );
  return (res.value || []).map((m) => ({
    id: m.id,
    name: m.name,
    location: m.location,
    state: m.properties?.state,
    fqdn: m.properties?.fullyQualifiedDomainName,
    sku: m.sku ? { name: m.sku.name, tier: m.sku.tier } : undefined,
  }));
}

// ============================================================
// Database provisioning (ARM PUT — Microsoft.Sql/servers/databases)
// ============================================================

export interface CreateDatabaseSpec {
  /** Existing logical server name or ARM id to create the DB on. */
  server: string;
  /** New database name. */
  name: string;
  /** Region — defaults to the server's region when omitted. */
  location?: string;
  /** Service objective / SKU name (e.g. GP_S_Gen5_2, S0, Basic). */
  skuName?: string;
  /** Tier (Basic | Standard | Premium | GeneralPurpose | BusinessCritical | Hyperscale). */
  tier?: string;
  /** Sample schema to seed (AdventureWorksLT). */
  sampleName?: string;
  /** Zone redundancy. */
  zoneRedundant?: boolean;
  maxSizeBytes?: number;
  /** Database collation. Default applied by ARM: SQL_Latin1_General_CP1_CI_AS.
   *  Set at create time only; immutable after the database exists. */
  collation?: string;
  /** Backup storage redundancy. ARM validates against region/tier availability. */
  requestedBackupStorageRedundancy?: 'Geo' | 'GeoZone' | 'Local' | 'Zone';
  /** Full ARM resource ID of a public maintenance configuration (SQLDB scope).
   *  Use listDbMaintenanceConfigs() to discover valid IDs for the server's
   *  region. Only honored on vCore tiers (GP, BC, HS). */
  maintenanceConfigurationId?: string;
  /** Tags for the new database. */
  tags?: Record<string, string>;
}

export interface MaintenanceConfig {
  /** Full ARM resource ID — pass as CreateDatabaseSpec.maintenanceConfigurationId. */
  id: string;
  /** Configuration name, e.g. SQL_EastUS2_DB_1. */
  name: string;
  /** Human-friendly window description for the UI dropdown. */
  displayName: string;
}

/**
 * Lists available public maintenance configurations for a given Azure region,
 * scope=SQLDB. Use a returned `id` as `maintenanceConfigurationId` in
 * CreateDatabaseSpec. An empty array means the region publishes no SQLDB
 * windows (the database then uses the System default policy) — that is an
 * honest gate, not an error. Resolves to the sovereign ARM host automatically
 * via armBase() (Commercial / Gov / DoD) with no per-cloud branching here.
 */
export async function listDbMaintenanceConfigs(location: string): Promise<MaintenanceConfig[]> {
  if (!location) return [];
  try {
    const filter = encodeURIComponent(`location eq '${location}' and maintenanceScope eq 'SQLDB'`);
    const res = await armRequest<{ value: any[] }>(
      `/providers/Microsoft.Maintenance/publicMaintenanceConfigurations?api-version=2023-09-01&$filter=${filter}`,
    );
    return (res.value || []).map((c) => {
      const name: string = c.name || '';
      const displayName = name.endsWith('_DB_1')
        ? 'Weekday window (Mon–Thu 10 PM – 6 AM local)'
        : name.endsWith('_DB_2')
          ? 'Weekend window (Fri–Sun 10 PM – 6 AM local)'
          : name;
      return { id: c.id, name, displayName };
    });
  } catch {
    // Maintenance API may be unavailable in a region or boundary; fall back to
    // System default rather than blocking the create flow.
    return [];
  }
}

export async function createDatabase(
  spec: CreateDatabaseSpec,
): Promise<{ ok: true; id: string; serverId: string; created: boolean; status?: string } | { ok: false; error: string; status: number }> {
  if (!spec.server || !spec.name) {
    return { ok: false, error: 'server and name are required', status: 400 };
  }
  try {
    const scope = spec.server.startsWith('/') ? spec.server : await defaultServerScope(spec.server);
    // Resolve the server's region if the caller did not provide one.
    let location = spec.location;
    if (!location) {
      const servers = await listServers();
      location = servers.find((s) => s.id === scope || s.name === spec.server)?.location;
    }
    if (!location) return { ok: false, error: 'location could not be resolved for the target server', status: 400 };
    const id = `${scope}/databases/${databaseSegment(spec.name)}`;
    const body: any = {
      location,
      ...(spec.tags ? { tags: spec.tags } : {}),
      properties: {
        ...(spec.sampleName ? { sampleName: spec.sampleName } : {}),
        ...(typeof spec.zoneRedundant === 'boolean' ? { zoneRedundant: spec.zoneRedundant } : {}),
        ...(spec.maxSizeBytes ? { maxSizeBytes: spec.maxSizeBytes } : {}),
        ...(spec.collation ? { collation: spec.collation } : {}),
        ...(spec.requestedBackupStorageRedundancy
          ? { requestedBackupStorageRedundancy: spec.requestedBackupStorageRedundancy }
          : {}),
        ...(spec.maintenanceConfigurationId
          ? { maintenanceConfigurationId: spec.maintenanceConfigurationId }
          : {}),
      },
      ...(spec.skuName ? { sku: { name: spec.skuName, ...(spec.tier ? { tier: spec.tier } : {}) } } : {}),
    };
    const { status, json } = await armCall<any>(`${id}?api-version=${SQL_API_VERSION}`, { method: 'PUT', body: JSON.stringify(body) });
    return { ok: true, id: json?.id || id, serverId: scope, created: madeNew(status, json), status: json?.properties?.status };
  } catch (e: any) {
    const status = e instanceof AzureSqlError ? e.status : 502;
    return { ok: false, error: e?.message || String(e), status };
  }
}

async function defaultServerScope(serverName: string): Promise<string> {
  // Resolve a bare server name to a full ARM scope via a subscription-level
  // list. Cached per process for the session lifetime.
  const cache = (defaultServerScope as any)._c as Map<string, string> | undefined;
  const c = cache || new Map<string, string>();
  if (!cache) (defaultServerScope as any)._c = c;
  if (c.has(serverName)) return c.get(serverName)!;
  const servers = await listServers();
  const hit = servers.find((s) => s.name === serverName);
  if (!hit) throw new AzureSqlError(`Server '${serverName}' not found in subscription`, 404);
  c.set(serverName, hit.id);
  return hit.id;
}

async function defaultServerScopePath(serverName: string, suffix: string): Promise<string> {
  const base = await defaultServerScope(serverName);
  return `${base}/${suffix}?api-version=2023-08-01-preview`;
}

// ============================================================
// TDS query path (TDS + AAD)
// ============================================================

const pools: Map<string, sql.ConnectionPool> = new Map();

// ============================================================
// Cross-replica cancel intents (#3400)
// ============================================================
//
// Moved WHOLESALE to ./azure-sql-cancel-intents — a bounded context of its own,
// and keeping it here took this module past the 1500-LOC monolith-creep warn
// line. Re-exported so every existing import of these symbols from
// `@/lib/azure/azure-sql-client` keeps resolving, to the SAME module instance:
// `liveRequests` is shared mutable state between the query path below and the
// watcher, so there must be exactly one of it.
//
// #3400/#3399 — DO NOT "FIX" THIS WITH SESSION AFFINITY. `liveRequests` is
// in-process state scoped to ONE Container App replica, so a cancel POST
// routinely lands on a replica that never started the query. This module used to
// tell the reader to set `ingress.stickySessions.affinity: 'sticky'` or run a
// single replica. Both are wrong for this estate and one is forbidden:
// `loom-console` ran `multiRevision: true` with `minReplicas: 2` until
// 2026-09-20 and runs Single mode with `minReplicas: 2` now
// (admin-plane/main.bicep). THE REPLICA COUNT IS WHAT MAKES PER-REPLICA STATE
// WRONG, and it did not change. What changed is WHY affinity is forbidden:
// ACA REQUIRES `affinity:'none'` in multiple-revision mode, so that
// requirement — not intent — used to be what kept sticky out. Single mode
// lifts it, so app-deployments.bicep now asserts `affinity:'none'` for EVERY
// ingress app rather than only multiRevision ones — so a
// reader who followed the old advice would have it reverted by the next deploy,
// after breaking the roll. `lib/auth/msal.ts` documents the same intent from the
// other side: the console is deliberately scaled out with affinity OFF because
// the MSAL token cache is Cosmos-persisted.
//
// The answer is the CROSS-REPLICA CANCEL SIGNAL implemented in the module this
// block re-exports — a TTL'd intent keyed by requestId that each replica polls
// for its OWN live keys. The full rationale, and the record of what was wrong
// before, live there beside the code; this note exists so a reader who only ever
// opens azure-sql-client.ts still finds it. `cancel.test.ts`'s
// `cancel route honesty (#3400)` block asserts all three files carry it.

export {
  liveRequests,
  CANCEL_INTENT_CONTAINER,
  CANCEL_INTENT_TTL_SECONDS,
  cancelIntentStoreConfigured,
  cancelIntentUnavailableReason,
  recordCancelIntent,
  registerLiveRequest,
  unregisterLiveRequest,
  _setCancelIntentStore,
  _pollCancelIntentsOnce,
} from './azure-sql-cancel-intents';
export type { CancelIntentStore } from './azure-sql-cancel-intents';

import { liveRequests, registerLiveRequest, unregisterLiveRequest } from './azure-sql-cancel-intents';

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  executionMs: number;
  truncated: boolean;
}

const MAX_ROWS = 5_000;

/** Options every token-authenticated query accepts. */
export interface SqlTargetOptions {
  /** One of Loom's own code paths, reaching a database the deployment configured. */
  platform?: boolean;
}

/** Run a host-policy check, reporting a refusal as this client's error type. */
async function policed<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (e) {
    if (e instanceof SqlHostRefusedError) throw new AzureSqlError(e.message, e.status, { code: e.code });
    throw e;
  }
}

async function getPool(server: string, database: string, target: SqlTargetOptions = {}): Promise<sql.ConnectionPool> {
  // Before the token and before an open pool is reused.
  const host = await policed(() => admitSqlHost(server, { database, platform: target.platform }));
  const key = `${host}/${database}`;
  const existing = pools.get(key);
  if (existing?.connected) return existing;
  const tok = await credential.getToken(sqlScope());
  if (!tok?.token) throw new AzureSqlError('Failed to acquire AAD token for Azure SQL', 401);
  const pool = new sql.ConnectionPool({
    server: host,
    database,
    options: { encrypt: true, trustServerCertificate: false },
    authentication: {
      type: 'azure-active-directory-access-token',
      options: { token: tok.token },
    },
    pool: { max: 10, min: 0, idleTimeoutMillis: 60_000 },
    requestTimeout: 60_000,
    connectionTimeout: 30_000,
  } as sql.config);
  await pool.connect();
  pools.set(key, pool);
  pool.on('error', () => pools.delete(key));
  return pool;
}

export async function executeQuery(
  server: string,
  database: string,
  sqlText: string,
  opts?: { requestId?: string } & SqlTargetOptions,
): Promise<QueryResult> {
  const started = Date.now();
  const pool = await getPool(server, database, opts);
  const request = pool.request();
  // Register the live Request so the cancel route can send a TDS ATTENTION
  // packet for this exact in-flight query. Registered BEFORE .query() so a
  // cancel that races the start still lands on the right Request. Registering
  // also starts this replica's cancel-intent watcher (#3400), so a cancel that
  // landed on a DIFFERENT replica still reaches this Request.
  if (opts?.requestId) registerLiveRequest(opts.requestId, request);
  try {
    const result = await request.query(sqlText);
    const recordset = result.recordset || [];
    const columns = recordset.length ? Object.keys(recordset[0]) : [];
    const rows = recordset.slice(0, MAX_ROWS).map((r: any) => columns.map((c) => r[c]));
    return {
      columns,
      rows,
      rowCount: recordset.length,
      executionMs: Date.now() - started,
      truncated: recordset.length > MAX_ROWS,
    };
  } finally {
    if (opts?.requestId) unregisterLiveRequest(opts.requestId);
  }
}

// ============================================================
// Batch query (multi-result-set + in-band messages)
// ============================================================

/** Server-side row cap for batch queries — honest "showing first N" in the UI. */
export const MAX_ROWS_BATCH = 10_000;

/** An in-band SQL message (PRINT / RAISERROR severity ≤ 10 / done-with-counts). */
export interface InfoMessage {
  message: string;
  number: number;
  /** SQL severity class: 0 = PRINT/info, 1–10 = warning, > 10 = error. */
  severity: number;
  lineNumber: number;
  serverName: string;
  procName: string;
}

/** One result set from a batch, already capped + flattened to a row matrix. */
export interface RecordsetSlice {
  columns: string[];
  rows: unknown[][];
  /** Total rows the statement produced before the 10k cap. */
  rowCount: number;
  truncated: boolean;
}

export interface BatchQueryResult {
  recordsets: RecordsetSlice[];
  messages: InfoMessage[];
  /** One count per statement, from mssql result.rowsAffected[]. */
  rowsAffected: number[];
  executionMs: number;
}

/**
 * Batch-aware TDS query: captures ALL result sets from a multi-statement batch
 * (`result.recordsets[]`) AND every in-band SQL message (PRINT / RAISERROR with
 * severity ≤ 10 / statement done-with-count messages). The 10k row cap applies
 * per result set with an honest truncation flag — parity with the SSMS / Azure
 * Data Studio / Fabric SQL editor results pane (multiple grids + Messages tab).
 *
 * Cloud behavior: identical across Commercial, GCC, GCC-High, and DoD — TDS is
 * the on-wire protocol; the only cloud variable is the host suffix
 * (database.windows.net vs database.usgovcloudapi.net), already resolved by
 * sqlHostSuffix() + LOOM_AZURE_SQL_HOST_SUFFIX. No Microsoft Fabric dependency.
 */
export async function executeQueryBatch(
  server: string,
  database: string,
  sqlText: string,
  opts?: { requestId?: string } & SqlTargetOptions,
): Promise<BatchQueryResult> {
  const started = Date.now();
  const pool = await getPool(server, database, opts);
  const request = pool.request();
  // Register the live Request so the cancel route can send a TDS ATTENTION
  // packet for this exact in-flight query. Registered BEFORE .query() so a
  // cancel that races the start still lands on the right Request. Registering
  // also starts this replica's cancel-intent watcher (#3400), so a cancel that
  // landed on a DIFFERENT replica still reaches this Request.
  if (opts?.requestId) registerLiveRequest(opts.requestId, request);
  const messages: InfoMessage[] = [];
  // Attach the info listener BEFORE .query() — tedious emits 'info' events
  // during result-set processing, before the Promise resolves.
  request.on('info', (msg: any) => {
    messages.push({
      message: msg?.message || '',
      number: msg?.number || 0,
      severity: msg?.class ?? 0,
      lineNumber: msg?.lineNumber || 0,
      serverName: msg?.serverName || '',
      procName: msg?.procName || '',
    });
  });
  let result: sql.IResult<any>;
  try {
    result = await request.query(sqlText);
  } finally {
    if (opts?.requestId) unregisterLiveRequest(opts.requestId);
  }
  // result.recordsets is an array of arrays: one element per SELECT in the batch.
  const rawSets: any[][] = Array.isArray(result.recordsets) && result.recordsets.length
    ? (result.recordsets as any[][])
    : (result.recordset ? [result.recordset] : []);
  const recordsets: RecordsetSlice[] = rawSets.map((rs) => {
    const cols = rs.length ? Object.keys(rs[0]) : [];
    const rows = rs.slice(0, MAX_ROWS_BATCH).map((r: any) =>
      cols.map((c) => (r[c] !== undefined ? r[c] : null)),
    );
    return { columns: cols, rows, rowCount: rs.length, truncated: rs.length > MAX_ROWS_BATCH };
  });
  return {
    recordsets,
    messages,
    rowsAffected: Array.isArray(result.rowsAffected) ? result.rowsAffected : [],
    executionMs: Date.now() - started,
  };
}

/**
 * Parameterized query — returns the raw recordset (array of row objects) so
 * callers can read named catalog columns.
 *
 * SECURITY CONTRACT — enforced by the compiler, not by this comment.
 *
 *   `params` are bound as `@p0`, `@p1`, … and are safe: a bound value can never
 *   be re-parsed as SQL. **That guarantee covers the VALUES ONLY.**
 *
 *   `sqlText` is executed verbatim, so binding does nothing for text spliced
 *   into the statement itself. It is therefore typed {@link TrustedSql}: a
 *   branded type only the constructors in `@/lib/sql/trusted-sql` can produce
 *   (`tsql` for a module-literal statement, `quotedIdentifier`/`quotedName` for
 *   catalog and config identifiers, `integerLiteral` for numeric spans,
 *   `containedCheckExpression` for the one free-text fragment). Handing this
 *   function a raw `string` is a COMPILE ERROR.
 *
 *   An earlier revision of this comment asserted that "no string-injection path
 *   exists" and that this was "used only by the sql-objects navigator". Both
 *   were wrong: the first was true of `params` and false of `sqlText`, and the
 *   second was false of six call sites. Read as a whole-function guarantee, it
 *   is exactly how a caller-supplied CHECK expression reached `.query()` here
 *   verbatim (CodeQL js/sql-injection #789, fixed in `addConstraint`). Fixing
 *   that ONE caller left the shape intact — a seventh could have been added with
 *   nothing structurally stopping it — so the guarantee now lives in the type
 *   rather than in a paragraph asking call sites to be careful.
 */
export async function executeParameterized<T = Record<string, unknown>>(
  server: string,
  database: string,
  sqlText: TrustedSql,
  params: Array<string | number | boolean> = [],
  target?: SqlTargetOptions,
): Promise<T[]> {
  const pool = await getPool(server, database, target);
  const request = pool.request();
  params.forEach((v, i) => request.input(`p${i}`, v));
  const result = await request.query(sqlText);
  return (result.recordset || []) as T[];
}

/**
 * `executeParameterized`, but honoring an explicit stored credential when one
 * is supplied — the same `auth ? credential : UAMI` shape `listTablesWithAuth`
 * already uses, extended to carry bound parameters.
 *
 * The mirror engine needs this: its reads are parameterized (`OBJECT_ID(@p0)`
 * and friends), and `executeWithCredential` binds no parameters, so before this
 * existed there was no way for the engine to read a source as anything other
 * than the Console UAMI. That is precisely why a mirror could browse a source's
 * tables with the operator's stored login but not replicate them.
 *
 * When `auth` is absent this delegates to the pooled UAMI path — identical
 * behaviour, so adopting it at a call site is never a regression. The explicit
 * path opens a short-lived pool per call (mirroring `executeWithCredential`)
 * because pooling per-credential would mean caching secret material in memory
 * keyed by connection, which this codebase deliberately does not do.
 *
 * `sqlText` carries the same {@link TrustedSql} contract as
 * {@link executeParameterized} — it reaches the identical `request.query()`
 * sink, so a raw `string` is a compile error here too.
 */
export async function executeParameterizedWithAuth<T = Record<string, unknown>>(
  server: string,
  database: string,
  sqlText: TrustedSql,
  params: Array<string | number | boolean> = [],
  auth?: SqlExplicitAuth,
): Promise<T[]> {
  if (!auth) return executeParameterized<T>(server, database, sqlText, params);
  const pool = await policed(() => explicitPool(server, database, auth));
  try {
    await pool.connect();
    const request = pool.request();
    params.forEach((v, i) => request.input(`p${i}`, v));
    const result = await request.query(sqlText);
    return (result.recordset || []) as T[];
  } finally {
    await pool.close().catch(() => { /* already closed */ });
  }
}

// ============================================================
// Credential-backed query path (SQL login / connection string)
//
// The default query paths above authenticate as the Console UAMI (AAD token).
// A Loom **Connection** can instead carry a SQL login + password or a full
// connection string, with the secret stored in Key Vault (never in Cosmos). The
// mirror's credential-aware table enumerator resolves that KV secret and queries
// the source with it here — so a source that only accepts SQL auth (no Entra
// admin for the UAMI) still enumerates its real tables. A transient pool is used
// (no caching of password-backed pools) and always closed.
//
// WHY `sqlText` IS `string` HERE AND `TrustedSql` ON executeParameterized:
//   `executeQuery`, `executeQueryBatch` and `executeWithCredential` are the
//   DELIBERATE arbitrary-SQL doors — they back the T-SQL query editor and the
//   report designer's custom `SELECT`, whose product contract IS "run what the
//   author wrote". Branding them would only be honest via a cast that proves
//   nothing, i.e. the universal escape hatch `@/lib/sql/trusted-sql` refuses to
//   ship. `executeParameterized` is different in kind: every one of its callers
//   assembles a statement in code, so the type can be made to hold. Naming this
//   split rather than implying uniform coverage is the point — an unstated
//   assumption here is what CodeQL js/sql-injection #789 grew out of.
// ============================================================

export type { SqlPasswordAuth, SqlConnStringAuth, SqlExplicitAuth } from './sql-explicit-auth';

export async function executeWithCredential<T = Record<string, unknown>>(
  server: string,
  database: string,
  sqlText: string,
  auth: SqlExplicitAuth,
): Promise<T[]> {
  const pool = await policed(() => explicitPool(server, database, auth));
  try {
    await pool.connect();
    const result = await pool.request().query(sqlText);
    return (result.recordset || []) as T[];
  } finally {
    await pool.close().catch(() => { /* already closed */ });
  }
}

// ============================================================
// Mirroring (Fabric Mirror to OneLake)
// ============================================================

export interface MirroringConfig {
  enabled: boolean;
  /** Azure-native by default; legacy optional field kept for back-compat. */
  fabricMirrorEndpoint?: string;
  backend?: 'azure-native-cdc';
  state?: 'Disabled' | 'Initializing' | 'Running' | 'Stopped' | 'Error' | 'NotConfigured';
  lastError?: string;
  /** Honest disclosure of the downstream Azure-native sink (no Fabric). */
  note?: string;
  deferredReason?: string;
}

/**
 * Enable Azure-native change replication ("mirroring") on an Azure SQL database.
 *
 * Per .claude/rules/no-fabric-dependency.md this is **Azure-native, no Microsoft
 * Fabric**: it turns on the database **change feed** via the real
 * `sys.sp_change_feed_enable_db` primitive (the same CDC engine Fabric mirroring
 * consumes under the hood, but it is an Azure SQL feature). The captured changes
 * are streamed to ADLS **Bronze Delta** by an ADF CDC / Synapse Link copy or the
 * Loom mirroring engine — wired by the mirrored-database item, not Fabric.
 *
 * This runs REAL DDL (the toggle is an explicit user action). The console
 * identity must be `db_owner` (or have `ALTER DATABASE`) on the target DB; a
 * permission/feature failure surfaces verbatim as `state:'Error'` (no fake
 * success, no Fabric gate) per no-vaporware.md.
 */
export async function enableMirroring(
  server: string,
  database: string,
  _legacyFabricMirrorEndpoint?: string,
  /**
   * Explicit stored-connection credential. Enabling the change feed is a
   * db_owner-level operation, so it must run as the SAME identity the mirror
   * reads with — otherwise a source reachable only by the operator's stored SQL
   * login fails here even though every subsequent read would have succeeded.
   */
  auth?: SqlExplicitAuth,
): Promise<MirroringConfig> {
  const note =
    'Change feed enabled (Azure-native CDC). Stream the captured changes to ADLS ' +
    'Bronze Delta via an ADF CDC pipeline / Synapse Link copy or the Loom mirroring ' +
    'engine — no Microsoft Fabric workspace required.';
  try {
    // sys.sp_change_feed_enable_db takes only @maxtrans / @pollinterval /
    // @destination_type (Microsoft Learn) — NOT @max_concurrent_workers (that
    // invalid param made every SQL mirror Start fail at parse with "is not a
    // parameter for procedure sp_change_feed_enable_db"). The documented enable
    // is the bare call (destination_type defaults to 0 = Synapse-Link/landing-
    // zone CDC, the Azure-native path — no Fabric).
    await executeParameterizedWithAuth(server, database, tsql`EXEC sys.sp_change_feed_enable_db;`, [], auth);
    return { enabled: true, backend: 'azure-native-cdc', state: 'Initializing', note };
  } catch (e: any) {
    const msg = (e?.message || String(e));
    // Idempotent: already enabled is success.
    if (/already enabled|already exists/i.test(msg)) {
      return { enabled: true, backend: 'azure-native-cdc', state: 'Running', note };
    }
    return {
      enabled: false,
      backend: 'azure-native-cdc',
      state: 'Error',
      lastError: msg,
      note: 'Enabling the change feed needs the console identity to be db_owner (or have ALTER DATABASE) on this database, and the change feed must be supported on this SQL tier.',
    };
  }
}

// ============================================================
// Geo-replication
// ============================================================

export interface ReplicaSpec {
  /** Replica server FQDN or ARM id */
  replicaServer: string;
  /** Replica database name (defaults to the primary db name) */
  replicaDatabaseName?: string;
  /** Replica region */
  location: string;
  /** SKU name (e.g., GP_Gen5_4) — defaults to primary */
  skuName?: string;
}

export async function enableReplication(
  server: string,
  database: string,
  replica: ReplicaSpec,
): Promise<{ ok: true; operationStatusLink?: string } | { ok: false; error: string }> {
  try {
    const primaryScope = server.startsWith('/') ? server : await defaultServerScope(server);
    const replicaScope = replica.replicaServer.startsWith('/')
      ? replica.replicaServer
      : await defaultServerScope(replica.replicaServer);
    const dbName = replica.replicaDatabaseName || database;
    const path = `${replicaScope}/databases/${databaseSegment(dbName)}?api-version=2023-08-01-preview`;
    const body = {
      location: replica.location,
      properties: {
        createMode: 'Secondary',
        sourceDatabaseId: `${primaryScope}/databases/${databaseSegment(database)}`,
      },
      ...(replica.skuName ? { sku: { name: replica.skuName } } : {}),
    };
    await armRequest(path, { method: 'PUT', body: JSON.stringify(body) });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// ============================================================
// Firewall rules (ARM REST — Microsoft.Sql/servers/firewallRules)
// ============================================================

export interface FirewallRule {
  name: string;
  startIpAddress: string;
  endIpAddress: string;
}

const SQL_API_VERSION = '2023-08-01-preview';

// ============================================================
// Compute & Storage scaling (ARM PATCH — Microsoft.Sql/servers/databases)
// ============================================================

export interface ScaleDatabaseSpec {
  /** Full ARM scope of the server (/subscriptions/.../servers/<name>) OR a bare server name. */
  serverId: string;
  /** Database name to scale. */
  database: string;
  /** DTU name (S0, S1, P1…), vCore name (GP_Gen5_4), or serverless name (GP_S_Gen5_2). */
  skuName: string;
  /** Basic | Standard | Premium | GeneralPurpose | BusinessCritical | Hyperscale */
  tier: string;
  /** Gen5 (vCore / serverless). Omit for DTU SKUs. */
  family?: string;
  /** DTU count or vCore count. */
  capacity?: number;
  /** Max storage in bytes; must be a multiple of 1,073,741,824 (1 GiB). */
  maxSizeBytes?: number;
  /** Serverless GP only. Auto-pause delay in minutes. -1 = disabled. */
  autoPauseDelay?: number;
  /** Serverless GP only. Minimum vCores (0.5 | 0.75 | 1 | …). */
  minCapacity?: number;
}

export interface ScaledSku {
  name?: string;
  tier?: string;
  family?: string;
  capacity?: number;
}

export interface ScaleDatabaseResult {
  ok: true;
  beforeSku: ScaledSku;
  afterSku: ScaledSku;
  /** Before/after serverless settings (present when the DB is GP serverless). */
  beforeAutoPauseDelay?: number;
  afterAutoPauseDelay?: number;
  beforeMinCapacity?: number;
  afterMinCapacity?: number;
  beforeMaxSizeBytes?: number;
  afterMaxSizeBytes?: number;
  /** Provisioning/operational state of the database after the LRO settled. */
  provisioningState: string;
  /** Async-operation outcome reported by ARM (Succeeded / Failed / …), if observed. */
  lroStatus?: string;
}

/**
 * Poll an ARM Long-Running-Operation (Azure-AsyncOperation / Location) URL to a
 * terminal state. Honours Retry-After (capped at 30s). Returns the final status
 * string ('Succeeded' | 'Failed' | 'Canceled') or undefined if there was no URL
 * / the poll could not be read (caller then re-GETs the resource for truth).
 */
async function pollScaleLro(url: string | null, token: string, timeoutMs = 600_000): Promise<string | undefined> {
  if (!url) return undefined;
  const deadline = Date.now() + timeoutMs;
  // Give ARM an initial beat before the first poll.
  await new Promise((r) => setTimeout(r, 2_000));
  while (Date.now() < deadline) {
    let res: Response;
    try {
      res = await armCountedFetch(url, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' });
    } catch {
      return undefined; // transient — caller re-GETs the resource for the real state
    }
    if (!res.ok) return undefined;
    const j: any = await res.json().catch(() => null);
    const status: string | undefined = j?.status;
    if (!status || status === 'Succeeded' || status === 'Failed' || status === 'Canceled') return status;
    const retryAfter = Math.min(Number(res.headers.get('retry-after') || '5') || 5, 30) * 1_000;
    await new Promise((r) => setTimeout(r, retryAfter));
  }
  return undefined;
}

/**
 * Scale an Azure SQL database's compute + storage via ARM PATCH on
 * Microsoft.Sql/servers/databases — change SKU (DTU ↔ vCore ↔ serverless),
 * vCore/DTU capacity, max storage, and serverless auto-pause / min-vCore.
 *
 * This is a REAL control-plane mutation: it GETs the before-SKU, PATCHes the
 * new SKU/properties, polls the Azure-AsyncOperation LRO to completion, then
 * GETs the after-SKU so the caller has an honest before/after receipt.
 *
 * The console UAMI must hold "SQL DB Contributor" (9b7fa17d-e63e-47b0-bb0a-15c516ac86ec)
 * — or Contributor — on the server's resource group; otherwise ARM returns 403,
 * which propagates as an AzureSqlError so the editor can render an honest gate
 * naming the missing role (per no-vaporware.md).
 */
export async function scaleDatabase(spec: ScaleDatabaseSpec): Promise<ScaleDatabaseResult> {
  if (!spec.serverId) throw new AzureSqlError('serverId is required', 400);
  if (!spec.database) throw new AzureSqlError('database is required', 400);
  if (!spec.skuName) throw new AzureSqlError('skuName is required', 400);
  if (!spec.tier) throw new AzureSqlError('tier is required', 400);
  if (typeof spec.maxSizeBytes === 'number' && spec.maxSizeBytes % 1_073_741_824 !== 0) {
    throw new AzureSqlError('maxSizeBytes must be a multiple of 1,073,741,824 (1 GiB)', 400);
  }

  const scope = spec.serverId.startsWith('/') ? spec.serverId : await defaultServerScope(spec.serverId);
  const dbPath = `${scope}/databases/${databaseSegment(spec.database)}?api-version=${SQL_API_VERSION}`;

  // 1. before-state
  const beforeDb = await armRequest<any>(dbPath);
  const beforeSku: ScaledSku = beforeDb?.sku
    ? { name: beforeDb.sku.name, tier: beforeDb.sku.tier, family: beforeDb.sku.family, capacity: beforeDb.sku.capacity }
    : {};

  // 2. PATCH body — only include fields the caller set.
  const sku: any = { name: spec.skuName, tier: spec.tier };
  if (spec.family) sku.family = spec.family;
  if (typeof spec.capacity === 'number') sku.capacity = spec.capacity;
  const properties: any = {};
  if (typeof spec.maxSizeBytes === 'number') properties.maxSizeBytes = spec.maxSizeBytes;
  if (typeof spec.autoPauseDelay === 'number') properties.autoPauseDelay = spec.autoPauseDelay;
  if (typeof spec.minCapacity === 'number') properties.minCapacity = spec.minCapacity;
  const patchBody: any = { sku };
  if (Object.keys(properties).length > 0) patchBody.properties = properties;

  // 3. PATCH via raw fetch so we can read the LRO headers (armRequest discards them).
  const token = await armToken();
  const patchRes = await armCountedFetch(`${arm()}${dbPath}`, {
    method: 'PATCH',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(patchBody),
    cache: 'no-store',
  });
  if (!patchRes.ok && patchRes.status !== 202) {
    const errText = await patchRes.text();
    let errJson: any = null;
    try { errJson = errText ? JSON.parse(errText) : null; } catch { /* leave as text */ }
    const msg = (errJson?.error?.message || errText || `Scale PATCH failed (HTTP ${patchRes.status})`).toString();
    throw new AzureSqlError(msg, patchRes.status, errJson || errText);
  }

  // 4. poll the LRO to a terminal state (202 path); a 200 means it was synchronous.
  const asyncOpUrl = patchRes.headers.get('azure-asyncoperation') || patchRes.headers.get('location') || null;
  const lroStatus = await pollScaleLro(asyncOpUrl, token);
  if (lroStatus === 'Failed' || lroStatus === 'Canceled') {
    throw new AzureSqlError(`Scale operation ${lroStatus.toLowerCase()} on ${spec.database}`, 502, { lroStatus });
  }

  // 5. after-state (source of truth — confirms ARM applied the SKU).
  const afterDb = await armRequest<any>(dbPath);
  const afterSku: ScaledSku = afterDb?.sku
    ? { name: afterDb.sku.name, tier: afterDb.sku.tier, family: afterDb.sku.family, capacity: afterDb.sku.capacity }
    : {};

  return {
    ok: true,
    beforeSku,
    afterSku,
    beforeAutoPauseDelay: beforeDb?.properties?.autoPauseDelay,
    afterAutoPauseDelay: afterDb?.properties?.autoPauseDelay,
    beforeMinCapacity: beforeDb?.properties?.minCapacity,
    afterMinCapacity: afterDb?.properties?.minCapacity,
    beforeMaxSizeBytes: beforeDb?.properties?.maxSizeBytes,
    afterMaxSizeBytes: afterDb?.properties?.maxSizeBytes,
    provisioningState: afterDb?.properties?.status || 'Online',
    lroStatus,
  };
}

export async function listFirewallRules(serverName: string): Promise<FirewallRule[]> {
  const scope = serverName.startsWith('/') ? serverName : await defaultServerScope(serverName);
  const res = await armRequest<{ value: any[] }>(`${scope}/firewallRules?api-version=${SQL_API_VERSION}`);
  return (res.value || []).map((r) => ({
    name: r.name,
    startIpAddress: r.properties?.startIpAddress,
    endIpAddress: r.properties?.endIpAddress,
  }));
}

export async function upsertFirewallRule(
  serverName: string,
  rule: FirewallRule,
): Promise<FirewallRule> {
  if (!rule.name || !rule.startIpAddress || !rule.endIpAddress) {
    throw new AzureSqlError('name, startIpAddress, endIpAddress are required', 400);
  }
  const scope = serverName.startsWith('/') ? serverName : await defaultServerScope(serverName);
  const path = `${scope}/firewallRules/${encodeURIComponent(rule.name)}?api-version=${SQL_API_VERSION}`;
  const res = await armRequest<any>(path, {
    method: 'PUT',
    body: JSON.stringify({
      properties: {
        startIpAddress: rule.startIpAddress,
        endIpAddress: rule.endIpAddress,
      },
    }),
  });
  return {
    name: res.name,
    startIpAddress: res.properties?.startIpAddress,
    endIpAddress: res.properties?.endIpAddress,
  };
}

export async function deleteFirewallRule(serverName: string, ruleName: string): Promise<void> {
  const scope = serverName.startsWith('/') ? serverName : await defaultServerScope(serverName);
  await armRequest<void>(
    `${scope}/firewallRules/${encodeURIComponent(ruleName)}?api-version=${SQL_API_VERSION}`,
    { method: 'DELETE' },
  );
}

// ============================================================
// AAD admin (ARM REST — Microsoft.Sql/servers/administrators)
// ============================================================

export interface AadAdmin {
  login: string;
  sid: string;       // Entra object id of the principal
  tenantId?: string;
  azureADOnlyAuthentication?: boolean;
}

export async function getAadAdmin(serverName: string): Promise<AadAdmin | null> {
  const scope = serverName.startsWith('/') ? serverName : await defaultServerScope(serverName);
  try {
    const res = await armRequest<any>(
      `${scope}/administrators/ActiveDirectory?api-version=${SQL_API_VERSION}`,
    );
    return {
      login: res.properties?.login,
      sid: res.properties?.sid,
      tenantId: res.properties?.tenantId,
      azureADOnlyAuthentication: res.properties?.azureADOnlyAuthentication,
    };
  } catch (e: any) {
    if (e?.status === 404) return null;
    throw e;
  }
}

export async function setAadAdmin(
  serverName: string,
  admin: AadAdmin,
): Promise<AadAdmin> {
  if (!admin.login || !admin.sid) {
    throw new AzureSqlError('login (UPN/group name) and sid (object id) are required', 400);
  }
  const scope = serverName.startsWith('/') ? serverName : await defaultServerScope(serverName);
  const res = await armRequest<any>(
    `${scope}/administrators/ActiveDirectory?api-version=${SQL_API_VERSION}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        properties: {
          administratorType: 'ActiveDirectory',
          login: admin.login,
          sid: admin.sid,
          tenantId: admin.tenantId,
        },
      }),
    },
  );
  return {
    login: res.properties?.login,
    sid: res.properties?.sid,
    tenantId: res.properties?.tenantId,
    azureADOnlyAuthentication: res.properties?.azureADOnlyAuthentication,
  };
}

// ============================================================
// SQL Server 2025 features
// ============================================================

export async function enableSqlServer2025Features(
  server: string,
  database: string,
): Promise<{ ok: boolean; engineEdition?: number; productVersion?: string; note?: string }> {
  try {
    const r = await executeQuery(
      server,
      database,
      "SELECT SERVERPROPERTY('EngineEdition') AS ee, SERVERPROPERTY('ProductVersion') AS pv;",
    );
    const ee = Number(r.rows?.[0]?.[0]);
    const pv = String(r.rows?.[0]?.[1] || '');
    const major = Number(pv.split('.')[0] || 0);
    if (major < 17) {
      return {
        ok: false,
        engineEdition: ee,
        productVersion: pv,
        note: 'SQL Server 2025 (major ≥17) required for native vector + JSON_AGG + regex. Current engine is older — features deferred.',
      };
    }
    // No-op DDL — features are surface-level T-SQL, no enablement step today.
    return { ok: true, engineEdition: ee, productVersion: pv };
  } catch (e: any) {
    return { ok: false, note: e?.message || String(e) };
  }
}

// ============================================================
// Point-in-time restore (ARM — Microsoft.Sql/servers/databases createMode=PointInTimeRestore)
//
// Per .claude/rules/no-fabric-dependency.md this is the pure Azure SQL control
// plane — zero Microsoft Fabric dependency. A PITR ALWAYS creates a NEW
// database (Azure SQL never restores in place); the console UAMI must hold
// "SQL DB Contributor" (or Contributor) on the server's resource group — the
// SAME role the scale panel documents (platform/fiab/bicep/modules/admin-plane/
// sql-rbac.bicep), so no new role/bicep is introduced. A 403 surfaces verbatim
// as an AzureSqlError so the editor renders an honest gate (no-vaporware.md).
// ============================================================

/** A dropped (deleted) database that can still be restored within retention. */
export interface RestorableDroppedDatabase {
  /** ARM id of the restorableDroppedDatabase resource. */
  id: string;
  /** Original database name (before the ` ,<deletionEpoch>` suffix ARM adds). */
  databaseName: string;
  /** ISO8601 deletion time — required as sourceDatabaseDeletionDate on restore. */
  deletionDate?: string;
  /** ISO8601 earliest restore time for this dropped DB. */
  earliestRestoreDate?: string;
  /** ISO8601 creation time of the original database. */
  creationDate?: string;
}

/**
 * Read the point-in-time restorable WINDOW for a live database from ARM:
 * `properties.earliestRestoreDate` (bounded by the backup-retention period) as
 * the lower bound and "now" (the most recent continuous log backup) as the
 * upper bound. Returns null when ARM does not publish an earliestRestoreDate
 * (e.g. a database created moments ago) — the caller then surfaces an honest
 * "no restore points yet" state rather than a fake window.
 */
export async function getRestorableWindow(
  serverIdOrName: string,
  dbName: string,
): Promise<RestorableWindow | null> {
  const base = serverIdOrName.startsWith('/') ? serverIdOrName : await defaultServerScope(serverIdOrName);
  const res = await armRequest<any>(
    `${base}/databases/${databaseSegment(dbName)}?api-version=${SQL_API_VERSION}`,
  );
  const earliest: string | undefined = res?.properties?.earliestRestoreDate;
  if (!earliest) return null;
  return { earliestRestoreDate: earliest, latestRestoreDate: new Date().toISOString() };
}

/** List dropped databases on a server that are still within their restorable
 *  retention window (ARM Microsoft.Sql/servers/restorableDroppedDatabases). */
export async function listRestorableDroppedDatabases(
  serverIdOrName: string,
): Promise<RestorableDroppedDatabase[]> {
  const base = serverIdOrName.startsWith('/') ? serverIdOrName : await defaultServerScope(serverIdOrName);
  const res = await armRequest<{ value: any[] }>(
    `${base}/restorableDroppedDatabases?api-version=${SQL_API_VERSION}`,
  );
  return (res.value || []).map((d) => ({
    id: d.id,
    // ARM names these `<db>,<deletionEpochMs>`; strip the suffix for display.
    databaseName: d.properties?.databaseName || String(d.name || '').split(',')[0],
    deletionDate: d.properties?.deletionDate,
    earliestRestoreDate: d.properties?.earliestRestoreDate,
    creationDate: d.properties?.creationDate,
  }));
}

export interface StartRestoreSpec {
  /** Server name or full ARM scope hosting BOTH the source and (new) target DB. */
  server: string;
  /** New database name to create from the backup. */
  targetDatabase: string;
  /** ISO8601 point in time to restore to. */
  restorePointInTime: string;
  /** Live source database name (createMode=PointInTimeRestore). */
  sourceDatabase?: string;
  /** For a DROPPED source: the restorableDroppedDatabase ARM id
   *  (createMode=Restore). Mutually exclusive with sourceDatabase. */
  restorableDroppedDatabaseId?: string;
  /** Deletion date of the dropped source (required with the original db's
   *  resource id; ignored when restorableDroppedDatabaseId is the dropped id). */
  sourceDatabaseDeletionDate?: string;
  /** Tags for the new database. */
  tags?: Record<string, string>;
}

export interface StartRestoreResult {
  ok: boolean;
  /** ARM id of the server, and whether ARM made a new database. */
  serverId?: string;
  created?: boolean;
  /** ARM id of the new (target) database being created. */
  targetDatabaseId?: string;
  /** Azure-AsyncOperation URL to poll for LRO completion (server re-fetches it). */
  asyncOperationUrl?: string;
  /** Normalized initial status. */
  status?: RestoreStatus;
  error?: string;
  errorStatus?: number;
}

/**
 * Kick off a point-in-time (or dropped-database) restore. This issues the ARM
 * PUT and returns IMMEDIATELY on the 202 with the async-operation URL — it does
 * NOT block on completion (a restore can run for many minutes; a synchronous
 * wait would exceed the Front Door / ACA request budget). Poll
 * getRestoreOperationStatus() for progress. The database list will show the
 * target database in a "Restoring/Creating" state until ARM settles.
 */
export async function startPointInTimeRestore(spec: StartRestoreSpec): Promise<StartRestoreResult> {
  if (!spec.server || !spec.targetDatabase || !spec.restorePointInTime) {
    return { ok: false, error: 'server, targetDatabase and restorePointInTime are required', errorStatus: 400 };
  }
  if (!spec.sourceDatabase && !spec.restorableDroppedDatabaseId) {
    return { ok: false, error: 'either sourceDatabase (live) or restorableDroppedDatabaseId (dropped) is required', errorStatus: 400 };
  }
  try {
    const scope = spec.server.startsWith('/') ? spec.server : await defaultServerScope(spec.server);
    const targetPath = `${scope}/databases/${databaseSegment(spec.targetDatabase)}?api-version=${SQL_API_VERSION}`;

    // Resolve region from the server (a restore target inherits the server region).
    let location: string | undefined;
    const servers = await listServers().catch(() => [] as AzureSqlServer[]);
    location = servers.find((sv) => sv.id === scope)?.location;

    const properties: any = { restorePointInTime: spec.restorePointInTime };
    if (spec.restorableDroppedDatabaseId) {
      properties.createMode = 'Restore';
      properties.sourceDatabaseId = spec.restorableDroppedDatabaseId;
      if (spec.sourceDatabaseDeletionDate) properties.sourceDatabaseDeletionDate = spec.sourceDatabaseDeletionDate;
    } else {
      properties.createMode = 'PointInTimeRestore';
      properties.sourceDatabaseId = `${scope}/databases/${databaseSegment(spec.sourceDatabase!)}`;
    }

    const token = await armToken();
    const res = await armCountedFetch(`${arm()}${targetPath}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ ...(location ? { location } : {}), ...(spec.tags ? { tags: spec.tags } : {}), properties }),
      cache: 'no-store',
    });
    if (!res.ok && res.status !== 202 && res.status !== 201 && res.status !== 200) {
      const errText = await res.text();
      let errJson: any = null;
      try { errJson = errText ? JSON.parse(errText) : null; } catch { /* text */ }
      const msg = (errJson?.error?.message || errText || `Restore PUT failed (HTTP ${res.status})`).toString();
      return { ok: false, error: msg, errorStatus: res.status };
    }
    const made = await res.json().catch(() => null);
    const asyncOperationUrl = res.headers.get('azure-asyncoperation') || res.headers.get('location') || undefined;
    return {
      ok: true,
      serverId: scope,
      created: madeNew(res.status, made),
      targetDatabaseId: `${scope}/databases/${spec.targetDatabase}`,
      asyncOperationUrl: asyncOperationUrl || undefined,
      status: 'InProgress',
    };
  } catch (e: any) {
    const status = e instanceof AzureSqlError ? e.status : 502;
    return { ok: false, error: e?.message || String(e), errorStatus: status };
  }
}

export interface RestoreOperationStatus {
  status: RestoreStatus;
  /** Raw ARM status string for display (Succeeded / InProgress / Failed / …). */
  raw?: string;
  /** Error message when the operation failed. */
  error?: string;
}

/**
 * Poll a restore's Long-Running-Operation. Prefers the Azure-AsyncOperation URL
 * (authoritative — reports Failed with an error), and falls back to reading the
 * target database's provisioning status when no async URL is available. The URL
 * is validated against the sovereign ARM host so a caller-supplied value can't
 * be used for SSRF. A single fast fetch — the client drives the polling cadence.
 */
export async function getRestoreOperationStatus(opts: {
  asyncOperationUrl?: string;
  server?: string;
  targetDatabase?: string;
}): Promise<RestoreOperationStatus> {
  const token = await armToken();
  if (opts.asyncOperationUrl) {
    // SSRF guard: only poll URLs on the configured sovereign ARM host.
    let host = '';
    try { host = new URL(opts.asyncOperationUrl).origin; } catch { /* invalid */ }
    if (!host || host !== new URL(arm()).origin) {
      throw new AzureSqlError('asyncOperationUrl is not on the ARM host', 400);
    }
    const res = await armCountedFetch(opts.asyncOperationUrl, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      cache: 'no-store',
    });
    const j: any = await res.json().catch(() => null);
    const raw: string | undefined = j?.status;
    const status = normalizeRestoreStatus(raw);
    return { status, raw, error: status === 'Failed' ? (j?.error?.message || 'Restore failed') : undefined };
  }
  // Fallback — read the target database's status.
  if (opts.server && opts.targetDatabase) {
    try {
      const db = await getDatabase(opts.server, opts.targetDatabase);
      const raw = db.status || 'Creating';
      return { status: normalizeRestoreStatus(raw), raw };
    } catch (e: any) {
      // 404 = not created yet → still in progress.
      if (e instanceof AzureSqlError && e.status === 404) return { status: 'InProgress', raw: 'Creating' };
      throw e;
    }
  }
  return { status: 'Unknown' };
}

// ============================================================
// Database-scope ARM role assignments (item-level Share dialog)
//
// Per .claude/rules/ui-parity.md this mirrors the Azure portal "Access control
// (IAM) → Add role assignment" blade scoped to a single Azure SQL database
// (Microsoft.Sql/servers/databases/{db} ARM scope). The Console UAMI must hold
// "Role Based Access Control Administrator" (constrained via ABAC to the three
// roles below) on the SQL server's resource group — granted by
// platform/fiab/bicep/modules/admin-plane/sql-database-share-rbac.bicep. If
// that grant is absent ARM returns 403 verbatim and the route surfaces it
// honestly (no fake success, per no-vaporware.md).
// ============================================================

/** Built-in role definition GUIDs (identical across every Azure cloud). */
export const SQL_DATABASE_ROLES: Record<string, string> = {
  'Reader':             'acdd72a7-3385-48ef-bd42-f606fba81ae7',
  'Contributor':        'b24988ac-6180-42a0-ab88-20f7382dd24c',
  'SQL DB Contributor': '9b7fa17d-e63e-47b0-bb0a-15c516ac86ec',
};

export interface DbRoleAssignment {
  /** Full ARM id of the role assignment (the receipt). */
  id: string;
  principalId: string;
  principalType?: string;
  roleDefinitionId: string;
  /** Friendly role name when the GUID is one of SQL_DATABASE_ROLES. */
  roleName?: string;
  createdOn?: string;
}

function dbScopeFrom(serverScope: string, databaseName: string): string {
  return `${serverScope}/databases/${databaseSegment(databaseName)}`;
}

/** List the role assignments declared AT the database scope (atScope filter). */
export async function listDatabaseRoleAssignments(
  serverName: string,
  databaseName: string,
): Promise<DbRoleAssignment[]> {
  const serverScope = serverName.startsWith('/') ? serverName : await defaultServerScope(serverName);
  const dbScope = dbScopeFrom(serverScope, databaseName);
  const res = await armRequest<{ value: any[] }>(
    `${dbScope}/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=atScope()`,
  );
  return (res.value || []).map((r) => {
    const roleDef = r.properties?.roleDefinitionId || '';
    const roleGuid = roleDef.split('/').pop() || '';
    const known = Object.entries(SQL_DATABASE_ROLES).find(([, gid]) => gid === roleGuid);
    return {
      id: r.id,
      principalId: r.properties?.principalId,
      principalType: r.properties?.principalType,
      roleDefinitionId: roleDef,
      roleName: known ? known[0] : undefined,
      createdOn: r.properties?.createdOn,
    } as DbRoleAssignment;
  });
}

/**
 * Grant a role at the database scope via ARM PUT. `roleNameOrGuid` accepts a
 * friendly name from SQL_DATABASE_ROLES or a raw role-definition GUID. Returns
 * the new assignment including its ARM id (the receipt the UI shows).
 */
export async function grantDatabaseRole(
  serverName: string,
  databaseName: string,
  principalId: string,
  roleNameOrGuid: string,
  principalType: 'User' | 'Group' | 'ServicePrincipal' = 'User',
): Promise<DbRoleAssignment> {
  if (!principalId || !roleNameOrGuid) {
    throw new AzureSqlError('principalId and roleNameOrGuid are required', 400);
  }
  const sub = process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) throw new AzureSqlError('LOOM_SUBSCRIPTION_ID not set', 400);
  const serverScope = serverName.startsWith('/') ? serverName : await defaultServerScope(serverName);
  const dbScope = dbScopeFrom(serverScope, databaseName);
  const roleGuid = SQL_DATABASE_ROLES[roleNameOrGuid] || roleNameOrGuid;
  const roleDefinitionId = `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${roleGuid}`;
  // ARM role-assignment names are random GUIDs; a duplicate principal+role pair
  // at the same scope 409s, which surfaces honestly to the caller.
  const assignmentGuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
  const res = await armRequest<any>(
    `${dbScope}/providers/Microsoft.Authorization/roleAssignments/${assignmentGuid}?api-version=2022-04-01`,
    {
      method: 'PUT',
      body: JSON.stringify({ properties: { roleDefinitionId, principalId, principalType } }),
    },
  );
  return {
    id: res.id,
    principalId,
    principalType,
    roleDefinitionId,
    roleName: Object.entries(SQL_DATABASE_ROLES).find(([, gid]) => gid === roleGuid)?.[0],
    createdOn: res.properties?.createdOn,
  };
}

/** Revoke one role assignment by its full ARM id (ARM DELETE). */
export async function revokeDatabaseRoleAssignment(roleAssignmentArmId: string): Promise<void> {
  if (!roleAssignmentArmId) throw new AzureSqlError('roleAssignmentArmId is required', 400);
  await armRequest<void>(`${roleAssignmentArmId}?api-version=2022-04-01`, { method: 'DELETE' });
}
