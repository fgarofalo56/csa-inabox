/**
 * Who may write to the Purview catalog through Loom.
 *
 * Purview sees Loom's own account, so Loom applies the caller's rights: an
 * entry belongs to an item, a table or a database the caller can edit. A tenant
 * admin may write any entry. Reading the catalog needs a session only.
 */
import type { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin, type TenantAdminRefusal } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { itemOfRequest } from '@/lib/api/loom-item-header';
import { apiError } from '@/lib/api/respond';
import { isGovCloud } from '@/lib/azure/cloud-endpoints';
import { verifyRecordedPostgresServer } from '@/lib/azure/postgres-connection-record';
import { getAssetDetail } from '@/lib/azure/purview-client';
import { refuseItemSqlTarget } from '@/lib/azure/sql-connection-record';
import type { WorkspaceItem } from '@/lib/types/workspace';

export const SHORTCUT_ADMIN_ONLY: TenantAdminRefusal = {
  reason: 'Shortcuts in a Fabric lakehouse are changed with the account Loom has in Fabric, so only a tenant admin can add or remove one here.',
  remediation: 'Ask a tenant admin, or add the shortcut in Fabric with your own account.',
};
export const FABRIC_ENTRY_ADMIN_ONLY: TenantAdminRefusal = {
  reason: 'A Fabric item is read with the account Loom has in Fabric, so only a tenant admin can register one here.',
  remediation: 'Ask a tenant admin to register it.',
};
export const OTHER_WORKSPACE_ADMIN_ONLY: TenantAdminRefusal = {
  reason: 'This table is in another Databricks workspace than the one Loom items use, so only a tenant admin can register it.',
  remediation: 'Ask a tenant admin to register it.',
};
const DATABASE_ADMIN_ONLY: TenantAdminRefusal = {
  reason: 'This database is not connected to the item that is open, or you cannot edit that item, so only a tenant admin can register it.',
  remediation: 'Open a saved database item that you can edit and that is connected to this database, or ask a tenant admin.',
};

const DATABASE_ITEMS = {
  sql: new Set(['azure-sql-database', 'sql-database', 'azure-sql-server', 'azure-sql-managed-instance']),
  postgres: new Set(['azure-sql-database', 'sql-database', 'postgres-flexible-server']),
} as const;

/** The saved item the page is on, when `session` can edit it. */
async function editedItem(req: NextRequest, session: SessionPayload): Promise<WorkspaceItem | null> {
  const ref = itemOfRequest(req.headers);
  const access = ref?.id ? await resolveItemAccessByOid(session, ref.id, ref.type) : null;
  return access?.canWrite ? access.item : null;
}

/** The names under which Loom registers an item in Purview. */
function isEntryOf(item: WorkspaceItem, qualifiedName: unknown): boolean {
  const name = typeof qualifiedName === 'string' ? qualifiedName : '';
  return name === `loom://workspaces/${item.workspaceId}/items/${item.id}`
    || (name.startsWith('loom://') && name.split('/').slice(3).join('/') === `${item.workspaceId}/${item.itemType}/${item.id}`);
}

/**
 * A refusal, or null when `session` may add a glossary term, and link it to the
 * entry `entityGuid` when one is given. The entry must be the open item's own.
 */
export async function denyTerm(req: NextRequest, session: SessionPayload, entityGuid?: string): Promise<NextResponse | null> {
  if (!requireTenantAdmin(session)) return null;
  const item = await editedItem(req, session);
  if (!item) {
    return requireTenantAdmin(session, {
      reason: 'The business glossary is shared, so a term is added by a tenant admin, or from a saved item by someone who can edit it.',
      remediation: 'Open an item that you can edit and add the term there, or ask a tenant admin.',
    });
  }
  if (!entityGuid) return null;
  const entry = (await getAssetDetail(entityGuid))?.entity;
  if (isEntryOf(item, entry?.attributes?.qualifiedName)) return null;
  return requireTenantAdmin(session, {
    reason: 'This Purview entry is not the one Loom made for the item that is open, so only a tenant admin can link a term to it.',
    remediation: 'Link the term from the item that the entry belongs to, or ask a tenant admin.',
  });
}

/** A refusal, or null when `session` may register this database: one the open item is connected to. */
export async function denyDatabaseEntry(
  req: NextRequest, session: SessionPayload, postgres: boolean, host: string, database: string | undefined,
): Promise<NextResponse | null> {
  if (!requireTenantAdmin(session)) return null;
  const item = await editedItem(req, session);
  if (!item || !DATABASE_ITEMS[postgres ? 'postgres' : 'sql'].has(item.itemType)) return requireTenantAdmin(session, DATABASE_ADMIN_ONLY);
  if (postgres) {
    const suffix = isGovCloud() ? '.postgres.database.usgovcloudapi.net' : '.postgres.database.azure.com';
    const name = host.toLowerCase().endsWith(suffix) ? host.slice(0, -suffix.length) : '';
    if (!name || name.includes('.')) return requireTenantAdmin(session, DATABASE_ADMIN_ONLY);
    const known = await verifyRecordedPostgresServer(item, name);
    return known.ok ? null : apiError(known.error, known.status, { code: known.code });
  }
  const refused = await refuseItemSqlTarget(item, host, database);
  return refused ? apiError(refused.error, refused.status, { code: refused.code }) : null;
}
