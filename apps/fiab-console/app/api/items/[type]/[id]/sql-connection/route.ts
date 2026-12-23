/**
 * The SQL databases, or with `family: 'postgres'` the PostgreSQL server, an
 * item may use with the Console identity.
 *
 * GET    → the recorded databases, and whether this caller may connect one.
 *          `?server=&database=` adds whether the item may use that target.
 * POST   { server, database? } → a tenant admin connects a database.
 * DELETE { server, database? } → anyone who can edit the item disconnects one.
 */
import { withSession } from '@/lib/api/route-toolkit';
import { apiError, apiNotFound, apiOk, apiServerError } from '@/lib/api/respond';
import { sqlPolicyResponse } from '@/lib/api/sql-refusal';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { findDatabaseIdentity } from '@/lib/azure/sql-database-identity';
import { admitSqlHost, sqlHostKey } from '@/lib/azure/sql-host-policy';
import {
  SQL_CONNECT_ADMIN_ONLY,
  isSameTarget,
  readSqlBinding,
  refuseItemSqlTarget,
  saveSqlBinding,
  sqlTargetRecord,
  withTarget,
} from '@/lib/azure/sql-connection-record';
import {
  POSTGRES_CONNECT_ADMIN_ONLY,
  readPostgresBinding,
  savePostgresBinding,
  verifyRecordedPostgresServer,
} from '@/lib/azure/postgres-connection-record';
import { PostgresError } from '@/lib/azure/postgres-flex-client';
import { recordPostgresServer } from '@/lib/azure/postgres-server-connect';
import { auditPostgresConnection } from '@/lib/azure/postgres-connection-audit';
import { auditSqlConnection } from '@/lib/azure/sql-connection-audit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { type: string; id: string };

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export const GET = withSession<Params>(async (req, { session, params }) => {
  const item = await loadOwnedItem(params.id, params.type, session.claims.oid, { session, allowReadRoles: true });
  if (!item) return apiNotFound();
  const q = new URL(req.url).searchParams;
  const server = text(q.get('server'));
  if (q.get('family') === 'postgres') {
    const recorded = server ? await verifyRecordedPostgresServer(item, server) : null;
    return apiOk({
      ...(recorded ? { allowed: recorded.ok, message: recorded.ok ? undefined : recorded.error } : {}),
      connected: readPostgresBinding(item).connected ?? null,
      canConnect: isTenantAdmin(session),
      reason: POSTGRES_CONNECT_ADMIN_ONLY.reason,
    });
  }
  const { connected = [], provisioned = [] } = readSqlBinding(item);
  const refusal = server ? await refuseItemSqlTarget(item, server, text(q.get('database')) || undefined) : null;
  return apiOk({
    ...(server ? { allowed: !refusal, message: refusal?.error } : {}),
    connected,
    provisioned,
    canConnect: isTenantAdmin(session) && refusal?.code !== 'platform_database',
    reason: SQL_CONNECT_ADMIN_ONLY.reason,
  });
});

export const POST = withSession<Params>(async (req, { session, params }) => {
  const item = await loadOwnedItem(params.id, params.type, session.claims.oid, { session });
  if (!item) return apiNotFound();
  const body = await req.json().catch(() => ({}));
  const postgres = body?.family === 'postgres';
  const denied = requireTenantAdmin(session, postgres ? POSTGRES_CONNECT_ADMIN_ONLY : SQL_CONNECT_ADMIN_ONLY);
  if (denied) return denied;
  const server = text(body?.server);
  const database = text(body?.database) || undefined;
  if (!server) return apiError('server is required', 400);
  if (postgres) {
    try {
      const connected = await recordPostgresServer(session.claims, server);
      const previous = readPostgresBinding(item).connected?.server ?? '';
      await savePostgresBinding(item, (b) => ({ ...b, connected }));
      await auditPostgresConnection(session, item, previous, connected.server);
      return apiOk({ connected });
    } catch (e) {
      return e instanceof PostgresError ? apiError(e.message, e.status) : apiServerError(e);
    }
  }
  try {
    const host = await admitSqlHost(server, { database: database ?? 'unspecified' });
    let identity = {};
    try {
      if (database) identity = await findDatabaseIdentity(sqlHostKey(host), database);
    } catch (e: any) {
      return e?.status === 404
        ? apiError(`Azure does not list a database named '${database}' on ${host}.`, 404, { code: 'database_not_found' })
        : apiError(`Could not read the database from Azure Resource Manager: ${e?.message || String(e)}`, 502, { code: 'server_lookup_failed' });
    }
    const target = sqlTargetRecord(host, database, session.claims, identity);
    await saveSqlBinding(item, (b) => ({ ...b, connected: withTarget(b.connected, target) }));
    await auditSqlConnection(session, item, 'sql-database.connect', target);
    return apiOk({ connected: target });
  } catch (e) {
    return sqlPolicyResponse(e) ?? apiServerError(e);
  }
});

export const DELETE = withSession<Params>(async (req, { session, params }) => {
  const item = await loadOwnedItem(params.id, params.type, session.claims.oid, { session });
  if (!item) return apiNotFound();
  const body = await req.json().catch(() => ({}));
  if (body?.family === 'postgres') {
    const { connected } = readPostgresBinding(item);
    if (!connected || connected.server !== text(body?.server).toLowerCase()) {
      return apiNotFound('That server is not connected to this item.');
    }
    await savePostgresBinding(item, (b) => (b.connected?.id === connected.id ? { ...b, connected: undefined } : b));
    await auditPostgresConnection(session, item, connected.server, '');
    return apiOk({ disconnected: 1 });
  }
  const host = sqlHostKey(text(body?.server));
  const database = text(body?.database) || undefined;
  const removed = (readSqlBinding(item).connected ?? []).filter((r) => isSameTarget(r, host, database));
  if (!removed.length) return apiNotFound('That database is not connected to this item.');
  await saveSqlBinding(item, (b) => ({
    ...b,
    connected: (b.connected ?? []).filter((r) => !isSameTarget(r, host, database)),
  }));
  await auditSqlConnection(session, item, 'sql-database.disconnect', removed[0]);
  return apiOk({ disconnected: removed.length });
});
