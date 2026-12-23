/**
 * Which PostgreSQL servers an item may use.
 *
 * The Console connects with its own identity, so an item uses a server only
 * when the item provisioned it or a tenant admin connected it. That is recorded
 * in `state.postgresBinding`, a server-owned key: request bodies cannot set it
 * and a new item starts without it. `state.connection` alone selects a server
 * and permits nothing.
 *
 * A record names one server, not one name: it holds the ARM id and something
 * that identifies that creation, and both are checked against ARM at use. A
 * provisioned server carries a tag set by its create; a connected one is
 * matched on `systemData.createdAt`. A server is not recorded without that
 * date, and a record or an ARM answer without it does not match.
 */
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { updateItemState } from '@/lib/azure/item-state-update';
import { getServer, PostgresError, type PostgresFlexServer } from '@/lib/azure/postgres-flex-client';
import type { WorkspaceItem } from '@/lib/types/workspace';

/** Tag a provision sets on the new server; its value is in the item's record. */
export const PROVISION_TAG = 'loom-provision-id';

/** How long a new provision may be missing from ARM before its record goes. */
export const PROVISION_GRACE_MS = 30 * 60 * 1000;

export interface ProvisionedServer { id: string; name: string; provisionId: string; at: string }
export interface ConnectedServer {
  /** Exactly as the item's connection names it. */
  server: string;
  id: string;
  /** ARM's `systemData.createdAt`. */
  createdAt: string;
  setBy: string;
  setByOid: string;
  at: string;
}
export interface PostgresBinding {
  provisioned?: ProvisionedServer[];
  connected?: ConnectedServer;
}

export const POSTGRES_CONNECT_ADMIN_ONLY = {
  reason:
    'Connecting an existing PostgreSQL server needs a tenant admin. Editors can use a server ' +
    'this item provisioned, or the one a tenant admin connected to it.',
};

export function readPostgresBinding(item: Pick<WorkspaceItem, 'state'>): PostgresBinding {
  const raw = (item.state as { postgresBinding?: unknown } | undefined)?.postgresBinding;
  return raw && typeof raw === 'object' ? (raw as PostgresBinding) : {};
}

/** Change the record on the item as it is stored now, updating `item` too. The caller has authorized the item. */
export async function savePostgresBinding(
  item: WorkspaceItem, change: (binding: PostgresBinding) => PostgresBinding,
): Promise<void> {
  const next = await updateItemState(item, (state) => ({ ...state, postgresBinding: change(readPostgresBinding({ state })) }));
  item.state = next.state;
}

/** ARM's creation date of a server; throws when the answer has none. */
export function creationDate(server: Pick<PostgresFlexServer, 'name' | 'createdAt'>): string {
  if (server.createdAt) return server.createdAt;
  throw new PostgresError(`Azure returned no creation date for PostgreSQL server '${server.name}', so it cannot be identified. Try again later.`, 502);
}

const key = (ref: unknown) => (typeof ref === 'string' ? ref.trim().toLowerCase() : '');

export type RecordedServer =
  | { ok: true; id: string }
  | { ok: false; status: number; code: string; error: string };

const NOT_RECORDED: RecordedServer = {
  ok: false, status: 403, code: 'admin_only', error: POSTGRES_CONNECT_ADMIN_ONLY.reason,
};

/** 'same' when ARM holds the recorded server, 'other' or 'absent' when it does not. */
async function compare(
  id: string, matches: (s: PostgresFlexServer) => boolean,
): Promise<'same' | 'other' | 'absent'> {
  try {
    const server = await getServer(id);
    if (server.state === 'Dropping') return 'absent';
    return matches(server) ? 'same' : 'other';
  } catch (e: any) {
    if (e?.status === 404) return 'absent';
    throw e;
  }
}

/** Is `server` still the connected one? 'none' when the record names another server, or there is no record. */
export async function checkConnectedServer(
  connected: ConnectedServer | undefined, server: string,
): Promise<'same' | 'other' | 'absent' | 'none'> {
  const want = key(server);
  if (!want || !connected?.id || (key(connected.server) !== want && key(connected.id) !== want)) return 'none';
  return compare(connected.id, (s) => !!connected.createdAt && creationDate(s) === connected.createdAt);
}

/**
 * The ARM id of the recorded server that `server` names, checked against ARM. A
 * record whose server is gone or has been created again is dropped.
 */
export async function verifyRecordedPostgresServer(item: WorkspaceItem, server: string): Promise<RecordedServer> {
  const want = key(server);
  if (!want) return NOT_RECORDED;
  const { connected, provisioned } = readPostgresBinding(item);
  try {
    const found = await checkConnectedServer(connected, server);
    if (connected && found !== 'none') {
      if (found === 'same') return { ok: true, id: connected.id };
      await savePostgresBinding(item, (b) => (
        b.connected?.id === connected.id && b.connected.at === connected.at ? { ...b, connected: undefined } : b));
    }
    const list = Array.isArray(provisioned) ? provisioned : [];
    const entry = [...list].reverse().find((p) => key(p?.name) === want || key(p?.id) === want);
    if (entry?.id) {
      const found = await compare(entry.id, (s) => !!entry.provisionId && s.tags?.[PROVISION_TAG] === entry.provisionId);
      if (found === 'same') return { ok: true, id: entry.id };
      const stillCreating = found === 'absent' && Date.now() - Date.parse(entry.at) < PROVISION_GRACE_MS;
      if (!stillCreating) {
        await savePostgresBinding(item, (b) => ({
          ...b, provisioned: (b.provisioned || []).filter((p) => p.provisionId !== entry.provisionId || p.id !== entry.id),
        }));
      }
    }
  } catch (e: any) {
    return {
      ok: false, status: 502, code: 'server_lookup_failed',
      error: `Could not check the recorded PostgreSQL server: ${e?.message || String(e)}`,
    };
  }
  return NOT_RECORDED;
}

/** The same check for a run that holds only the item's id. An item that cannot be read has no record. */
export async function verifyRecordedPostgresServerById(
  itemId: string, workspaceId: string, server: string,
): Promise<RecordedServer> {
  let item: WorkspaceItem | undefined;
  try {
    item = (await (await itemsContainer()).item(itemId, workspaceId).read<WorkspaceItem>()).resource;
  } catch (e: any) {
    if (e?.code !== 404) throw e;
  }
  return item ? verifyRecordedPostgresServer(item, server) : NOT_RECORDED;
}
