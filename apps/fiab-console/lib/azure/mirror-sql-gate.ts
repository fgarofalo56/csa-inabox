import { verifyRecordedPostgresServerById } from './postgres-connection-record';
import { refuseItemSqlTargetById } from './sql-connection-record';

interface GateSource {
  server: string;
  database: string;
  /** Why the login of the source's connection cannot be used (`withSourceAuth`). */
  loginProblem?: string;
}

/** The refusal of a connection whose own login cannot be used. */
export function unusableLogin(reason: string): string {
  return `${reason} Edit the connection, or choose another.`;
}

export interface MirrorSqlGate {
  missing: string;
  message: string;
  code?: string;
  sqlTarget?: { server: string; database: string; family?: 'postgres' };
}

/**
 * A mirror run with no login of its own signs in as the Console identity, so the
 * item needs a record of the source database. `null` when it has one.
 */
export async function mirrorSqlGate(
  mirrorId: string,
  workspaceId: string,
  { server, database }: GateSource,
): Promise<MirrorSqlGate | null> {
  const refusal = await refuseItemSqlTargetById(mirrorId, workspaceId, server, database);
  return refusal
    ? { missing: 'database connection', message: refusal.error, code: refusal.code, sqlTarget: { server, database } }
    : null;
}

/**
 * The same for a PostgreSQL source: the item needs a record of the server. A
 * connection whose own login cannot be used is refused, record or not.
 */
export async function mirrorPostgresGate(
  mirrorId: string,
  workspaceId: string,
  { server, database, loginProblem }: GateSource,
): Promise<MirrorSqlGate | null> {
  if (loginProblem) return { missing: 'connection login', message: unusableLogin(loginProblem), code: 'no_login' };
  const recorded = await verifyRecordedPostgresServerById(mirrorId, workspaceId, server);
  return recorded.ok ? null : {
    missing: 'database connection', message: recorded.error, code: recorded.code,
    sqlTarget: { server, database, family: 'postgres' },
  };
}
