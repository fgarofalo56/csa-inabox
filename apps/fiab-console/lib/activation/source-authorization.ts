/**
 * Who authorized an activation sync to send its source to its destination.
 *
 * The Console reads the source table with its own identity, so a sync needs a
 * person who can read it (`admitStorageRead`). That person saved the sync or
 * bound its trigger, and is recorded in `state.sourceAuthorization`, which only
 * the server writes. The record names the item and a hash of the source,
 * destination, field mapping and key column. A different configuration, however
 * it was written, has no record until someone who can read the source saves it.
 *
 * Every run needs the record. A run started by a signed-in user is then checked
 * for that user, and a scheduled or data-change run for the recorded person,
 * whose access is read again each time.
 *
 * The record holds no group list. Workspace roles held through a group are
 * looked up in Microsoft Entra ID at run time; a tenant-admin role or an item
 * share held only through a group does not count for these runs.
 */
import { createHash } from 'node:crypto';
import { admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';
import type { SessionPayload } from '@/lib/auth/session';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { updateItemState } from '@/lib/azure/item-state-update';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { coerceSpec } from './types';

export interface SourcePath { container: string; path: string }

export interface SourceAuthorization extends SourcePath {
  itemId: string;
  /** {@link configHash} of what was authorized. */
  config: string;
  oid: string;
  tid?: string;
  upn?: string;
  at: string;
}

type Item = Pick<WorkspaceItem, 'id' | 'state'>;

/** The same text for the same value, whatever the order of its keys. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== 'object') return v;
  return Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)]);
}

/**
 * Hash of what decides which rows are read, what is sent, and where: the source
 * table, the whole destination, the mapping and the key column. The mode, the
 * run history and the watermark are left out.
 */
export function configHash(state: unknown): string {
  const { source, destination, mapping, keyColumn } = coerceSpec(state);
  const table = source ? [source.container, trimmed(source.path)] : null;
  return createHash('sha256').update(JSON.stringify(canonical([table, destination ?? null, mapping, keyColumn ?? null]))).digest('hex');
}

function readRecord(item: Pick<Item, 'state'>): SourceAuthorization | null {
  const r = (item.state as { sourceAuthorization?: unknown } | undefined)?.sourceAuthorization;
  return r && typeof r === 'object' && typeof (r as SourceAuthorization).oid === 'string' ? (r as SourceAuthorization) : null;
}

async function admit(source: SourcePath, session: SessionPayload): Promise<SourcePath> {
  const { container, path } = await admitStorageRead(`${source.container}/${source.path}`, session);
  return { container, path };
}

/**
 * Check the source of `state` for the signed-in user and return the record for
 * that configuration, or throw {@link EndpointRefusedError}.
 */
export async function authorizeActivation(
  session: SessionPayload, item: { id: string }, state: unknown,
): Promise<SourceAuthorization | undefined> {
  const { source } = coerceSpec(state);
  if (!source) return undefined;
  const { oid, tid, upn } = session.claims;
  return {
    ...(await admit(source, session)), itemId: item.id, config: configHash(state), oid, ...(tid ? { tid } : {}), ...(upn ? { upn } : {}),
    at: new Date().toISOString(),
  };
}

const covers = (rec: SourceAuthorization | null, item: { id: string }, state: unknown): rec is SourceAuthorization =>
  !!rec && rec.itemId === item.id && rec.config === configHash(state);

/** The path as `admitStorageRead` returns it: no empty segments. */
const trimmed = (path: string): string => path.split('/').filter(Boolean).join('/');

/**
 * For a save: the record to store, or undefined when there is nothing new to
 * record. Any change to what the record covers needs the caller's own access to
 * the source. An unchanged configuration is kept, with its record if it has one.
 */
export async function authorizeSave(
  session: SessionPayload, item: Item, state: unknown,
): Promise<SourceAuthorization | undefined> {
  if (covers(readRecord(item), item, state)) return undefined;
  try {
    return await authorizeActivation(session, item, state);
  } catch (e) {
    if (e instanceof EndpointRefusedError && configHash(item.state) === configHash(state)) return undefined;
    throw e;
  }
}

/** Store the record on the item as it is now. */
export async function saveSourceAuthorization(
  item: Pick<WorkspaceItem, 'id' | 'workspaceId' | 'state'>, authorization: SourceAuthorization,
): Promise<void> {
  const next = await updateItemState(item, (state) => ({ ...state, sourceAuthorization: authorization }));
  item.state = next.state;
}

/**
 * Check the source before a run and return its checked container and path.
 * `user` is the signed-in user, or null for a scheduled or data-change run.
 */
export async function admitActivationSource(
  item: Item, source: SourcePath, user: SessionPayload | null,
): Promise<SourcePath> {
  const rec = readRecord(item);
  if (!covers(rec, item, item.state)) {
    throw new EndpointRefusedError(
      'Nobody who can read the source has saved this sync with its current source, destination and mapping, so the run did not start. '
        + 'Someone who can open the source lakehouse needs to open the sync, check where it sends rows, and save it.',
    );
  }
  if (user) return admit(source, user);
  const who = rec.upn || rec.oid;
  try {
    return await admit(source, {
      claims: { oid: rec.oid, upn: who, name: who, ...(rec.tid ? { tid: rec.tid } : {}) },
      exp: Math.floor(Date.now() / 1000) + 300,
    } as SessionPayload);
  } catch (e) {
    if (!(e instanceof EndpointRefusedError) || e.status !== 403) throw e;
    throw new EndpointRefusedError(
      `Loom could not confirm that ${who}, who authorized this source, can still read it, so the scheduled run did not start. `
        + 'Someone with a direct role on the source lakehouse needs to open the sync, press Bind data-change trigger, and retry.',
    );
  }
}
