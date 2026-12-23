/** The record a tenant admin's connect leaves for an existing PostgreSQL server. */
import type { SessionPayload } from '@/lib/auth/session';
import { sqlAuthorizedSubscriptions } from './loom-subscriptions';
import { creationDate, type ConnectedServer } from './postgres-connection-record';
import { listServersResult, PostgresError } from './postgres-flex-client';
import { isPlatformPostgres, normalizePgHost, PLATFORM_SERVER_REFUSAL } from './postgres-host-policy';
import { admitItemPostgresServer } from './postgres-server-binding';

/**
 * Find the server ARM lists under this host name and record it. The caller has
 * already required a tenant admin. Throws a `PostgresError` with the reason.
 */
export async function recordPostgresServer(
  claims: SessionPayload['claims'], server: string,
): Promise<ConnectedServer> {
  const host = normalizePgHost(server);
  if (!host.includes('.')) {
    throw new PostgresError('Enter the full host name of the PostgreSQL server, as Azure shows it.', 400);
  }
  if (isPlatformPostgres({ fqdn: host })) throw new PostgresError(PLATFORM_SERVER_REFUSAL, 403);
  let incomplete = '';
  for (const sub of sqlAuthorizedSubscriptions()) {
    let listing;
    try {
      listing = await listServersResult(sub);
    } catch (e) {
      incomplete = e instanceof Error ? e.message : String(e);
      continue;
    }
    const hit = listing.servers.find((s) => normalizePgHost(s.armFqdn) === host);
    if (!hit) {
      if (listing.truncatedBy) incomplete = 'the server listing was cut short';
      continue;
    }
    const found = await admitItemPostgresServer(hit.id);
    return {
      server: host,
      id: found.id,
      createdAt: creationDate(found),
      setBy: claims.upn || claims.oid,
      setByOid: claims.oid,
      at: new Date().toISOString(),
    };
  }
  throw incomplete
    ? new PostgresError(`Could not look up '${host}' in Azure Resource Manager: ${incomplete}.`, 503)
    : new PostgresError(
      `'${host}' is not a PostgreSQL flexible server in a subscription this Loom deployment manages. `
      + 'Use a connection with its own username and password.', 404);
}
