/**
 * Pools for a SQL connection that signs in with its own login or connection
 * string. The target is checked by `sql-host-policy` before a pool exists. A
 * connection string that would sign in as the Console's managed identity is not
 * a login of its own, so it is refused.
 */
import sql from 'mssql';
import { admitSqlHost, SqlHostRefusedError } from './sql-host-policy';

/** SQL login + password (resolved from a Key Vault secretRef). */
export interface SqlPasswordAuth { user: string; password: string }
/** A full TDS connection string (resolved from a Key Vault secretRef). */
export interface SqlConnStringAuth { connectionString: string }
export type SqlExplicitAuth = SqlPasswordAuth | SqlConnStringAuth;

/** Authentication types whose credential is in the connection string itself. */
const CARRIED_CREDENTIAL_TYPES = new Set([
  '',
  'default',
  'ntlm',
  'azure-active-directory-password',
  'azure-active-directory-access-token',
  'azure-active-directory-service-principal-secret',
]);

interface ParsedConnectionString { server?: string; database?: string; authentication_type?: string }

/** Check the target and build an unopened, uncached pool for it. */
export async function explicitPool(
  server: string,
  database: string,
  auth: SqlExplicitAuth,
): Promise<sql.ConnectionPool> {
  if ('connectionString' in auth) {
    const Pool = sql.ConnectionPool as unknown as {
      parseConnectionString(connectionString: string): ParsedConnectionString;
    };
    const parsed = Pool.parseConnectionString(auth.connectionString);
    if (!CARRIED_CREDENTIAL_TYPES.has(String(parsed.authentication_type || '').toLowerCase())) {
      throw new SqlHostRefusedError(
        'This connection string signs in with a managed identity. Store one with a SQL login or a service principal.',
        403,
      );
    }
    await admitSqlHost(String(parsed.server || ''), { database: parsed.database, explicitAuth: true });
    return new sql.ConnectionPool(auth.connectionString);
  }
  const host = await admitSqlHost(server, { database, explicitAuth: true });
  return new sql.ConnectionPool({
    server: host,
    database,
    user: auth.user,
    password: auth.password,
    options: { encrypt: true, trustServerCertificate: false },
    pool: { max: 4, min: 0, idleTimeoutMillis: 30_000 },
    requestTimeout: 60_000,
    connectionTimeout: 30_000,
  } as sql.config);
}
