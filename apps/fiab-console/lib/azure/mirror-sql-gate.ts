import { refuseItemSqlTargetById } from './sql-connection-record';

export interface MirrorSqlGate {
  missing: string;
  message: string;
  code?: string;
  sqlTarget?: { server: string; database: string };
}

/**
 * A mirror run with no login of its own signs in as the Console identity, so the
 * item needs a record of the source database. `null` when it has one.
 */
export async function mirrorSqlGate(
  mirrorId: string,
  workspaceId: string,
  server: string,
  database: string,
): Promise<MirrorSqlGate | null> {
  const refusal = await refuseItemSqlTargetById(mirrorId, workspaceId, server, database);
  return refusal
    ? { missing: 'database connection', message: refusal.error, code: refusal.code, sqlTarget: { server, database } }
    : null;
}
