/**
 * A tenant admin's permission to use one database on one Azure Data Explorer
 * cluster with the Console's own identity. Written by the server from the
 * admin's session, never from a request body.
 *
 * It is kept in one of two places. On an item (`state.adxBinding`, a
 * server-owned key) it covers everyone who can use the item, and its scheduled
 * runs. On a stored connection (`adxTarget`) it covers that connection, which
 * only the person who saved it can load.
 */
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { endpointHost } from './endpoint-host-policy';
import { updateItemState } from './item-state-update';

export interface AdxTargetRecord {
  host: string;
  database: string;
  setBy: string;
  setByOid: string;
  at: string;
}

/** The record for this save, or undefined when the signed-in user is not a tenant admin. */
export function adxTargetRecord(session: SessionPayload, host?: string, database?: string): AdxTargetRecord | undefined {
  const h = endpointHost(host);
  const db = (database || '').trim();
  if (!h || !db || !isTenantAdmin(session)) return undefined;
  const { oid, upn } = session.claims;
  return { host: h, database: db, setBy: upn || oid, setByOid: oid, at: new Date().toISOString() };
}

/** Does the record name exactly this cluster and database? */
export function recordsAdxTarget(record: AdxTargetRecord | undefined, host?: string, database?: string): boolean {
  const h = endpointHost(host);
  return !!h && !!record && record.host === h && record.database === (database || '').trim();
}

export const ADX_CONNECT_ADMIN_ONLY = {
  reason:
    'Connecting a database on another Azure Data Explorer cluster needs a tenant admin, because Loom signs in '
    + 'to it with its own identity.',
};

/** The databases on other clusters that a tenant admin connected to the item. */
export function readAdxBinding(item: Pick<WorkspaceItem, 'state'> | null | undefined): AdxTargetRecord[] {
  const list = (item?.state as { adxBinding?: { connected?: unknown } } | undefined)?.adxBinding?.connected;
  return Array.isArray(list) ? (list as AdxTargetRecord[]).filter((r) => !!r && typeof r === 'object') : [];
}

/** Did a tenant admin connect exactly this cluster and database to the item? */
export function itemRecordsAdxTarget(
  item: Pick<WorkspaceItem, 'state'> | null | undefined, host?: string, database?: string,
): boolean {
  return readAdxBinding(item).some((r) => recordsAdxTarget(r, host, database));
}

/** Change the item's records on its stored copy. The caller has authorized the item. */
export async function saveAdxBinding(
  item: Pick<WorkspaceItem, 'id' | 'workspaceId' | 'state'>, change: (connected: AdxTargetRecord[]) => AdxTargetRecord[],
): Promise<void> {
  const next = await updateItemState(item, (state) => ({ ...state, adxBinding: { connected: change(readAdxBinding({ state })) } }));
  item.state = next.state;
}
