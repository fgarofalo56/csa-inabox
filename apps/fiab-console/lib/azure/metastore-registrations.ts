/**
 * Databricks workspaces a tenant admin registered (Catalog > Metastores).
 *
 * A registration is used only when it carries `adminRecord`, which the register
 * route writes from the admin's session. Rows are kept per Entra tenant. A row
 * without a record, or whose record names another host or tenant, is shown in
 * the list and not used; a tenant admin registers the workspace once to use it.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { sameTenantConfirmed } from '@/lib/auth/tenant-boundary';
import type { MetastoreRegistration } from './cosmos-client';

export interface MetastoreAdminRecord {
  /** The workspace host the admin registered. */
  host: string;
  /** The Entra tenant the admin signed in to. */
  tid: string;
  setBy: string;
  setByOid: string;
  at: string;
}

export function metastoreAdminRecord(session: SessionPayload, host: string): MetastoreAdminRecord {
  const { oid, tid, upn } = session.claims;
  return { host, tid: tid || oid, setBy: upn || oid, setByOid: oid, at: new Date().toISOString() };
}

/** May Loom connect to this row's workspace for a caller in `tenantId`? */
export function isAdminRegistration(
  row: Pick<MetastoreRegistration, 'workspaceUrl' | 'tenantId' | 'adminRecord'> | null | undefined,
  tenantId: string,
): boolean {
  const rec = row?.adminRecord;
  return !!rec && sameTenantConfirmed(tenantId, row.tenantId) && sameTenantConfirmed(tenantId, rec.tid)
    && rec.host === row.workspaceUrl;
}

/** The workspace hosts registered for one tenant. Throws when the store cannot be read. */
export async function adminRegisteredHosts(tenantId: string): Promise<string[]> {
  if (!tenantId) return [];
  const { metastoreRegistrationsContainer } = await import('./cosmos-client');
  const c = await metastoreRegistrationsContainer();
  const { resources } = await c.items
    .query<MetastoreRegistration>(
      {
        query: 'SELECT c.workspaceUrl, c.tenantId, c.adminRecord FROM c WHERE c.tenantId = @t AND IS_DEFINED(c.adminRecord)',
        parameters: [{ name: '@t', value: tenantId }],
      },
      { partitionKey: tenantId },
    )
    .fetchAll();
  return resources.filter((r) => isAdminRegistration(r, tenantId)).map((r) => r.workspaceUrl);
}
