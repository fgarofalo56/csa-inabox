/**
 * Azure Database for PostgreSQL — Flexible Server client.
 *
 * Real REST only (per .claude/rules/no-vaporware.md):
 *   - listServers / listServersResult / getServer  — ARM REST (Microsoft.DBforPostgreSQL/flexibleServers),
 *                                                    `nextLink`-walked under the shared PagingBudget
 *   - listDatabases                                — ARM REST (.../databases)
 *   - createServer                                 — ARM PUT (LRO; returns the accept pointer)
 *   - listFirewallRules / upsertFirewallRule / deleteFirewallRule — ARM REST
 *
 * Auth: console UAMI via ChainedTokenCredential (same pattern as
 * azure-sql-client). The UAMI must hold Reader (list/get) + Contributor
 * (create) on the subscription / resource group.
 *
 * Query execution: PostgreSQL speaks the PG wire protocol, not TDS. The `pg`
 * npm driver IS a console dependency and `executePostgresQuery` runs real SQL
 * over it, authenticating with a Microsoft Entra token (no stored password).
 * The one HONEST infra-gate is identity registration — `postgresQueryGate()`
 * returns a structured 503 naming `LOOM_POSTGRES_AAD_USER` (the PG Entra
 * principal name the console UAMI was registered under via
 * `pgaadauth_create_principal`) until it is set. The full UI still renders;
 * ARM inventory, provisioning, databases, and firewall are all live.
 */

import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { ChainedTokenCredential, DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import { armBase, isGovCloud } from './cloud-endpoints';
import { isAbsoluteHttpUrl, resolveSameOriginUrl } from '@/lib/util/same-origin-url';
import { walkPagedListResult, type PagingTruncation } from './paging-budget';
import { refusePostgresHost } from './postgres-host-policy';

const PG_API_VERSION = '2024-08-01';

function arm(): string {
  return armBase();
}

/** Commercial: postgres.database.azure.com  Gov: postgres.database.usgovcloudapi.net */
export function pgHostSuffix(): string {
  return process.env.LOOM_POSTGRES_HOST_SUFFIX || (isGovCloud() ? 'postgres.database.usgovcloudapi.net' : 'postgres.database.azure.com');
}

const uamiClientId = process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID;
const credential = uamiClientId
  ? new ChainedTokenCredential(new AcaManagedIdentityCredential(), new ManagedIdentityCredential({ clientId: uamiClientId }), new DefaultAzureCredential())
  : new DefaultAzureCredential();

export class PostgresError extends Error {
  status: number;
  body?: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'PostgresError';
    this.status = status;
    this.body = body;
  }
}

async function armToken(): Promise<string> {
  const t = await credential.getToken(`${arm()}/.default`);
  if (!t?.token) throw new PostgresError('Failed to acquire AAD token for ARM', 401);
  return t.token;
}

/**
 * One ARM round-trip. `pathOrUrl` is either a path relative to the sovereign ARM
 * base OR an absolute URL — ARM hands `nextLink` back as an absolute URL and it
 * must be followed verbatim (it carries the opaque continuation token), so the
 * paging walkers pass it straight through. `timeoutMs` is the caller's remaining
 * budget when the call is made under a {@link PagingBudget}; omitted, the shared
 * per-request default applies.
 *
 * THE ABSOLUTE BRANCH IS REQUIRED AND IS THE HAZARD (advisory
 * GHSA-4gvx-9p49-p43g). `nextLink` is read out of a RESPONSE BODY, so whatever
 * can influence that body chooses the address this function attaches the ARM
 * management-plane token to. `resolveSameOriginUrl` keeps the absolute branch
 * and requires the ORIGIN to be `armBase()`'s — boundary-correct by
 * construction, because the base is read here rather than hardcoded, so
 * Commercial, GCC, GCC-High, IL5 and DoD each compare against their own ARM
 * endpoint (`.claude/rules/cloud-parity.md`).
 */
async function armRequest<T = any>(pathOrUrl: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
  const token = await armToken();
  const rel = isAbsoluteHttpUrl(pathOrUrl) || pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
  const url = resolveSameOriginUrl(rel, arm(), 'the ARM token');
  const res = await armCountedFetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    },
    cache: 'no-store',
  }, timeoutMs);
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* leave as text */ }
  if (!res.ok) {
    const msg = (json?.error?.message || text || 'ARM call failed').toString();
    throw new PostgresError(msg, res.status, json || text);
  }
  return json as T;
}

// ============================================================
// Listing / get
// ============================================================

export interface PostgresFlexServer {
  id: string;
  name: string;
  location: string;
  fqdn: string;
  state?: string;
  version?: string;
  administratorLogin?: string;
  storageGb?: number;
  sku?: { name?: string; tier?: string };
  resourceGroup?: string;
  /** HA mode: 'Disabled' | 'ZoneRedundant' | 'SameZone'. */
  highAvailability?: string;
  /** ISO timestamp — the earliest point a PITR branch can restore to. */
  earliestRestoreDate?: string;
  /** For a PITR-branch / replica: the source flexible-server resource id. */
  sourceServerResourceId?: string;
  /** The FQDN exactly as ARM returned it (never composed from the suffix). */
  armFqdn?: string;
  /** `systemData.createdAt`, when ARM returns it. */
  createdAt?: string;
  tags?: Record<string, string>;
  /** 'Primary' | 'AsyncReplica' | 'None' — read-replica role. */
  replicationRole?: string;
}

function rgOf(id: string): string | undefined {
  const m = /\/resourceGroups\/([^/]+)/i.exec(id || '');
  return m?.[1];
}

function mapServer(s: any): PostgresFlexServer {
  return {
    id: s.id,
    name: s.name,
    location: s.location,
    fqdn: s.properties?.fullyQualifiedDomainName || `${s.name}.${pgHostSuffix()}`,
    armFqdn: s.properties?.fullyQualifiedDomainName,
    createdAt: s.systemData?.createdAt,
    tags: s.tags,
    state: s.properties?.state,
    version: s.properties?.version,
    administratorLogin: s.properties?.administratorLogin,
    storageGb: s.properties?.storage?.storageSizeGB,
    sku: s.sku ? { name: s.sku.name, tier: s.sku.tier } : undefined,
    resourceGroup: rgOf(s.id),
    highAvailability: s.properties?.highAvailability?.mode,
    earliestRestoreDate: s.properties?.backup?.earliestRestoreDate,
    sourceServerResourceId: s.properties?.sourceServerResourceId,
    replicationRole: s.properties?.replicationRole,
  };
}

/**
 * What a subscription-wide server list collected, and whether it is the WHOLE
 * list. `truncatedBy` is non-null when the bounded walk stopped on its page cap
 * or wall clock instead of on an absent `nextLink` — i.e. there are pages ARM
 * would have returned that were never read.
 *
 * That third state exists because a caller deciding "this name is FREE" from an
 * incomplete list makes a false claim, and one caller
 * (`POST /api/items/postgres-flexible-server`) turns that claim into an
 * irreversible Key Vault write over a live server's admin password. TRUNCATED is
 * not ABSENT (`deploy-integrity.md` R7).
 */
export interface PostgresServerListResult {
  servers: PostgresFlexServer[];
  /** Non-null when the walk was cut short — the list is INCOMPLETE. */
  truncatedBy: PagingTruncation | null;
  pagesFetched: number;
}

/**
 * List every flexible server in the subscription, walking `nextLink` under the
 * shared {@link PagingBudget} (page cap + wall clock, #2557) — the same shape
 * `eventhubs-client.armList`, `eventgrid-topics-client` and `foundry-client`
 * already use. This client was the outlier: it read `res.value` from ONE page
 * and returned it as the subscription's inventory, so any server on page 2+ was
 * invisible to every caller, including the existence gate in front of the
 * credential mint.
 *
 * Prefer this over {@link listServers} whenever "not in this list" is about to
 * be treated as "does not exist".
 */
export async function listServersResult(subscriptionId?: string): Promise<PostgresServerListResult> {
  const sub = subscriptionId || process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) throw new PostgresError('LOOM_SUBSCRIPTION_ID not set', 400);
  const firstPage = `/subscriptions/${sub}/providers/Microsoft.DBforPostgreSQL/flexibleServers?api-version=${PG_API_VERSION}`;
  const walk = await walkPagedListResult<any>('postgres flexibleServers', (next, timeoutMs) =>
    armRequest<{ value?: any[]; nextLink?: string }>(next ?? firstPage, {}, timeoutMs),
    // Refuse an off-origin `nextLink` inside the walker too, not only at the
    // fetch — the walk then STOPS and keeps the rows it already has, which is
    // the fail-closed outcome for a paging loop (GHSA-4gvx-9p49-p43g).
    { sameOriginAs: armBase() });
  return {
    servers: walk.rows.map(mapServer),
    truncatedBy: walk.truncatedBy,
    pagesFetched: walk.pagesFetched,
  };
}

/**
 * Rows only — for pickers and inventory surfaces, where a page-capped list beats
 * a wedged request path. A caller that must distinguish COMPLETE from PARTIAL
 * (anything treating absence as a fact) uses {@link listServersResult}.
 */
export async function listServers(subscriptionId?: string): Promise<PostgresFlexServer[]> {
  return (await listServersResult(subscriptionId)).servers;
}

async function resolveScope(serverName: string): Promise<string> {
  if (serverName.startsWith('/')) return serverName;
  const cache = (resolveScope as any)._c as Map<string, string> | undefined;
  const c = cache || new Map<string, string>();
  if (!cache) (resolveScope as any)._c = c;
  if (c.has(serverName)) return c.get(serverName)!;
  const lookup = await listServersResult();
  const hit = lookup.servers.find((s) => s.name === serverName);
  if (!hit) {
    // Say which of the two happened. A truncated walk did not establish that the
    // server is absent, and a 404 here would send the caller (and the operator)
    // after a resource that may well exist on a page we never read.
    if (lookup.truncatedBy) {
      throw new PostgresError(
        `Could not resolve PostgreSQL flexible server '${serverName}': the subscription listing stopped on its ` +
          `${lookup.truncatedBy} budget after ${lookup.pagesFetched} page(s), so the server was not found but was ` +
          'also not shown to be absent. Raise LOOM_ARM_PAGING_MAX_PAGES / LOOM_ARM_PAGING_BUDGET_MS, or address ' +
          'the server by its full ARM resource id to skip the lookup.',
        503,
      );
    }
    throw new PostgresError(`PostgreSQL flexible server '${serverName}' not found in subscription`, 404);
  }
  c.set(serverName, hit.id);
  return hit.id;
}

export async function getServer(serverNameOrId: string): Promise<PostgresFlexServer> {
  const scope = await resolveScope(serverNameOrId);
  const res = await armRequest<any>(`${scope}?api-version=${PG_API_VERSION}`);
  return mapServer(res);
}

export interface PostgresDatabase {
  name: string;
  charset?: string;
  collation?: string;
}

export async function listDatabases(serverNameOrId: string): Promise<PostgresDatabase[]> {
  const scope = await resolveScope(serverNameOrId);
  const res = await armRequest<{ value: any[] }>(`${scope}/databases?api-version=${PG_API_VERSION}`);
  return (res.value || []).map((d) => ({
    name: d.name,
    charset: d.properties?.charset,
    collation: d.properties?.collation,
  }));
}

// ============================================================
// Provision (ARM PUT — long-running)
// ============================================================

export interface CreatePostgresSpec {
  tags?: Record<string, string>;
  name: string;
  resourceGroup: string;
  location: string;
  administratorLogin: string;
  administratorLoginPassword: string;
  /** e.g. Standard_B1ms / Standard_D2s_v3 */
  skuName: string;
  /** Burstable | GeneralPurpose | MemoryOptimized */
  tier: 'Burstable' | 'GeneralPurpose' | 'MemoryOptimized';
  /** PG major version, e.g. "16" */
  version?: string;
  storageGb?: number;
  subscriptionId?: string;
}

export async function createServer(
  spec: CreatePostgresSpec,
): Promise<{ ok: true; id: string; provisioningState?: string } | { ok: false; error: string; status: number }> {
  const sub = spec.subscriptionId || process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) return { ok: false, error: 'LOOM_SUBSCRIPTION_ID not set', status: 400 };
  if (!spec.name || !spec.resourceGroup || !spec.location || !spec.administratorLogin || !spec.administratorLoginPassword || !spec.skuName || !spec.tier) {
    return { ok: false, error: 'name, resourceGroup, location, administratorLogin, administratorLoginPassword, skuName, tier are required', status: 400 };
  }
  const path =
    `/subscriptions/${sub}/resourceGroups/${encodeURIComponent(spec.resourceGroup)}` +
    `/providers/Microsoft.DBforPostgreSQL/flexibleServers/${encodeURIComponent(spec.name)}?api-version=${PG_API_VERSION}`;
  const body = {
    location: spec.location,
    tags: spec.tags,
    sku: { name: spec.skuName, tier: spec.tier },
    properties: {
      administratorLogin: spec.administratorLogin,
      administratorLoginPassword: spec.administratorLoginPassword,
      version: spec.version || '16',
      storage: { storageSizeGB: spec.storageGb || 32 },
      createMode: 'Default',
    },
  };
  try {
    const res = await armRequest<any>(path, { method: 'PUT', body: JSON.stringify(body) });
    return { ok: true, id: res?.id || path.split('?')[0], provisioningState: res?.properties?.state };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e), status: e?.status || 502 };
  }
}

// ============================================================
// Firewall rules (ARM REST)
// ============================================================

export interface PgFirewallRule {
  name: string;
  startIpAddress: string;
  endIpAddress: string;
}

export async function listFirewallRules(serverNameOrId: string): Promise<PgFirewallRule[]> {
  const scope = await resolveScope(serverNameOrId);
  const res = await armRequest<{ value: any[] }>(`${scope}/firewallRules?api-version=${PG_API_VERSION}`);
  return (res.value || []).map((r) => ({
    name: r.name,
    startIpAddress: r.properties?.startIpAddress,
    endIpAddress: r.properties?.endIpAddress,
  }));
}

export async function upsertFirewallRule(serverNameOrId: string, rule: PgFirewallRule): Promise<PgFirewallRule> {
  if (!rule.name || !rule.startIpAddress || !rule.endIpAddress) {
    throw new PostgresError('name, startIpAddress, endIpAddress are required', 400);
  }
  const scope = await resolveScope(serverNameOrId);
  const res = await armRequest<any>(
    `${scope}/firewallRules/${encodeURIComponent(rule.name)}?api-version=${PG_API_VERSION}`,
    { method: 'PUT', body: JSON.stringify({ properties: { startIpAddress: rule.startIpAddress, endIpAddress: rule.endIpAddress } }) },
  );
  return { name: res.name, startIpAddress: res.properties?.startIpAddress, endIpAddress: res.properties?.endIpAddress };
}

export async function deleteFirewallRule(serverNameOrId: string, ruleName: string): Promise<void> {
  const scope = await resolveScope(serverNameOrId);
  await armRequest<void>(`${scope}/firewallRules/${encodeURIComponent(ruleName)}?api-version=${PG_API_VERSION}`, { method: 'DELETE' });
}

// ============================================================
// In-database query execution (real `pg` wire-protocol + Entra token)
//
// PostgreSQL flexible server supports Microsoft Entra auth: connect with the
// AAD principal *name* as the user and an access token (scope
// https://ossrdbms-aad.database.azure.com/.default) as the password. The
// console UAMI must first be created as a PG principal:
//   SELECT * FROM pgaadauth_create_principal('<uami-name>', false, false);
// and granted the needed table privileges. We name that one-time setup in the
// honest gate when LOOM_POSTGRES_AAD_USER is unset (per no-vaporware.md).
// ============================================================

/** Entra token scope for Azure DB for PostgreSQL (Commercial default; Gov override via env).
 *  Resource = the Microsoft-documented OSS-RDBMS app `ossrdbms-aad.database.windows.net`.
 *  (The `.azure.com` variant is NOT registered as a first-party app in some tenants →
 *  AADSTS500011 "resource principal not found" at token time, breaking every Postgres
 *  AAD connection incl. mirroring + Weave. Verified live: switching to .windows.net let
 *  the Console UAMI connect to the source. Gov override stays via LOOM_POSTGRES_AAD_SCOPE.) */
function pgAadScope(): string {
  return process.env.LOOM_POSTGRES_AAD_SCOPE
    || `https://ossrdbms-aad.database.${isGovCloud() ? 'usgovcloudapi.net' : 'windows.net'}/.default`;
}

export interface PgQueryResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  command?: string;
  executionMs: number;
}

/**
 * Honest config gate: PG Entra query needs the AAD principal NAME the UAMI was
 * registered under in PostgreSQL (its display name, not the client id). Returns
 * `{ missing, detail }` when unset, else `null`.
 */
export function postgresQueryGate(): { missing: string; detail: string } | null {
  if (!process.env.LOOM_POSTGRES_AAD_USER) {
    // Pre-fill the Console UAMI's real name so the pgaadauth_create_principal
    // setup runs verbatim (no <console-uami-name> placeholder — rule #70). The
    // UAMI resource name IS its Entra principal name.
    const uami = (process.env.LOOM_UAMI_RESOURCE_ID || '').trim().split('/').pop()
      || (process.env.LOOM_UAMI_NAME || '').trim() || '<console-uami-name>';
    return {
      missing: 'LOOM_POSTGRES_AAD_USER',
      detail:
        'Set LOOM_POSTGRES_AAD_USER to the Entra principal name the console identity is registered ' +
        'under in PostgreSQL. One-time setup: connect as the PG Entra admin and run ' +
        `SELECT * FROM pgaadauth_create_principal('${uami}', false, false); then grant it ` +
        'the needed privileges. ARM inventory, provisioning, databases, and firewall are already live.',
    };
  }
  return null;
}

/**
 * List user tables in a PostgreSQL database (schema.table), excluding the
 * system schemas — used by the mirror engine to enumerate what to snapshot.
 * `auth` carries an explicit stored-connection login when the mirror is bound
 * to one; omitted, the Console UAMI's Entra token is used (unchanged default).
 */
export async function listPostgresTables(
  fqdn: string, database: string, auth?: PgExplicitAuth,
): Promise<Array<{ schema: string; table: string }>> {
  const res = await executePostgresQuery(
    fqdn, database,
    "SELECT table_schema, table_name FROM information_schema.tables " +
    "WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') " +
    'ORDER BY table_schema, table_name',
    auth,
  );
  const iS = res.columns.indexOf('table_schema');
  const iT = res.columns.indexOf('table_name');
  return res.rows.map((r) => ({ schema: String(r[iS]), table: String(r[iT]) })).filter((t) => t.schema && t.table);
}

/**
 * An explicit PostgreSQL login resolved from a stored Loom Connection's Key
 * Vault secret. Held only for the duration of a single call — never persisted,
 * never logged.
 */
export interface PgExplicitAuth { user: string; password: string }

/** Which path is connecting; see postgres-host-policy.ts. */
export interface PgConnectOpts {
  /** A platform path whose host comes from the deployment environment. */
  platform?: boolean;
  /** A lakebase-postgres item a tenant admin bound to the deployment's Lakebase server. */
  lakebaseBinding?: boolean;
}

/** Throw unless this host may be connected to. Precedes every token request. */
async function admitHost(fqdn: string, opts: PgConnectOpts, explicitAuth: boolean): Promise<void> {
  const refusal = await refusePostgresHost(fqdn, { platform: opts.platform, lakebaseBinding: opts.lakebaseBinding, explicitAuth }, listServersResult);
  if (refusal) throw new PostgresError(refusal.error, refusal.status);
}

/**
 * Execute a SQL statement against a PostgreSQL flexible server over the real
 * `pg` wire protocol. Authenticates with an explicit stored-connection login
 * when `auth` is supplied, otherwise with a Microsoft Entra access token for
 * the Console identity (no stored password). Returns columns + rows. Throws
 * PostgresError on failure (surfaced verbatim by the route). Caller-authorized
 * — the editor's Query tab runs arbitrary SQL the same way the T-SQL editor does.
 */
export async function executePostgresQuery(
  fqdn: string, database: string, sql: string, auth?: PgExplicitAuth, opts: PgConnectOpts = {},
): Promise<PgQueryResult> {
  let user: string;
  let password: string;
  if (auth) {
    await admitHost(fqdn, opts, true);
    user = auth.user;
    password = auth.password;
  } else {
    const aadUser = process.env.LOOM_POSTGRES_AAD_USER;
    if (!aadUser) throw new PostgresError('LOOM_POSTGRES_AAD_USER is not set; cannot authenticate to PostgreSQL.', 503);
    await admitHost(fqdn, opts, false);
    const tok = await credential.getToken(pgAadScope());
    if (!tok?.token) throw new PostgresError('Failed to acquire an Entra token for PostgreSQL.', 401);
    user = aadUser;
    password = tok.token;
  }

  // Lazy import so the driver only loads on this path (Node runtime only).
  const { Client } = await import('pg');
  const client = new Client({
    host: fqdn,
    port: 5432,
    database: database || 'postgres',
    user,
    password,
    ssl: { rejectUnauthorized: true },
    statement_timeout: 30_000,
    connectionTimeoutMillis: 20_000,
    application_name: 'csa-loom-console',
  });
  const started = Date.now();
  try {
    await client.connect();
    const raw: any = await client.query(sql);
    // node-postgres returns a Result ARRAY for multi-statement text (simple
    // query protocol). Mapping fields/rows off the array yielded columns:[] /
    // rows:[] — which silently EMPTIED every multi-statement caller, most
    // critically runCypher's `SET search_path; SELECT cypher(...)` (the whole
    // Weave AGE store read as empty and writes reported "no vertex" — live
    // receipt 2026-07-19). Use the last row-bearing result (the data-returning
    // statement), falling back to the final one.
    const res: any = Array.isArray(raw)
      ? (raw.filter((r: any) => (r?.fields?.length || 0) > 0).pop() ?? raw[raw.length - 1] ?? {})
      : raw;
    const fields = (res as any).fields || [];
    const columns: string[] = fields.map((f: any) => f.name);
    const rows: unknown[][] = (res.rows || []).map((r: any) => columns.map((c) => r[c]));
    return {
      columns,
      rows,
      rowCount: typeof res.rowCount === 'number' ? res.rowCount : rows.length,
      command: (res as any).command,
      executionMs: Date.now() - started,
    };
  } catch (e: any) {
    throw new PostgresError(e?.message || String(e), e?.code === '28000' || e?.code === '28P01' ? 401 : 502, e?.code);
  } finally {
    await client.end().catch(() => { /* already closed */ });
  }
}

// ============================================================
// Provision wizard catalogs (dropdown sources — no-freeform-config)
// ============================================================

export interface PgSkuOption {
  /** ARM sku name, e.g. Standard_B1ms. */
  name: string;
  /** Compute tier the sku belongs to. */
  tier: 'Burstable' | 'GeneralPurpose' | 'MemoryOptimized';
  label: string;
  vCores: number;
  memoryGb: number;
}

/** A curated, real subset of Flexible Server SKUs for the provision wizard.
 *  Names are the exact ARM `sku.name` values (Microsoft.DBforPostgreSQL). */
export const PG_SKU_CATALOG: readonly PgSkuOption[] = [
  { name: 'Standard_B1ms', tier: 'Burstable', label: 'Burstable B1ms — 1 vCore / 2 GiB', vCores: 1, memoryGb: 2 },
  { name: 'Standard_B2s', tier: 'Burstable', label: 'Burstable B2s — 2 vCores / 4 GiB', vCores: 2, memoryGb: 4 },
  { name: 'Standard_D2ds_v5', tier: 'GeneralPurpose', label: 'General Purpose D2ds_v5 — 2 vCores / 8 GiB', vCores: 2, memoryGb: 8 },
  { name: 'Standard_D4ds_v5', tier: 'GeneralPurpose', label: 'General Purpose D4ds_v5 — 4 vCores / 16 GiB', vCores: 4, memoryGb: 16 },
  { name: 'Standard_E2ds_v5', tier: 'MemoryOptimized', label: 'Memory Optimized E2ds_v5 — 2 vCores / 16 GiB', vCores: 2, memoryGb: 16 },
  { name: 'Standard_E4ds_v5', tier: 'MemoryOptimized', label: 'Memory Optimized E4ds_v5 — 4 vCores / 32 GiB', vCores: 4, memoryGb: 32 },
] as const;

/** Storage sizes (GiB) offered in the wizard — real Flexible Server increments. */
export const PG_STORAGE_OPTIONS: readonly number[] = [32, 64, 128, 256, 512, 1024];

/** Supported PostgreSQL major versions (Flexible Server GA versions). */
export const PG_VERSION_OPTIONS: readonly string[] = ['16', '15', '14', '13'];

export type PgHaMode = 'Disabled' | 'SameZone' | 'ZoneRedundant';

export const PG_HA_OPTIONS: readonly { value: PgHaMode; label: string }[] = [
  { value: 'Disabled', label: 'No high availability (single zone)' },
  { value: 'SameZone', label: 'Same-zone HA (standby in the same zone)' },
  { value: 'ZoneRedundant', label: 'Zone-redundant HA (standby in a different zone)' },
];

/** Look up a curated SKU by ARM name (used to validate the wizard selection). */
export function findSku(name: string): PgSkuOption | undefined {
  return PG_SKU_CATALOG.find((s) => s.name === name);
}

// ============================================================
// Branch (git-style) = point-in-time-restore as a NEW flexible server
// ============================================================

export interface CreateBranchSpec {
  tags?: Record<string, string>;
  /** Source server (name or full resource id). */
  sourceServerNameOrId: string;
  /** New (branch) server name. */
  newServerName: string;
  /** ISO-8601 UTC point-in-time to restore to. Must be >= earliestRestoreDate. */
  pointInTimeUTC: string;
  /** Resource group for the branch (defaults to the source's rg). */
  resourceGroup?: string;
  /** Location for the branch (defaults to the source's location). */
  location?: string;
  subscriptionId?: string;
}

/**
 * Create a "branch" of a Lakebase Postgres server — a real Flexible Server PITR
 * restore (createMode: PointInTimeRestore) into a NEW server, which is the
 * Azure-native approximation of Lakebase's git-style branching. Long-running
 * ARM PUT; returns the accept pointer / new server id.
 */
export async function createBranch(
  spec: CreateBranchSpec,
): Promise<{ ok: true; id: string; provisioningState?: string } | { ok: false; error: string; status: number }> {
  const sub = spec.subscriptionId || process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) return { ok: false, error: 'LOOM_SUBSCRIPTION_ID not set', status: 400 };
  if (!spec.newServerName || !spec.pointInTimeUTC) {
    return { ok: false, error: 'newServerName and pointInTimeUTC are required', status: 400 };
  }
  let source: PostgresFlexServer;
  try {
    source = await getServer(spec.sourceServerNameOrId);
  } catch (e: any) {
    return { ok: false, error: e?.message || 'source server not found', status: e?.status || 404 };
  }
  const rg = spec.resourceGroup || source.resourceGroup;
  const location = spec.location || source.location;
  if (!rg) return { ok: false, error: 'resourceGroup could not be resolved for the branch', status: 400 };
  const path =
    `/subscriptions/${sub}/resourceGroups/${encodeURIComponent(rg)}` +
    `/providers/Microsoft.DBforPostgreSQL/flexibleServers/${encodeURIComponent(spec.newServerName)}?api-version=${PG_API_VERSION}`;
  const body = {
    location,
    tags: spec.tags,
    properties: {
      createMode: 'PointInTimeRestore',
      sourceServerResourceId: source.id,
      pointInTimeUTC: spec.pointInTimeUTC,
    },
  };
  try {
    const res = await armRequest<any>(path, { method: 'PUT', body: JSON.stringify(body) });
    return { ok: true, id: res?.id || path, provisioningState: res?.properties?.state };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e), status: e?.status || 502 };
  }
}

// ============================================================
// Read replicas (DR) — ARM list + create (createMode: Replica)
// ============================================================

export async function listReplicas(serverNameOrId: string): Promise<PostgresFlexServer[]> {
  const scope = await resolveScope(serverNameOrId);
  const res = await armRequest<{ value: any[] }>(`${scope}/replicas?api-version=${PG_API_VERSION}`);
  return (res.value || []).map(mapServer);
}

export interface CreateReplicaSpec {
  tags?: Record<string, string>;
  sourceServerNameOrId: string;
  newServerName: string;
  resourceGroup?: string;
  location?: string;
  subscriptionId?: string;
}

/**
 * Create a read replica of a Lakebase Postgres server (createMode: Replica) —
 * the DR / read-scale path. Long-running ARM PUT.
 */
export async function createReplica(
  spec: CreateReplicaSpec,
): Promise<{ ok: true; id: string; provisioningState?: string } | { ok: false; error: string; status: number }> {
  const sub = spec.subscriptionId || process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) return { ok: false, error: 'LOOM_SUBSCRIPTION_ID not set', status: 400 };
  if (!spec.newServerName) return { ok: false, error: 'newServerName is required', status: 400 };
  let source: PostgresFlexServer;
  try {
    source = await getServer(spec.sourceServerNameOrId);
  } catch (e: any) {
    return { ok: false, error: e?.message || 'source server not found', status: e?.status || 404 };
  }
  const rg = spec.resourceGroup || source.resourceGroup;
  const location = spec.location || source.location;
  if (!rg) return { ok: false, error: 'resourceGroup could not be resolved for the replica', status: 400 };
  const path =
    `/subscriptions/${sub}/resourceGroups/${encodeURIComponent(rg)}` +
    `/providers/Microsoft.DBforPostgreSQL/flexibleServers/${encodeURIComponent(spec.newServerName)}?api-version=${PG_API_VERSION}`;
  const body = {
    location,
    tags: spec.tags,
    properties: { createMode: 'Replica', sourceServerResourceId: source.id },
  };
  try {
    const res = await armRequest<any>(path, { method: 'PUT', body: JSON.stringify(body) });
    return { ok: true, id: res?.id || path, provisioningState: res?.properties?.state };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e), status: e?.status || 502 };
  }
}

// ============================================================
// pgvector — server-parameter allowlist (azure.extensions) via ARM
// ============================================================

/** Read the `azure.extensions` server configuration value (comma list, or ''). */
export async function getExtensionsAllowlist(serverNameOrId: string): Promise<{ value: string; extensions: string[] }> {
  const scope = await resolveScope(serverNameOrId);
  const res = await armRequest<any>(`${scope}/configurations/azure.extensions?api-version=${PG_API_VERSION}`);
  const value: string = res?.properties?.value || '';
  const extensions = value.split(',').map((x) => x.trim()).filter(Boolean);
  return { value, extensions };
}

/**
 * Add an extension to the `azure.extensions` server-parameter allowlist via ARM
 * (real PUT on .../configurations/azure.extensions). This is the control-plane
 * half of enabling pgvector — the CREATE EXTENSION statement (data-plane) is run
 * separately over the pg wire protocol. Idempotent: no-ops when already present.
 */
export async function allowlistExtension(serverNameOrId: string, extensionToken: string): Promise<{ value: string; extensions: string[] }> {
  const scope = await resolveScope(serverNameOrId);
  const current = await getExtensionsAllowlist(serverNameOrId);
  const token = extensionToken.trim().toUpperCase();
  const set = new Set(current.extensions.map((x) => x.toUpperCase()));
  if (set.has(token)) return current;
  set.add(token);
  const nextValue = Array.from(set).join(',');
  const res = await armRequest<any>(
    `${scope}/configurations/azure.extensions?api-version=${PG_API_VERSION}`,
    { method: 'PUT', body: JSON.stringify({ properties: { value: nextValue, source: 'user-override' } }) },
  );
  const value: string = res?.properties?.value || nextValue;
  return { value, extensions: value.split(',').map((x) => x.trim()).filter(Boolean) };
}

export interface PgBatchStatement {
  sql: string;
  /** Extended (parameterized) protocol when present; simple protocol otherwise. */
  params?: unknown[];
}

/**
 * Execute an ordered list of statements over a SINGLE PostgreSQL connection
 * (real `pg` wire protocol + Entra token — identical auth to
 * executePostgresQuery). Statements carrying `params` use the extended
 * (parameterized) protocol; statements without run via the simple protocol, so
 * multi-statement DDL strings (e.g. "CREATE EXTENSION …; CREATE TABLE …") are
 * allowed. Returns one PgQueryResult per statement, in order.
 *
 * Used by the pgvector vector-store backend (pgvector-client.ts): create
 * extension/table/index, run kNN search, and upsert documents — all real,
 * no mock. Throws PostgresError on failure (surfaced verbatim by the route).
 */
export async function executePostgresBatch(
  fqdn: string,
  database: string,
  statements: PgBatchStatement[],
  opts: PgConnectOpts = {},
): Promise<PgQueryResult[]> {
  const user = process.env.LOOM_POSTGRES_AAD_USER;
  if (!user) throw new PostgresError('LOOM_POSTGRES_AAD_USER is not set; cannot authenticate to PostgreSQL.', 503);
  await admitHost(fqdn, opts, false);
  const tok = await credential.getToken(pgAadScope());
  if (!tok?.token) throw new PostgresError('Failed to acquire an Entra token for PostgreSQL.', 401);

  const { Client } = await import('pg');
  const client = new Client({
    host: fqdn,
    port: 5432,
    database: database || 'postgres',
    user,
    password: tok.token,
    ssl: { rejectUnauthorized: true },
    statement_timeout: 60_000,
    connectionTimeoutMillis: 20_000,
    application_name: 'csa-loom-console',
  });
  const out: PgQueryResult[] = [];
  try {
    await client.connect();
    for (const st of statements) {
      const started = Date.now();
      const res = st.params && st.params.length
        ? await client.query(st.sql, st.params as any[])
        : await client.query(st.sql);
      const fields = (res as any).fields || [];
      const columns: string[] = fields.map((f: any) => f.name);
      const rows: unknown[][] = (res.rows || []).map((r: any) => columns.map((c) => r[c]));
      out.push({
        columns,
        rows,
        rowCount: typeof res.rowCount === 'number' ? res.rowCount : rows.length,
        command: (res as any).command,
        executionMs: Date.now() - started,
      });
    }
    return out;
  } catch (e: any) {
    throw new PostgresError(e?.message || String(e), e?.code === '28000' || e?.code === '28P01' ? 401 : 502, e?.code);
  } finally {
    await client.end().catch(() => { /* already closed */ });
  }
}
