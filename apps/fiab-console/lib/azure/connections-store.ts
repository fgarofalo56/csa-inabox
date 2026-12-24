/**
 * Loom Connections — reusable, Key Vault-backed data-source connections.
 *
 * A Connection is a named way to reach a data source (Azure SQL, Synapse,
 * Databricks SQL, PostgreSQL, ADLS, Cosmos, generic SQL) with a chosen AUTH
 * method. Any secret (password / connection string / account key / SPN secret)
 * is written to **Key Vault**; the Cosmos record keeps only the non-secret
 * metadata + the KV `secretRef`. Connections are reused across mirroring, ADF /
 * Synapse linked services, datasets — so a user supplies creds ONCE and never
 * pastes them into item config (no plaintext secrets in Cosmos / UI state).
 *
 * Per .claude/rules/no-vaporware.md the secret really lands in Key Vault (real
 * KV REST) or the create fails with the exact gate (missing vault / role).
 */
import crypto from 'node:crypto';
import { connectionsContainer, itemsContainer } from './cosmos-client';
import { putKeyVaultSecret, deleteKeyVaultSecret, kvSecretsConfigGate } from './kv-secrets-client';
import type { ConnectedServer } from './postgres-connection-record';
import type { SessionPayload } from '@/lib/auth/session';
import { adxTargetRecord, type AdxTargetRecord } from './adx-target-record';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { SqlHostRefusedError } from './sql-host-policy';
import {
  SQL_CONNECTION_ADMIN_ONLY,
  connectionNeedsAdmin,
  sqlTargetRecord,
  usesConsoleIdentityForSql,
  type RecordedSqlTarget,
} from './sql-connection-record';
import { trimEdges } from '@/lib/util/trim';

export type ConnectionType =
  | 'azure-sql' | 'synapse-dedicated' | 'synapse-serverless' | 'databricks-sql'
  | 'postgres' | 'storage-adls' | 'cosmos' | 'generic-sql'
  | 'adx'
  | 'event-hub' | 'service-bus' | 'key-vault'
  // ── Non-Azure mirrorable sources ────────────────────────────────────────
  // Every source the mirrored-database wizard offers must have a creatable
  // connection of its OWN shape. Before these existed the Snowflake / BigQuery
  // / Oracle cards routed you to "New connection" and the source-type dropdown
  // held Azure services only — a dead-end bind (auto-bind-by-default.md).
  // Snowflake carries account/warehouse/role rather than a SQL server FQDN, so
  // it cannot be faked with 'generic-sql'.
  | 'snowflake' | 'bigquery' | 'oracle' | 'mysql';


export type AuthMethod =
  | 'entra-mi'          // the Console managed identity (no secret)
  | 'sql-password'      // SQL/PG username + password (password → KV)
  | 'connection-string' // full connection string → KV
  | 'account-key'       // storage account key → KV
  | 'service-principal' // Entra SPN: tenantId + clientId + clientSecret (secret → KV)
  | 'key-pair';         // Snowflake KeyPair: user + PEM private key (key → KV)


export interface LoomConnection {
  id: string;
  tenantId: string;
  name: string;
  type: ConnectionType;
  authMethod: AuthMethod;
  /** Non-secret connection coordinates. */
  host?: string;
  database?: string;
  username?: string;
  spnTenantId?: string;
  spnClientId?: string;
  /**
   * Snowflake: the default virtual warehouse for the session, the role to
   * assume, and the default schema. All three are NON-SECRET and map 1:1 onto
   * the ADF `SnowflakeV2` linked service typeProperties of the same name
   * (https://learn.microsoft.com/azure/data-factory/connector-snowflake).
   * `host` carries the Snowflake **accountIdentifier** (e.g. `myorg-account123`),
   * which is the coordinate that reaches the source for that connector.
   */
  warehouse?: string;
  role?: string;
  schema?: string;
  /** Google BigQuery: the GCP project that owns the dataset (`database` = dataset). */
  projectId?: string;
  /** Oracle: TNS service name / SID — the connectable "database" surrogate. */
  serviceName?: string;
  /**
   * Oracle / on-prem sources: the self-hosted integration runtime (on-prem data
   * gateway) that can reach the source. Bound as the linked service `connectVia`.
   */
  gateway?: string;

  /** KV secret name holding the password / connection string / key / SPN secret. */
  secretRef?: string;
  /**
   * Non-secret provenance for connections imported via "Add existing" (Azure
   * Resource Graph cross-subscription discovery with the caller's RBAC/ABAC).
   * These pin the connection to the exact Azure resource the user already had
   * access to — never a secret, so they live on the Cosmos doc and the view.
   */
  armResourceId?: string;
  subscriptionId?: string;
  resourceGroup?: string;
  location?: string;
  /** 'existing' = imported from an Azure resource the user can reach; 'manual' = hand-entered. */
  origin?: 'manual' | 'existing';
  description?: string;
  /** The cluster and database a tenant admin saved this connection for. Written by the server only. */
  adxTarget?: AdxTargetRecord;
  createdBy?: string;
  /** The SQL target a tenant admin allowed this connection to reach as the Console identity. */
  consoleIdentityTarget?: RecordedSqlTarget;
  /** The same for PostgreSQL: the server a tenant admin saved. */
  postgresTarget?: ConnectedServer;
  createdAt: string;
  updatedAt: string;
}

/** Public (no-secret) shape returned to the UI. */
export type LoomConnectionView = Omit<LoomConnection, 'secretRef'> & { hasSecret: boolean };

function toView(c: LoomConnection): LoomConnectionView {
  const { secretRef, ...rest } = c;
  return { ...rest, hasSecret: !!secretRef };
}

export interface CreateConnectionInput {
  name: string;
  type: ConnectionType;
  authMethod: AuthMethod;
  host?: string;
  database?: string;
  username?: string;
  spnTenantId?: string;
  spnClientId?: string;
  /** Snowflake non-secret coordinates (see LoomConnection). */
  warehouse?: string;
  role?: string;
  schema?: string;
  /** BigQuery project / Oracle service name + gateway (see LoomConnection). */
  projectId?: string;
  serviceName?: string;
  gateway?: string;
  description?: string;

  /** Non-secret Azure provenance for "Add existing" imports (ARG-discovered). */
  armResourceId?: string;
  subscriptionId?: string;
  resourceGroup?: string;
  location?: string;
  origin?: 'manual' | 'existing';
  /** The secret value (password / connection string / key / SPN secret) — written to KV, never stored. */
  secret?: string;
}

/** Does this auth method require a secret in Key Vault? */
export function authNeedsSecret(m: AuthMethod): boolean {
  return m === 'sql-password' || m === 'connection-string' || m === 'account-key'
    || m === 'service-principal' || m === 'key-pair';
}


export async function listConnections(session: SessionPayload): Promise<LoomConnectionView[]> {
  const c = await connectionsContainer();
  const { resources } = await c.items
    .query<LoomConnection>({
      query: 'SELECT * FROM c WHERE c.tenantId = @t ORDER BY c.name',
      parameters: [{ name: '@t', value: session.claims.oid }],
    })
    .fetchAll();
  return (resources || []).map(toView);
}

/**
 * The record a connection carries after a save. A SQL connection that signs in
 * as the Console identity gets one when a tenant admin saves it, keeps one that
 * still matches, and is refused otherwise. A save that changes neither the
 * target nor the sign-in (`before` has the same ones) is not refused.
 */
export function consoleIdentityTargetFor(
  session: SessionPayload,
  conn: Pick<LoomConnection, 'type' | 'authMethod' | 'host' | 'database' | 'consoleIdentityTarget'>,
  before?: Pick<LoomConnection, 'type' | 'authMethod' | 'host' | 'database'>,
): RecordedSqlTarget | undefined {
  if (!usesConsoleIdentityForSql(conn)) return undefined;
  if (!connectionNeedsAdmin(conn)) return conn.consoleIdentityTarget;
  if (isTenantAdmin(session)) return sqlTargetRecord(conn.host || '', conn.database, session.claims);
  const unchanged = !!before && before.type === conn.type && before.authMethod === conn.authMethod
    && before.host === conn.host && before.database === conn.database;
  if (unchanged) return undefined;
  throw new SqlHostRefusedError(SQL_CONNECTION_ADMIN_ONLY.reason, 403, 'admin_only');
}

export async function createConnection(session: SessionPayload, input: CreateConnectionInput): Promise<LoomConnectionView> {
  const tenantId = session.claims.oid;
  const id = crypto.randomUUID();
  let secretRef: string | undefined;
  const consoleIdentityTarget = consoleIdentityTargetFor(session, {
    type: input.type,
    authMethod: input.authMethod,
    host: input.host?.trim() || undefined,
    database: input.database?.trim() || undefined,
  });
  const { postgresTargetFor } = await import('./postgres-sign-in');
  const postgresTarget = await postgresTargetFor(session, {
    type: input.type, authMethod: input.authMethod, host: input.host?.trim() || undefined,
  });

  if (authNeedsSecret(input.authMethod)) {
    if (!input.secret) throw new Error(`The "${input.authMethod}" auth method requires a secret value.`);
    const gate = kvSecretsConfigGate();
    if (gate) { const e: any = new Error(gate.detail); e.status = 503; e.missing = gate.missing; throw e; }
    const { name } = await putKeyVaultSecret(`loom-conn-${id}`, input.secret);
    secretRef = name;
  }

  const now = new Date().toISOString();
  const doc: LoomConnection = {
    id, tenantId,
    name: input.name.trim(),
    type: input.type,
    authMethod: input.authMethod,
    host: input.host?.trim() || undefined,
    database: input.database?.trim() || undefined,
    username: input.username?.trim() || undefined,
    spnTenantId: input.spnTenantId?.trim() || undefined,
    spnClientId: input.spnClientId?.trim() || undefined,
    warehouse: input.warehouse?.trim() || undefined,
    role: input.role?.trim() || undefined,
    schema: input.schema?.trim() || undefined,
    projectId: input.projectId?.trim() || undefined,
    serviceName: input.serviceName?.trim() || undefined,
    gateway: input.gateway?.trim() || undefined,
    description: input.description?.trim() || undefined,

    armResourceId: input.armResourceId?.trim() || undefined,
    subscriptionId: input.subscriptionId?.trim() || undefined,
    resourceGroup: input.resourceGroup?.trim() || undefined,
    location: input.location?.trim() || undefined,
    origin: input.origin || (input.armResourceId ? 'existing' : 'manual'),
    secretRef,
    ...(input.type === 'adx' ? { adxTarget: adxTargetRecord(session, input.host, input.database) } : {}),
    ...(consoleIdentityTarget ? { consoleIdentityTarget } : {}),
    ...(postgresTarget ? { postgresTarget } : {}),
    createdBy: session.claims.upn || session.claims.email || tenantId,
    createdAt: now,
    updatedAt: now,
  };
  const c = await connectionsContainer();
  const { resource } = await c.items.create(doc);

  // Best-effort: surface the new connection in Microsoft Purview (Data Map scan
  // source + a lightweight Atlas catalog entity). NON-BLOCKING — it never throws
  // and is a silent no-op when LOOM_PURVIEW_ACCOUNT is unset, so it can never
  // break connection create (no-vaporware.md: real registration or honest skip).
  try { await registerConnectionInPurview((resource as LoomConnection) ?? doc); } catch { /* never break create */ }

  return toView((resource as LoomConnection) ?? doc);
}

/** Outcome of a best-effort Connection → Purview registration. */
export interface ConnectionPurviewResult {
  ok: boolean;
  registered?: boolean;
  scanned?: boolean;
  sourceName?: string;
  kind?: string;
  /** Why nothing was registered (when registered === false). */
  skipped?: 'not_configured' | 'unsupported';
  reason?: string;
  error?: string;
  scanError?: string;
}

/** Purview source name for a connection (letters/digits/-/_; ≤ 63 chars). */
function connectionSourceName(conn: { name: string; id: string }): string {
  const slug = trimEdges((conn.name || conn.id || 'connection').trim().replace(/[^A-Za-z0-9_-]+/g, '-'), '-')
    .slice(0, 52) || 'connection';
  return `loom-conn-${slug}`;
}

/**
 * Best-effort: register a Loom Connection as a Microsoft Purview CLASSIC Data
 * Map scan source (real PUT /scan/datasources) and a lightweight Atlas catalog
 * entity, so connections discovered/imported in Loom also show up in Purview.
 *
 * NEVER throws — every failure is folded into the returned result so callers
 * (createConnection's hook AND the per-connection "Register in Purview / Scan
 * now" action) can use it without try/catch. Silent no-op when
 * LOOM_PURVIEW_ACCOUNT is unset; honest skip for connection types Purview's Data
 * Map can't scan (Event Hubs / Service Bus / Key Vault). Purview-client and the
 * source mapper are imported lazily so the Connections create path carries no
 * static dependency on the Azure-identity credential chain.
 */
export async function registerConnectionInPurview(
  conn: LoomConnection,
  opts?: { defineScan?: boolean },
): Promise<ConnectionPurviewResult> {
  if (!process.env.LOOM_PURVIEW_ACCOUNT) {
    return { ok: true, registered: false, skipped: 'not_configured' };
  }
  try {
    const { purviewSourceForConnectable, isUnsupportedPurviewSource } = await import('./purview-source-map');
    const mapped = purviewSourceForConnectable({
      connType: conn.type,
      host: conn.host,
      database: conn.database,
      subscriptionId: conn.subscriptionId,
      resourceGroup: conn.resourceGroup,
      location: conn.location,
    });
    if (isUnsupportedPurviewSource(mapped)) {
      return { ok: true, registered: false, skipped: 'unsupported', reason: mapped.reason };
    }

    const { registerDataSource, registerAtlasEntity, upsertScan } = await import('./purview-client');
    const sourceName = connectionSourceName(conn);
    await registerDataSource({ name: sourceName, kind: mapped.kind, properties: mapped.properties });

    // Lightweight Atlas catalog node for the connection (built-in DataSet
    // supertype always exists → the upsert is valid for any source kind).
    try {
      await registerAtlasEntity({
        typeName: 'DataSet',
        qualifiedName: conn.armResourceId || `${mapped.endpoint || conn.host || sourceName}#loom-connection`,
        displayName: conn.name,
        comment: `Loom Connection (${conn.type}) registered as a Purview source.`,
        owner: conn.createdBy,
      });
    } catch { /* catalog node is a bonus — scan source is the primary outcome */ }

    let scanned = false;
    let scanError: string | undefined;
    if (opts?.defineScan) {
      try {
        await upsertScan({
          sourceName, scanName: `${sourceName}-scan`, kind: mapped.kind,
          scanRulesetName: mapped.scanRulesetName, scanRulesetType: 'System',
        });
        scanned = true;
      } catch (e: any) {
        scanError = e?.message || String(e);
      }
    }

    return { ok: true, registered: true, scanned, sourceName, kind: mapped.kind, scanError };
  } catch (e: any) {
    return { ok: false, registered: false, error: e?.message || String(e) };
  }
}

export async function deleteConnection(session: SessionPayload, id: string): Promise<void> {
  const tenantId = session.claims.oid;

  // Referential integrity: never orphan an item that still binds this connection
  // (and never silently drop its Key Vault secret out from under it). If any
  // item references it, refuse with a 409 + the dependents list so the caller
  // can show "remove these references first" (rel-T99).
  const dependents = await findConnectionDependents(tenantId, id);
  if (dependents.length > 0) {
    const err = new ConnectionInUseError(dependents);
    throw err;
  }

  const c = await connectionsContainer();
  try {
    const { resource } = await c.item(id, tenantId).read<LoomConnection>();
    if (resource?.secretRef) await deleteKeyVaultSecret(resource.secretRef);
    await c.item(id, tenantId).delete();
  } catch (e: any) {
    if (e?.code === 404) return;
    throw e;
  }
}

/** An item that references a connection — enough to name it in a "still in use" gate. */
export interface ConnectionDependent {
  id: string;
  itemType: string;
  displayName: string;
  workspaceId?: string;
}

/** Thrown by {@link deleteConnection} when items still reference the connection. */
export class ConnectionInUseError extends Error {
  readonly status = 409;
  readonly dependents: ConnectionDependent[];
  constructor(dependents: ConnectionDependent[]) {
    const names = dependents.slice(0, 5).map((d) => d.displayName || d.id).join(', ');
    const more = dependents.length > 5 ? ` and ${dependents.length - 5} more` : '';
    super(`This connection is still used by ${dependents.length} item${dependents.length !== 1 ? 's' : ''}: ${names}${more}. Remove those references before deleting it.`);
    this.name = 'ConnectionInUseError';
    this.dependents = dependents;
  }
}

/**
 * Find every workspace item that binds this connection. Connections are referenced
 * from two persisted shapes today:
 *   • `state.connectionId`             — mirrored-database source binding
 *   • `state.dataSource.connectionId`  — report "Get Data" (Loom Connection) source
 * A connection id is a tenant-unique UUID, so a cross-partition match is safe to
 * attribute to the caller's tenant without a per-item tenant join.
 */
export async function findConnectionDependents(tenantId: string, id: string): Promise<ConnectionDependent[]> {
  if (!id) return [];
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<{ id: string; itemType: string; displayName?: string; workspaceId?: string }>({
      query:
        'SELECT c.id, c.itemType, c.displayName, c.workspaceId FROM c ' +
        'WHERE c.state.connectionId = @id OR c.state.dataSource.connectionId = @id',
      parameters: [{ name: '@id', value: id }],
    })
    .fetchAll();
  return (resources || []).map((r) => ({
    id: r.id,
    itemType: r.itemType || 'item',
    displayName: r.displayName || r.id,
    workspaceId: r.workspaceId,
  }));
}

/** Internal: resolve a connection's full record (incl. secretRef) for server-side use. */
export async function loadConnection(tenantId: string, id: string): Promise<LoomConnection | null> {
  const c = await connectionsContainer();
  try {
    const { resource } = await c.item(id, tenantId).read<LoomConnection>();
    return resource?.tenantId === tenantId ? resource : null;
  } catch (e: any) {
    if (e?.code === 404) return null;
    throw e;
  }
}
