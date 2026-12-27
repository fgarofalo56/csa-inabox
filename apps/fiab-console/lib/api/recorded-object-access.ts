/** Access to a shared object through the item that Loom recorded as its creator. */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { apiError } from '@/lib/api/respond';
import { createdBy, forgetObject, itemsRecording, itemsRecordingAny, itemsRecordingUnder, NameInUseError, ObjectBusyError, recordCreatedObject, type OwnerItem } from '@/lib/azure/created-objects';
import { withObjectClaim } from '@/lib/azure/object-claims';
import type { WorkspaceItem } from '@/lib/types/workspace';

/** True when `session` can read (or write) one of `items`. */
export async function canUseAnItem(session: SessionPayload, items: readonly WorkspaceItem[], mode: 'read' | 'write'): Promise<boolean> {
  for (const item of items) {
    const access = await resolveItemAccessByOid(session, item.id, item.itemType);
    if (access && (mode === 'read' || access.canWrite)) return true;
  }
  return false;
}

/** True when `session` can read (or write) an item that records creating `ref`. */
export async function mayUseRecordedObject(session: SessionPayload, ref: string, mode: 'read' | 'write'): Promise<boolean> {
  return canUseAnItem(session, await itemsRecording(ref), mode);
}

/** The item of this type that records `ref`, when `session` can open it. */
export async function readableRecorder(session: SessionPayload, ref: string, itemType: string): Promise<WorkspaceItem | null> {
  for (const item of await itemsRecording(ref)) {
    if (item.itemType === itemType && await canUseAnItem(session, [item], 'read')) return item;
  }
  return null;
}

/** Everything that the items recording one of `refs` created, for the items `session` can open. */
export async function readableRecords(session: SessionPayload, refs: readonly string[]): Promise<Set<string>> {
  const open = new Set<string>();
  for (const item of await itemsRecordingAny(refs)) {
    if (await canUseAnItem(session, [item], 'read')) for (const ref of createdBy(item)) open.add(ref);
  }
  return open;
}

/** The recorded references that start with `prefix`, of the items `session` can open. */
export async function readableRecordsUnder(session: SessionPayload, prefix: string): Promise<Set<string>> {
  const open = new Set<string>();
  for (const item of await itemsRecordingUnder(prefix)) {
    if (await canUseAnItem(session, [item], 'read')) for (const ref of createdBy(item)) if (ref.startsWith(prefix)) open.add(ref);
  }
  return open;
}

/** An editor of an item that records `ref`, or the Scale role (which tenant admins hold). */
const mayManage = async (session: SessionPayload, ref: string): Promise<boolean> =>
  (await mayUseRecordedObject(session, ref, 'write')) || !(await denyIfNoDlzAccess(session, 'scaling'));

/** A refusal, or null when `session` may change or run the object. `what` names its kind in the message. */
export async function denyUnlessOwnOrScale(session: SessionPayload, ref: string, what: string, name: string): Promise<NextResponse | null> {
  if (await mayManage(session, ref)) return null;
  return requireTenantAdmin(session, {
    reason: `Loom has no record that an item you can edit created the ${what} "${name}", so only a tenant admin or someone with the Scale role can use it here.`,
    remediation: `Ask for edit access to the item that created the ${what}, or ask a tenant admin.`,
  });
}

const recordIfUnowned = async (item: OwnerItem, ref: string): Promise<void> => {
  if (!(await itemsRecording(ref)).length) await recordCreatedObject(item, ref);
};

/**
 * Record `ref` on `item` when no item records it. For a caller who was allowed
 * to change the object. False when another request holds the object, so nothing
 * was recorded.
 */
export async function adoptUnowned(item: OwnerItem, ref: string): Promise<boolean> {
  return !(await withObjectClaim(ref, async (held) => { await held(); await recordIfUnowned(item, ref); })).busy;
}

/** Databricks answers a name in use with 400 and this code, the others with 409. */
const nameConflict = (e: unknown): boolean =>
  (e as { status?: number })?.status === 409 || /RESOURCE_ALREADY_EXISTS|already exists/i.test(String((e as Error)?.message ?? e));

/**
 * Create the object for `item` and record it there. The Azure call would also
 * update an existing one, so a name in use is refused unless `session` may
 * change that object. `exists` looks the name up; when that fails, nothing is
 * created. Two requests for one name do not overlap: the second is refused.
 * Without an item, a new object stays unowned.
 */
export async function createForItem<T>(
  session: SessionPayload, item: OwnerItem | null, ref: string, what: string, name: string,
  exists: () => Promise<boolean>, create: () => Promise<T>,
): Promise<T> {
  const claimed = await withObjectClaim(ref, async (held) => {
    const taken = await exists();
    if (taken && !(await mayManage(session, ref))) throw new NameInUseError(what, name);
    await held();
    try {
      const made = await create();
      if (item) await (taken ? recordIfUnowned(item, ref) : recordCreatedObject(item, ref));
      return made;
    } catch (e) {
      // A create in two steps can fail after the first: the object is still this item's. Not after a
      // conflict: then someone else created it since the lookup.
      if (item && !taken && !nameConflict(e) && (await exists().catch(() => false))) await recordIfUnowned(item, ref);
      throw e;
    }
  });
  if (claimed.busy) throw new ObjectBusyError(what, name);
  return claimed.value;
}

/**
 * Check, delete and drop the records of an object while no other request creates
 * or deletes one of that name, so a record made meanwhile is not dropped.
 * Returns the refusal, or null when it was deleted.
 */
export async function deleteRecorded(
  ref: string, what: string, name: string, check: () => Promise<NextResponse | null>, remove: () => Promise<unknown>,
): Promise<NextResponse | null> {
  const claimed = await withObjectClaim(ref, async (held) => {
    const denied = await check();
    if (denied) return denied;
    await held();
    await remove();
    await forgetObject(ref);
    return null;
  });
  return claimed.busy ? apiError(new ObjectBusyError(what, name).message, 409, { code: 'object_busy' }) : claimed.value;
}
