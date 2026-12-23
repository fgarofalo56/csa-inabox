/**
 * The flexible server an ITEM route may act on, checked against ARM each time
 * it is used. The host rules are in `postgres-host-policy.ts`.
 */
import { getServer, PostgresError, type PostgresFlexServer } from './postgres-flex-client';
import { isPlatformPostgres, platformPostgresKind, PLATFORM_SERVER_REFUSAL } from './postgres-host-policy';
import { sqlAuthorizedSubscriptions } from './loom-subscriptions';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import type { ItemAccess } from '@/lib/auth/item-access';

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

/**
 * Resolve a server name or ARM id to the ARM record, or throw with the reason.
 * `lakebaseItem` admits the deployment's Lakebase server; the caller must then
 * require a tenant admin's bind ({@link admitBoundLakebaseServer}, {@link bindRefusal}).
 */
export async function admitItemPostgresServer(
  ref: string,
  opts: { lakebaseItem?: boolean } = {},
): Promise<PostgresFlexServer> {
  const closed = (server: Parameters<typeof platformPostgresKind>[0]) =>
    opts.lakebaseItem ? platformPostgresKind(server) === 'platform' : isPlatformPostgres(server);
  const value = (ref || '').split('?')[0].trim();
  if (value.startsWith('/')) {
    const m = SERVER_ID_RE.exec(value);
    if (!m) refused('The server is not a well-formed flexible server resource id.', 400);
    requireAuthorizedSubscription(m[1]);
  } else if (!SERVER_NAME_RE.test(value)) {
    refused('The server name is not a valid flexible server name.', 400);
  }
  if (closed({ name: value })) refused(PLATFORM_SERVER_REFUSAL, 403);
  const server = await getServer(value);
  requireAuthorizedSubscription(SERVER_ID_RE.exec(server.id || '')?.[1] || '');
  if (closed(server)) refused(PLATFORM_SERVER_REFUSAL, 403);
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

/** A tenant admin's bind of the deployment's Lakebase server, as recorded on the item. */
export interface AdminBind { serverId: string; by: string; at: string }

export const ADMIN_REBIND_MESSAGE =
  "This server is the deployment's own Lakebase server. A tenant admin must bind it to this item " +
  '(Provision, then Bind an existing server) before it can be used.';

/**
 * The server a lakebase item is bound to, checked for use. `deployed` marks the
 * deployment's Lakebase server, which needs a recorded tenant-admin bind.
 */
export async function admitBoundLakebaseServer(state: {
  server?: { id?: string; name: string };
  adminBind?: AdminBind;
}): Promise<{ server: PostgresFlexServer; deployed: boolean }> {
  const server = await admitItemPostgresServer(state.server?.id || state.server?.name || '', { lakebaseItem: true });
  const deployed = platformPostgresKind(server) === 'lakebase';
  if (deployed && serverIdKey(state.adminBind?.serverId) !== serverIdKey(server.id)) {
    refused(ADMIN_REBIND_MESSAGE, 403);
  }
  return { server, deployed };
}

const READ_ONLY = 'Read-only access';

/**
 * Why this session may not bind `server`, or `null` when it may. `access` is the
 * caller's resolved access to the item. An item's writers may bind a server in `ownIds` (created by, or already bound to, the
 * item); any other server is a tenant admin's choice to make.
 */
export function bindRefusal(
  session: SessionPayload,
  access: Pick<ItemAccess, 'canWrite'>,
  ownIds: ReadonlyArray<string | undefined>,
  server: PostgresFlexServer,
): string | null {
  if (!access.canWrite) return READ_ONLY;
  if (isTenantAdmin(session)) return null;
  if (platformPostgresKind(server) === 'lakebase') return ADMIN_REBIND_MESSAGE;
  if (ownIds.some((o) => o && serverIdKey(o) === serverIdKey(server.id))) return null;
  return `Binding '${server.name}' needs a tenant admin because this item did not provision it. ` +
    'Ask a tenant admin to bind it, or provision a new server from this item.';
}

/**
 * A copy (branch or replica) of the deployment's Lakebase server carries its
 * data, so creating one is a tenant admin's action.
 */
export function copyRefusal(
  session: SessionPayload,
  access: Pick<ItemAccess, 'canWrite'>,
  source: PostgresFlexServer,
): string | null {
  if (!access.canWrite) return READ_ONLY;
  if (platformPostgresKind(source) !== 'lakebase' || isTenantAdmin(session)) return null;
  return "Branches and replicas of the deployment's own Lakebase server need a tenant admin.";
}
