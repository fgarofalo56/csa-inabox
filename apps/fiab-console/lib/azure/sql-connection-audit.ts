import { emitAuditEvent } from '@/lib/admin/audit-stream';
import { auditLogContainer } from '@/lib/azure/cosmos-client';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';

/** One audit row when a SQL database is connected to, or disconnected from, an item. */
export async function auditSqlConnection(
  session: SessionPayload,
  item: Pick<WorkspaceItem, 'id' | 'itemType' | 'workspaceId'>,
  action: 'sql-database.connect' | 'sql-database.disconnect',
  target: { host: string; database?: string },
): Promise<void> {
  const tenantId = session.claims.tid ?? session.claims.oid;
  const who = session.claims.upn || session.claims.oid;
  const detail = { server: target.host, ...(target.database ? { database: target.database } : {}) };
  try {
    const audit = await auditLogContainer();
    await audit.items.create({
      id: `audit-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
      itemId: item.id,
      itemType: item.itemType,
      workspaceId: item.workspaceId,
      tenantId,
      who,
      actorOid: session.claims.oid,
      oid: session.claims.oid,
      at: new Date().toISOString(),
      kind: action,
      action,
      target: item.id,
      detail,
    });
  } catch (e: any) {
    console.warn('[sql-connection] audit row not written:', e?.message || e);
  }
  emitAuditEvent({
    actorOid: session.claims.oid,
    actorUpn: who,
    action,
    targetType: item.itemType,
    targetId: item.id,
    tenantId,
    detail,
  });
}
