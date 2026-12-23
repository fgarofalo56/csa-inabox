/**
 * Which PostgreSQL hosts the Console connects to.
 *
 *  - A platform path (health probe, feature store, pgvector store, Weave
 *    ontology, app resources) passes `{ platform: true }` and may reach only a
 *    host the deployment configured in its environment.
 *  - Every other caller (item routes, mirrors, CDC, reports) may not reach one
 *    of Loom's own platform servers, with any credential.
 *  - On those paths the Console identity's token goes only to a host that ARM
 *    returns as the FQDN of a flexible server in an authorized subscription. A
 *    host suffix on its own is not sufficient.
 *  - The deployment's own Lakebase server (`LOOM_POSTGRES_HOST`) is the one
 *    exception to the platform rule: a lakebase-postgres item that a tenant
 *    admin bound to it may use it.
 *  - An explicit user-supplied login may address an external host.
 */
import { sqlAuthorizedSubscriptions } from './loom-subscriptions';

/** Name prefixes the platform bicep gives Loom's own PostgreSQL servers. */
export const PLATFORM_SERVER_NAME_PREFIXES = [
  'psql-loom-airflow-',
  'psql-loom-ducklake-',
  'psql-loom-unity-',
  'psql-loom-weave-',
  'psql-lhds-',
] as const;

const DEPLOYMENT_HOST_ENV = ['LOOM_POSTGRES_HOST', 'LOOM_PGVECTOR_HOST', 'LOOM_WEAVE_PG_FQDN'] as const;
/** Connection strings the deployment sets; only the server FQDN is read out. */
const DEPLOYMENT_URL_ENV = ['LOOM_DUCKLAKE_CATALOG_URL', 'LOOM_UNITY_DB_URL'] as const;

const PG_HOST_RE = /\.postgres\.database\.(?:azure\.com|usgovcloudapi\.net|chinacloudapi\.cn)$/;

export function normalizePgHost(host: unknown): string {
  if (typeof host !== 'string') return '';
  const h = host.trim().toLowerCase();
  // Trailing dots, by index: linear however many dots the input holds.
  let end = h.length;
  while (end > 0 && h[end - 1] === '.') end -= 1;
  return h.slice(0, end);
}

function isPgSuffixHost(host: string): boolean {
  const custom = normalizePgHost(process.env.LOOM_POSTGRES_HOST_SUFFIX).replace(/^\.+/, '');
  return PG_HOST_RE.test(host) || (!!custom && host.endsWith(`.${custom}`));
}

/** Hosts a platform path may connect to. */
export function deploymentPostgresHosts(): string[] {
  return DEPLOYMENT_HOST_ENV.map((k) => normalizePgHost(process.env[k])).filter(Boolean);
}

/** Hosts of the deployment's platform servers, apart from its Lakebase server. */
function platformOnlyHosts(): string[] {
  const lakebase = normalizePgHost(process.env.LOOM_POSTGRES_HOST);
  const fromUrls = DEPLOYMENT_URL_ENV.map((k) => {
    const m = /(?:@|\/\/|host=)([a-z0-9-]+(?:\.[a-z0-9-]+)*\.postgres\.database\.[a-z.]+)/i.exec(process.env[k] || '');
    return normalizePgHost(m?.[1]);
  }).filter(Boolean);
  // pgvector may share the Lakebase server; the Weave store is always closed.
  const pgvector = normalizePgHost(process.env.LOOM_PGVECTOR_HOST);
  const own = [normalizePgHost(process.env.LOOM_WEAVE_PG_FQDN), pgvector === lakebase ? '' : pgvector];
  return [...own.filter(Boolean), ...fromUrls];
}

export interface PgServerIdentity {
  /** Server name or ARM resource id. */
  name?: string;
  fqdn?: string;
  /** For a replica or restored copy: the server it was made from. */
  sourceServerResourceId?: string;
}

/** Does `server` (or the server it was copied from) name one of these hosts? */
function namesServer(server: PgServerIdentity, hosts: string[], prefixes: readonly string[]): boolean {
  const names = new Set(hosts.map((h) => h.split('.')[0]));
  const isListedName = (ref: string | undefined) => {
    const n = normalizePgHost((ref || '').split('?')[0].split('/').pop()).split('.')[0];
    return !!n && (names.has(n) || prefixes.some((p) => n.startsWith(p)));
  };
  const fqdn = normalizePgHost(server.fqdn);
  if (fqdn && (hosts.includes(fqdn) || (isPgSuffixHost(fqdn) && isListedName(fqdn)))) return true;
  return isListedName(server.name) || isListedName(server.sourceServerResourceId);
}

/**
 * `'platform'` for one of Loom's own platform servers, `'lakebase'` for the
 * deployment's Lakebase server, `null` for any other. A copy counts as its source.
 */
export function platformPostgresKind(server: PgServerIdentity): 'platform' | 'lakebase' | null {
  if (namesServer(server, platformOnlyHosts(), PLATFORM_SERVER_NAME_PREFIXES)) return 'platform';
  const lakebase = normalizePgHost(process.env.LOOM_POSTGRES_HOST);
  return lakebase && namesServer(server, [lakebase], []) ? 'lakebase' : null;
}

/** Is this server closed to items, mirrors, CDC and reports by default? */
export function isPlatformPostgres(server: PgServerIdentity): boolean {
  return platformPostgresKind(server) !== null;
}

export const PLATFORM_SERVER_REFUSAL =
  "This is one of Loom's own platform PostgreSQL servers. Items, mirrors, CDC connectors and reports " +
  'cannot use it; choose a different server.';

export interface PgHostRefusal { status: number; error: string }

export interface PgListedServer {
  name: string;
  armFqdn?: string;
  sourceServerResourceId?: string;
}

export type PgServerLister = (subscriptionId: string) => Promise<{
  servers: PgListedServer[];
  truncatedBy: unknown;
}>;

const VERIFIED_TTL_MS = 60_000;
const verified = new Map<string, number>();

/** Test hook: forget which hosts ARM has confirmed. */
export function resetPostgresHostCache(): void {
  verified.clear();
}

/** Whether the platform rule closes this server to the caller. */
function closedTo(server: PgServerIdentity, lakebaseBinding: boolean | undefined): boolean {
  const kind = platformPostgresKind(server);
  return kind === 'platform' || (kind === 'lakebase' && !lakebaseBinding);
}

/** ARM confirmation for a token-authenticated connection. */
async function confirmManagedHost(
  host: string,
  list: PgServerLister,
  lakebaseBinding: boolean | undefined,
): Promise<PgHostRefusal | null> {
  const subs = sqlAuthorizedSubscriptions();
  const key = `${subs.join(',')}|${host}|${lakebaseBinding ? 'bound' : ''}`;
  if ((verified.get(key) || 0) > Date.now()) return null;
  let incomplete = '';
  for (const sub of subs) {
    let found: PgListedServer | undefined;
    try {
      const res = await list(sub);
      found = res.servers.find((s) => normalizePgHost(s.armFqdn) === host);
      if (!found && res.truncatedBy) incomplete = 'the server listing was cut short';
    } catch (e) {
      incomplete = `listing servers failed (${e instanceof Error ? e.message : String(e)})`;
      continue;
    }
    if (!found) continue;
    if (closedTo({ name: found.name, sourceServerResourceId: found.sourceServerResourceId }, lakebaseBinding)) {
      return { status: 403, error: PLATFORM_SERVER_REFUSAL };
    }
    verified.set(key, Date.now() + VERIFIED_TTL_MS);
    return null;
  }
  if (incomplete) {
    return {
      status: 503,
      error: `Could not confirm with Azure Resource Manager that '${host}' is a server Loom manages: ${incomplete}.`,
    };
  }
  return {
    status: 403,
    error:
      `'${host}' is not the FQDN of a PostgreSQL flexible server in a subscription this Loom deployment manages, ` +
      'so the Console identity does not sign in to it. Use a stored connection with its own username and password.',
  };
}

/** `null` when the connection may proceed. Run BEFORE any token is requested. */
export async function refusePostgresHost(
  fqdn: string,
  opts: { platform?: boolean; explicitAuth?: boolean; lakebaseBinding?: boolean },
  list: PgServerLister,
): Promise<PgHostRefusal | null> {
  const host = normalizePgHost(fqdn);
  if (!host) return { status: 400, error: 'No PostgreSQL server host was given.' };
  if (opts.platform) {
    return deploymentPostgresHosts().includes(host)
      ? null
      : { status: 403, error: `'${host}' is not a PostgreSQL host this deployment configured.` };
  }
  if (closedTo({ fqdn: host }, opts.lakebaseBinding)) return { status: 403, error: PLATFORM_SERVER_REFUSAL };
  if (opts.explicitAuth) return null;
  return confirmManagedHost(host, list, opts.lakebaseBinding);
}
