/**
 * The flexible server an ITEM route may act on, checked against ARM each time
 * it is used. The host rules are in `postgres-host-policy.ts`.
 */
import { getServer, PostgresError, type PostgresFlexServer } from './postgres-flex-client';
import { isPlatformPostgres, PLATFORM_SERVER_REFUSAL } from './postgres-host-policy';
import { sqlAuthorizedSubscriptions } from './loom-subscriptions';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';

const SERVER_ID_RE =
  /^\/subscriptions\/([^/]+)\/resourceGroups\/([\w.()-]+)\/providers\/Microsoft\.DBforPostgreSQL\/flexibleServers\/([A-Za-z0-9-]{1,63})$/i;
const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const RG_RE = /^(?!\.{1,2}$)[\w.()-]{1,90}$/;

/** An ARM id as stored (an accepted PUT can carry its api-version query). */
export function serverIdKey(id: string | undefined): string {
  return (id || '').split('?')[0].toLowerCase();
}

function refused(message: string, status: number): never {
  throw new PostgresError(message, status);
}

function requireAuthorizedSubscription(sub: string): void {
  if (!sqlAuthorizedSubscriptions().some((s) => s.toLowerCase() === sub.toLowerCase())) {
    refused('The server is in a subscription this Loom deployment does not manage.', 403);
  }
}

/** Resolve a server name or ARM id to the ARM record, or throw with the reason. */
export async function admitItemPostgresServer(ref: string): Promise<PostgresFlexServer> {
  const value = (ref || '').split('?')[0].trim();
  if (value.startsWith('/')) {
    const m = SERVER_ID_RE.exec(value);
    if (!m) refused('The server is not a well-formed flexible server resource id.', 400);
    requireAuthorizedSubscription(m[1]);
  } else if (!SERVER_NAME_RE.test(value)) {
    refused('The server name is not a valid flexible server name.', 400);
  }
  if (isPlatformPostgres({ name: value })) refused(PLATFORM_SERVER_REFUSAL, 403);
  const server = await getServer(value);
  requireAuthorizedSubscription(SERVER_ID_RE.exec(server.id || '')?.[1] || '');
  if (isPlatformPostgres(server)) refused(PLATFORM_SERVER_REFUSAL, 403);
  return server;
}

/**
 * The name of a server about to be CREATED must be unused: a create never
 * addresses an existing server.
 * `ownedIds` are servers this item created, which it may re-submit.
 */
export async function assertNewPostgresServer(
  name: string,
  resourceGroup: string,
  ownedIds: readonly string[] = [],
): Promise<void> {
  const sub = process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) refused('LOOM_SUBSCRIPTION_ID not set', 400);
  if (!SERVER_NAME_RE.test(name)) refused('The server name is not a valid flexible server name.', 400);
  if (!RG_RE.test(resourceGroup)) refused('The resource group name is not valid.', 400);
  if (isPlatformPostgres({ name })) {
    refused("That name is reserved for Loom's own platform PostgreSQL servers. Choose another.", 403);
  }
  const id = `/subscriptions/${sub}/resourceGroups/${resourceGroup}/providers/Microsoft.DBforPostgreSQL/flexibleServers/${name}`;
  if (ownedIds.some((o) => serverIdKey(o) === id.toLowerCase())) return;
  try {
    await getServer(id);
  } catch (e) {
    if (e instanceof PostgresError && e.status === 404) return;
    throw e;
  }
  refused(`A PostgreSQL flexible server named '${name}' already exists. Choose another name, or bind it.`, 409);
}

/**
 * Why this session may not bind `server`, or `null` when it may. An item's
 * writers may bind a server in `ownIds` (created by, or already bound to, the
 * item); any other server is a tenant admin's choice to make.
 */
export function bindRefusal(
  session: SessionPayload,
  ownIds: ReadonlyArray<string | undefined>,
  server: Pick<PostgresFlexServer, 'id' | 'name'>,
): string | null {
  if (ownIds.some((o) => o && serverIdKey(o) === serverIdKey(server.id)) || isTenantAdmin(session)) return null;
  return `Binding '${server.name}' needs a tenant admin because this item did not provision it. ` +
    'Ask a tenant admin to bind it, or provision a new server from this item.';
}
