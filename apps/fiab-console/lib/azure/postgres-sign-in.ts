/**
 * How a stored PostgreSQL connection signs in.
 *
 * A username and password on the connection are used as they are. With the
 * Loom managed identity, the server is one a tenant admin saved on the
 * connection (`postgresTarget`), still the same one in Azure. A connection
 * whose own login cannot be used is refused: it never signs in as someone else.
 */
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { describePgAuth } from './connection-auth';
import type { LoomConnection } from './connections-store';
import { checkConnectedServer, type ConnectedServer } from './postgres-connection-record';
import type { PgExplicitAuth } from './postgres-flex-client';
import { normalizePgHost } from './postgres-host-policy';
import { recordPostgresServer } from './postgres-server-connect';
import { SqlHostRefusedError } from './sql-host-policy';

export const POSTGRES_CONNECTION_ADMIN_ONLY =
  'A PostgreSQL connection that signs in with the Loom managed identity needs a tenant admin to save it. '
  + 'Use a username and password for your own connection.';

type Target = Pick<LoomConnection, 'type' | 'authMethod' | 'host' | 'postgresTarget'>;

/** Does the connection sign in to PostgreSQL as the Console identity? */
function usesConsoleIdentity(conn: Pick<Target, 'type' | 'authMethod'>): boolean {
  return conn.type === 'postgres' && conn.authMethod === 'entra-mi';
}

/** The server record a connection carries after a save, or a refusal. */
export async function postgresTargetFor(
  session: SessionPayload, conn: Target, before?: Target,
): Promise<ConnectedServer | undefined> {
  if (!usesConsoleIdentity(conn)) return undefined;
  if (isTenantAdmin(session)) return recordPostgresServer(session.claims, conn.host || '');
  const unchanged = !!before && usesConsoleIdentity(before) && before.host === conn.host;
  if (unchanged) return before.postgresTarget;
  throw new SqlHostRefusedError(POSTGRES_CONNECTION_ADMIN_ONLY, 403, 'admin_only');
}

/** Is `server` the one a tenant admin saved on this connection? */
export async function connectionRecordsPostgres(conn: Target, server: string): Promise<boolean> {
  return usesConsoleIdentity(conn) && (await checkConnectedServer(conn.postgresTarget, normalizePgHost(server))) === 'same';
}

/** The login to connect with; `undefined` is the Console identity. Throws when neither may be used. */
export async function postgresSignIn(conn: LoomConnection): Promise<PgExplicitAuth | undefined> {
  if (usesConsoleIdentity(conn)) {
    if (await connectionRecordsPostgres(conn, conn.host || '')) return undefined;
    throw new SqlHostRefusedError(POSTGRES_CONNECTION_ADMIN_ONLY, 403, 'admin_only');
  }
  const { auth } = await describePgAuth(conn);
  if (auth) return auth;
  throw new SqlHostRefusedError(
    `Connection "${conn.name}" has no username and password that PostgreSQL can use. Edit the connection and enter them.`, 400);
}
