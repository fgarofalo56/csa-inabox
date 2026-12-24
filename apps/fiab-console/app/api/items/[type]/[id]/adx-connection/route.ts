/**
 * The databases on other Azure Data Explorer clusters that an item may query
 * with the Console identity. Loom's own cluster needs no record: a database
 * there follows the workspace that owns it.
 *
 * GET    → the recorded databases, and whether this caller may connect one.
 *          `?cluster=&database=` adds whether the item has a record for it.
 * POST   { cluster, database } → a tenant admin connects a database.
 * DELETE { cluster, database } → anyone who can edit the item disconnects one.
 */
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { emitAuditEvent } from '@/lib/admin/audit-stream';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { apiError, apiNotFound, apiOk, apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import {
  ADX_CONNECT_ADMIN_ONLY,
  adxTargetRecord,
  itemRecordsAdxTarget,
  readAdxBinding,
  recordsAdxTarget,
  saveAdxBinding,
} from '@/lib/azure/adx-target-record';
import { auditLogContainer } from '@/lib/azure/cosmos-client';
import { admitKustoCluster, isLoomKustoCluster } from '@/lib/azure/endpoint-host-policy';
import { contextlessDatabaseRefusal } from '@/lib/azure/kql-workspace-db';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { logSafeError } from '@/lib/util/log-safe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { type: string; id: string };

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

async function audit(
  session: SessionPayload, item: WorkspaceItem, action: 'adx-database.connect' | 'adx-database.disconnect', detail: { cluster: string; database: string },
): Promise<void> {
  const { oid, tid, upn } = session.claims;
  const tenantId = tid ?? oid;
  try {
    await (await auditLogContainer()).items.create({
      id: `audit-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
      itemId: item.id, itemType: item.itemType, workspaceId: item.workspaceId, tenantId,
      who: upn || oid, actorOid: oid, oid, at: new Date().toISOString(), kind: action, action, target: item.id, detail,
    });
  } catch (e) {
    console.warn('[adx-connection] audit row not written:', logSafeError(e));
  }
  emitAuditEvent({ actorOid: oid, actorUpn: upn || oid, action, targetType: item.itemType, targetId: item.id, tenantId, detail });
}

export const GET = withSession<Params>(async (req, { session, params }) => {
  const item = await loadOwnedItem(params.id, params.type, session.claims.oid, { session, allowReadRoles: true });
  if (!item) return apiNotFound();
  const q = new URL(req.url).searchParams;
  const cluster = text(q.get('cluster'));
  const allowed = !cluster || isLoomKustoCluster(cluster) || itemRecordsAdxTarget(item, cluster, text(q.get('database')));
  return apiOk({
    ...(cluster ? { allowed } : {}),
    connected: readAdxBinding(item),
    canConnect: isTenantAdmin(session),
    reason: ADX_CONNECT_ADMIN_ONLY.reason,
  });
});

export const POST = withSession<Params>(async (req, { session, params }) => {
  const item = await loadOwnedItem(params.id, params.type, session.claims.oid, { session });
  if (!item) return apiNotFound();
  const denied = requireTenantAdmin(session, ADX_CONNECT_ADMIN_ONLY);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  const cluster = text(body?.cluster);
  const database = text(body?.database);
  if (!cluster || !database) return apiError('cluster and database are required', 400);
  if (isLoomKustoCluster(cluster)) {
    return apiError("This is Loom's own cluster. Its databases are used through the KQL database or eventhouse item that owns them.", 400);
  }
  const refused = contextlessDatabaseRefusal(database);
  if (refused) return apiError(refused, 403);
  try {
    const record = adxTargetRecord(session, await admitKustoCluster(cluster), database);
    if (!record) return apiError(ADX_CONNECT_ADMIN_ONLY.reason, 403);
    await saveAdxBinding(item, (list) => [...list.filter((r) => !recordsAdxTarget(r, record.host, record.database)), record]);
    await audit(session, item, 'adx-database.connect', { cluster: record.host, database });
    return apiOk({ connected: record });
  } catch (e) {
    return ownStoreResponse(e) ?? apiServerError(e);
  }
});

export const DELETE = withSession<Params>(async (req, { session, params }) => {
  const item = await loadOwnedItem(params.id, params.type, session.claims.oid, { session });
  if (!item) return apiNotFound();
  const body = await req.json().catch(() => ({}));
  const cluster = text(body?.cluster);
  const database = text(body?.database);
  if (!itemRecordsAdxTarget(item, cluster, database)) return apiNotFound('That database is not connected to this item.');
  await saveAdxBinding(item, (list) => list.filter((r) => !recordsAdxTarget(r, cluster, database)));
  await audit(session, item, 'adx-database.disconnect', { cluster, database });
  return apiOk({ disconnected: 1 });
});
