/**
 * Applies `kql-external-sources.ts` before KQL is sent with the Console identity.
 *
 * `assertKqlSources` runs in `kusto-client.ts` for every query and command.
 * `admitCallerCommand` runs where a user (or an item, a schedule or a Copilot
 * tool) supplies the text of a management command. Storage addresses follow the
 * rule in `app/api/lakehouse/_lib/storage-read.ts` and are checked for the
 * signed-in user; without one, only a SAS address is accepted.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { EndpointRefusedError, requestSession } from './endpoint-host-policy';
import { otherDatabaseReference, tokeniseKql } from './kql-database-reference';
import { isKqlCommand, readAdminCommand, readCommand, readExternalSources } from './kql-external-sources';

async function admitAddresses(addresses: string[], session: SessionPayload | null): Promise<void> {
  if (!addresses.length) return;
  const { admitKustoAddress } = await import('@/app/api/lakehouse/_lib/storage-read');
  for (const a of new Set(addresses)) await admitKustoAddress(a, session);
}

/**
 * Refuse KQL that reads outside the cluster, except storage the caller may read,
 * and KQL that `tokeniseKql` does not accept. `session` is the signed-in user,
 * unless the text runs for someone else. Returns the text to send.
 */
export async function assertKqlSources(
  kql: string, endpoint: 'query' | 'mgmt', session: SessionPayload | null = requestSession(),
): Promise<string> {
  const read = readExternalSources(kql);
  if (read.message) throw new EndpointRefusedError(read.message, 400);
  if (read.refused) {
    throw new EndpointRefusedError(`This KQL uses ${read.refused}, which reads outside the database, so it was not run.`);
  }
  if (endpoint === 'query' && isKqlCommand(kql)) {
    const command = readCommand(kql);
    if (command.refused || command.addresses.length) {
      throw new EndpointRefusedError('This is a management command, so it was not run as a query. Run it in a KQL database item.');
    }
  }
  if (read.addresses.length) await admitAddresses(read.addresses, session);
  return tokeniseKql(kql).text;
}

/** Check a management command that a user supplied as text. Query text passes. */
export async function admitCallerCommand(kql: string, session: SessionPayload | null = requestSession()): Promise<void> {
  if (!isKqlCommand(kql)) return;
  const { isTenantAdmin } = await import('@/lib/auth/feature-gate');
  const admin = !!session && isTenantAdmin(session);
  const read = admin ? readAdminCommand(kql) : readCommand(kql);
  if (read.message) throw new EndpointRefusedError(read.message, 400);
  if (read.refused) {
    throw new EndpointRefusedError(
      admin
        ? `Loom does not run a command that uses ${read.refused}.`
        : `This command uses ${read.refused}, which needs a tenant admin. Editors can manage the tables, functions, `
          + 'materialized views and policies of this database, and ingest from storage they can read.',
    );
  }
  await admitAddresses(read.addresses, session);
}

/** Refuse text stored in a database (a function, view, policy or export) that names another database. */
export function assertOwnDatabase(database: string, ...texts: Array<string | undefined>): void {
  for (const text of texts) {
    const other = text ? otherDatabaseReference(text, database) : null;
    if (other) throw new EndpointRefusedError(`This KQL refers to ${other}, which is not its own database ("${database}").`);
  }
}
