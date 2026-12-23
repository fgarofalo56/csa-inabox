/**
 * Which SQL (TDS) hosts the Console connects to.
 *
 *  - The Console identity's token, and a signed-in user's SQL token, go only to
 *    a host the deployment configured in its environment, or one Azure Resource
 *    Manager returns for an authorized subscription (logical server, managed
 *    instance or Synapse workspace endpoint). A host suffix alone is not enough.
 *  - A Synapse workspace attached to a landing zone is confirmed by its own ARM
 *    id, and a Fabric SQL database (opt-in) by the host Fabric returned for it.
 *  - Loom's own platform databases (copy-job control, Plan backing) are closed
 *    to every caller, with any credential, except Loom's own code paths, which
 *    pass `{ platform: true }` and may reach nothing else.
 *  - A connection with its own login may address an external host.
 *
 * The check runs before a token is requested and before an open pool is reused.
 * Host parsing is a single linear pass.
 */
import { getSqlSuffix, synapseSqlSuffix } from './cloud-endpoints';
import { sqlAuthorizedSubscriptions } from './loom-subscriptions';
import { listSqlHosts, readSynapseHosts, type SqlHostListing } from './sql-host-inventory';

/** The platform databases: which environment variables name them. */
const PLATFORM_DATABASE_ENV = [
  { server: 'LOOM_COPYJOB_CONTROL_SQL_SERVER', database: 'LOOM_COPYJOB_CONTROL_SQL_DB', fallback: 'loom-control' },
  { server: 'LOOM_PLAN_BACKING_SQL_SERVER', database: 'LOOM_PLAN_BACKING_SQL_DATABASE', fallback: 'loom-plan' },
] as const;

/** Other SQL servers the deployment configures. */
const DEPLOYMENT_SERVER_ENV = [
  'LOOM_AZURE_SQL_DEFAULT_SERVER',
  'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER',
  'LOOM_WAREHOUSE_SERVER',
] as const;

export const PLATFORM_DATABASE_REFUSAL =
  "This is one of Loom's own platform databases. Items, connections, mirrors and reports cannot use it; " +
  'choose a different database.';

export class SqlHostRefusedError extends Error {
  readonly status: number;
  readonly code: 'sql_host_refused' | 'admin_only';
  constructor(message: string, status: number, code: 'sql_host_refused' | 'admin_only' = 'sql_host_refused') {
    super(message);
    this.name = 'SqlHostRefusedError';
    this.status = status;
    this.code = code;
  }
}

export interface AttachedWorkspace {
  resourceId: string;
  /** Azure returned the workspace when it was attached. */
  confirmed: boolean;
}

export interface SqlHostOptions {
  /** The database the connection opens; empty means the server's default (master). */
  database?: string;
  /** One of Loom's own code paths, reaching a platform database. */
  platform?: boolean;
  /** The target is a Synapse workspace attached to a landing zone; it is confirmed by this ARM id. */
  attached?: AttachedWorkspace;
  /** The connection signs in with its own login, not with a token Loom holds. */
  explicitAuth?: boolean;
}

export type SqlHostLister = (subscriptionId: string) => Promise<SqlHostListing>;

function sqlSuffix(): string {
  return (process.env.LOOM_AZURE_SQL_HOST_SUFFIX || getSqlSuffix()).trim().toLowerCase();
}

function synapseSuffix(): string {
  return (process.env.LOOM_SYNAPSE_HOST_SUFFIX || synapseSqlSuffix()).trim().toLowerCase();
}

/**
 * Lower-case FQDN for a server reference; a bare name gets this cloud's SQL
 * suffix. `''` when the value is not a DNS host name (a port, an instance name,
 * a path, whitespace, or more than 253 characters).
 */
export function normalizeSqlHost(ref: unknown): string {
  if (typeof ref !== 'string') return '';
  const s = ref.trim().toLowerCase();
  let end = s.length;
  while (end > 0 && s[end - 1] === '.') end -= 1;
  if (end === 0 || end > 253) return '';
  for (let i = 0; i < end; i += 1) {
    const c = s.charCodeAt(i);
    const letterOrDigit = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    const innerDot = c === 46 && i > 0 && s[i - 1] !== '.';
    if (!letterOrDigit && c !== 45 && !innerDot) return '';
  }
  const host = s.slice(0, end);
  return host.includes('.') ? host : `${host}.${sqlSuffix()}`;
}

/** A server reference may be an ARM id; its last segment is the server name. */
function serverName(server: unknown): string {
  const s = typeof server === 'string' ? server.trim() : '';
  return s.startsWith('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
}

/**
 * The host a server reference reaches, for comparison with a platform server:
 * without a protocol, port or instance name, and with the private-link and
 * public-endpoint aliases mapped to the server's own name.
 */
export function sqlHostKey(server: unknown): string {
  let s = serverName(server).toLowerCase();
  if (s.startsWith('tcp:')) s = s.slice(4);
  for (const sep of [',', '\\', ':']) {
    const at = s.indexOf(sep);
    if (at >= 0) s = s.slice(0, at);
  }
  const labels = normalizeSqlHost(s).split('.');
  if (labels[1] === 'privatelink' || labels[1] === 'public') labels.splice(1, 1);
  return labels.join('.');
}

/**
 * A deliberately coarse key for the platform-database check only: width and case
 * folded, without padding, quoting, or characters outside printable ASCII, so
 * several names share one key. An empty name is the server's default database,
 * `master`. To permit something, compare names with {@link sameSqlDatabase}.
 */
export function sqlDatabaseKey(name: unknown): string {
  const folded = (typeof name === 'string' ? name : '').normalize('NFKC').toLowerCase();
  let out = '';
  for (const ch of folded) if (ch > ' ' && ch <= '~' && !'[]"\''.includes(ch)) out += ch;
  return out || 'master';
}

function platformDatabases(): Array<{ host: string; database: string }> {
  return PLATFORM_DATABASE_ENV.flatMap((e) => {
    const host = normalizeSqlHost(process.env[e.server]);
    return host ? [{ host, database: sqlDatabaseKey(process.env[e.database] || e.fallback) }] : [];
  });
}

/** `<server>.<suffix>`: a logical server, not a managed instance or a Synapse workspace. */
export function isLogicalSqlServerHost(host: string): boolean {
  const suffix = `.${sqlSuffix()}`;
  return host.endsWith(suffix) && !host.slice(0, -suffix.length).includes('.');
}

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * Do two names reach the same database on `host`? Names are equal when they are
 * the same string. A logical server also ignores ASCII case. Everything else is
 * treated as different: spaces, quotes, accents, and case on hosts whose
 * collation Loom does not know.
 */
export function sameSqlDatabase(host: string, a: string, b: string): boolean {
  return a === b || (isLogicalSqlServerHost(host) && asciiLower(a) === asciiLower(b));
}

/** Databases on a managed instance can query each other, so it counts as one database. */
function isManagedInstanceHost(host: string): boolean {
  const suffix = `.${sqlSuffix()}`;
  return host.endsWith(suffix) && host.slice(0, -suffix.length).includes('.');
}

/** Does this server hold one of Loom's platform databases? */
export function hostsPlatformDatabase(server: unknown): boolean {
  const host = sqlHostKey(server);
  return !!host && platformDatabases().some((p) => p.host === host);
}

/**
 * Is (server, database) one of Loom's platform databases? `master` on the same
 * server counts, because databases are created, copied and dropped from there.
 */
export function isPlatformSqlDatabase(server: unknown, database: unknown): boolean {
  const host = sqlHostKey(server);
  const db = sqlDatabaseKey(database);
  return platformDatabases().some(
    (p) => p.host === host && (p.database === db || db === 'master' || isManagedInstanceHost(host)),
  );
}

/** The deployment's own Synapse workspace endpoints. */
export function deploymentSynapseHosts(): string[] {
  const ws = (process.env.LOOM_SYNAPSE_WORKSPACE || '').trim().toLowerCase();
  return ws ? [`${ws}.${synapseSuffix()}`, `${ws}-ondemand.${synapseSuffix()}`] : [];
}

function isDeploymentHost(host: string): boolean {
  return (
    deploymentSynapseHosts().includes(host) ||
    DEPLOYMENT_SERVER_ENV.some((k) => normalizeSqlHost(process.env[k]) === host) ||
    platformDatabases().some((p) => p.host === host)
  );
}

const VERIFIED_TTL_MS = 60_000;
const verified = new Map<string, number>();

const FABRIC_SQL_SUFFIX = '.database.fabric.microsoft.com';
const FABRIC_TTL_MS = 5 * 60_000;
const fabricTargets = new Map<string, number>();
const fabricKey = (host: string, database: string) => JSON.stringify([host, database]);

/** Test hook: forget which hosts Azure Resource Manager and Fabric have confirmed. */
export function resetSqlHostCache(): void {
  verified.clear();
  fabricTargets.clear();
}

/**
 * Admit the SQL database Fabric returned for a workspace and item, and give back
 * the host to connect to. Pass Fabric's own answer, never a value from a request.
 */
export function admitFabricSqlTarget(conn: { server: string; database: string }): string {
  const s = conn.server.trim();
  // Fabric reports the server with its port.
  const host = normalizeSqlHost(s.endsWith(',1433') ? s.slice(0, -5) : s);
  if (!host.endsWith(FABRIC_SQL_SUFFIX)) {
    throw new SqlHostRefusedError('Fabric did not return a Fabric SQL database host for this item.', 502);
  }
  fabricTargets.set(fabricKey(host, conn.database), Date.now() + FABRIC_TTL_MS);
  return host;
}

/** Confirm that the attached workspace still exists and that `host` is one of its endpoints. */
async function confirmAttached(host: string, ws: AttachedWorkspace): Promise<void> {
  if (!ws.confirmed) {
    throw new SqlHostRefusedError(
      `Azure did not return the attached Synapse workspace for '${host}' when it was attached, so Loom does not send a ` +
        'sign-in token to it. Check the resource id, give the Loom identity Reader on the workspace, and attach it again.',
      403,
    );
  }
  const key = `${ws.resourceId.toLowerCase()}|${host}`;
  if ((verified.get(key) || 0) > Date.now()) return;
  const { hosts, incomplete } = await readSynapseHosts(ws.resourceId);
  if (hosts.some((h) => normalizeSqlHost(h) === host)) {
    verified.set(key, Date.now() + VERIFIED_TTL_MS);
    return;
  }
  throw incomplete
    ? new SqlHostRefusedError(`Could not confirm the attached Synapse workspace for '${host}': ${incomplete}.`, 503)
    : new SqlHostRefusedError(`Azure Resource Manager does not list '${host}' for the attached Synapse workspace.`, 403);
}

async function confirmWithArm(host: string, list: SqlHostLister): Promise<void> {
  const subs = sqlAuthorizedSubscriptions();
  const key = `${subs.join(',')}|${host}`;
  if ((verified.get(key) || 0) > Date.now()) return;
  let incomplete = '';
  for (const sub of subs) {
    let listing: SqlHostListing;
    try {
      listing = await list(sub);
    } catch (e) {
      incomplete = `listing SQL servers failed (${e instanceof Error ? e.message : String(e)})`;
      continue;
    }
    if (listing.hosts.some((h) => normalizeSqlHost(h) === host)) {
      verified.set(key, Date.now() + VERIFIED_TTL_MS);
      return;
    }
    if (listing.incomplete) incomplete = listing.incomplete;
  }
  if (incomplete) {
    throw new SqlHostRefusedError(
      `Could not confirm with Azure Resource Manager that '${host}' is a server Loom manages: ${incomplete}.`,
      503,
    );
  }
  throw new SqlHostRefusedError(
    `'${host}' is not a SQL server, managed instance or Synapse workspace in a subscription this Loom deployment ` +
      'manages, so Loom does not send a sign-in token to it. Use a stored connection with its own login.',
    403,
  );
}

/**
 * Resolve with the host to connect to, or throw {@link SqlHostRefusedError}.
 * Connect with the returned value: it is the one that was checked.
 */
export async function admitSqlHost(
  server: string,
  opts: SqlHostOptions = {},
  list: SqlHostLister = listSqlHosts,
): Promise<string> {
  if (opts.platform) {
    const host = normalizeSqlHost(server);
    const db = sqlDatabaseKey(opts.database);
    if (host && platformDatabases().some((p) => p.host === host && p.database === db)) return host;
    throw new SqlHostRefusedError(`'${server}' is not a platform database this deployment configured.`, 403);
  }
  if (isPlatformSqlDatabase(server, opts.database)) throw new SqlHostRefusedError(PLATFORM_DATABASE_REFUSAL, 403);
  if (opts.explicitAuth) return server.includes('.') ? server : `${server}.${sqlSuffix()}`;

  const host = normalizeSqlHost(server);
  if (!host) throw new SqlHostRefusedError('The SQL server name is not a valid host name.', 400);
  if (isDeploymentHost(host)) return host;
  if ((fabricTargets.get(fabricKey(host, opts.database ?? '')) || 0) > Date.now()) return host;
  if (!host.endsWith(`.${sqlSuffix()}`) && !host.endsWith(`.${synapseSuffix()}`)) {
    throw new SqlHostRefusedError(
      `'${host}' is not an Azure SQL or Synapse host in this cloud, so Loom does not send a sign-in token to it. ` +
        'Use a stored connection with its own login.',
      403,
    );
  }
  if (opts.attached) await confirmAttached(host, opts.attached);
  else await confirmWithArm(host, list);
  return host;
}
