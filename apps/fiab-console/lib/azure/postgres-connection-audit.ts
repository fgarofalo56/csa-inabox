import { emitAuditEvent } from '@/lib/admin/audit-stream';
import { auditLogContainer } from '@/lib/azure/cosmos-client';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';

/** One row when an item's PostgreSQL server is connected, replaced, or disconnected (`server` is empty). */
export async function auditPostgresConnection(
  session: SessionPayload,
  item: WorkspaceItem,
  previousServer: string,
  server: string,
): Promise<void> {
  const replaced = previousServer && previousServer !== server;
  const action = !server ? 'postgres-server.disconnect'
    : replaced ? 'postgres-server.replace' : 'postgres-server.connect';
  const tenantId = session.claims.tid ?? session.claims.oid;
  const detail = { server, ...(replaced ? { previousServer } : {}) };
  const who = session.claims.upn || session.claims.oid;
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
    console.warn('[postgres-connection] audit row not written:', e?.message || e);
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
