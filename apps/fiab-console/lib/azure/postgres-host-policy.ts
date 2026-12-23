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
 *    host suffix on its own proves nothing: anyone can create a server under it.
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
  return typeof host === 'string' ? host.trim().toLowerCase().replace(/\.+$/, '') : '';
}

function isPgSuffixHost(host: string): boolean {
  const custom = normalizePgHost(process.env.LOOM_POSTGRES_HOST_SUFFIX).replace(/^\.+/, '');
  return PG_HOST_RE.test(host) || (!!custom && host.endsWith(`.${custom}`));
}

/** Hosts a platform path may connect to. */
export function deploymentPostgresHosts(): string[] {
  return DEPLOYMENT_HOST_ENV.map((k) => normalizePgHost(process.env[k])).filter(Boolean);
}

function platformHosts(): string[] {
  const fromUrls = DEPLOYMENT_URL_ENV.map((k) => {
    const m = /(?:@|\/\/|host=)([a-z0-9-]+(?:\.[a-z0-9-]+)*\.postgres\.database\.[a-z.]+)/i.exec(process.env[k] || '');
    return normalizePgHost(m?.[1]);
  }).filter(Boolean);
  return [...deploymentPostgresHosts(), ...fromUrls];
}

export interface PgServerIdentity {
  /** Server name or ARM resource id. */
  name?: string;
  fqdn?: string;
  /** For a replica or restored copy: the server it was made from. */
  sourceServerResourceId?: string;
}

/** Is this one of Loom's own platform servers (or a copy of one)? */
export function isPlatformPostgres(server: PgServerIdentity): boolean {
  const hosts = platformHosts();
  const names = new Set(hosts.map((h) => h.split('.')[0]));
  const isPlatformName = (ref: string | undefined) => {
    const n = normalizePgHost((ref || '').split('?')[0].split('/').pop()).split('.')[0];
    return !!n && (names.has(n) || PLATFORM_SERVER_NAME_PREFIXES.some((p) => n.startsWith(p)));
  };
  const fqdn = normalizePgHost(server.fqdn);
  if (fqdn && (hosts.includes(fqdn) || (isPgSuffixHost(fqdn) && isPlatformName(fqdn)))) return true;
  return isPlatformName(server.name) || isPlatformName(server.sourceServerResourceId);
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

/** ARM confirmation for a token-authenticated connection. */
async function confirmManagedHost(host: string, list: PgServerLister): Promise<PgHostRefusal | null> {
  const subs = sqlAuthorizedSubscriptions();
  const key = `${subs.join(',')}|${host}`;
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
    if (isPlatformPostgres({ name: found.name, sourceServerResourceId: found.sourceServerResourceId })) {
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
  opts: { platform?: boolean; explicitAuth?: boolean },
  list: PgServerLister,
): Promise<PgHostRefusal | null> {
  const host = normalizePgHost(fqdn);
  if (!host) return { status: 400, error: 'No PostgreSQL server host was given.' };
  if (opts.platform) {
    return deploymentPostgresHosts().includes(host)
      ? null
      : { status: 403, error: `'${host}' is not a PostgreSQL host this deployment configured.` };
  }
  if (isPlatformPostgres({ fqdn: host })) return { status: 403, error: PLATFORM_SERVER_REFUSAL };
  if (opts.explicitAuth) return null;
  return confirmManagedHost(host, list);
}
