/**
 * Who may change, send to or read an event hub, queue or topic of the
 * deployment's shared namespaces, in one place.
 *
 * An entity belongs to the item that Loom recorded as its creator
 * (`lib/azure/created-objects`). Write access to that item allows changes and
 * sends; read access allows peeking. Every other entity, including the hub a
 * workspace's eventstreams share, needs a tenant admin.
 */
import { NextResponse, type NextRequest } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { pageItemAccess } from '@/lib/api/page-item-access';
import { mayUseRecordedObject } from '@/lib/api/recorded-object-access';
import { isSharedWorkspaceHubName } from '@/lib/azure/backing-name';
import { forgetObject, itemMayUseHub, objectRef, recordCreatedObject, type OwnerItem } from '@/lib/azure/created-objects';
import type { AsaOutputCreateSpec } from '@/lib/azure/stream-analytics-client';

/** Queues and topics share one set of names, so they are one kind. */
export type EntityKind = 'hub' | 'bus';

const MESSAGING_ITEM_TYPES: ReadonlySet<string> = new Set([
  'event-hubs-namespace', 'service-bus-namespace', 'eventstream', 'activator',
]);

const KIND_LABEL: Record<EntityKind, string> = { hub: 'event hub', bus: 'queue or topic' };

/** For settings of the whole namespace, its SAS policies and keys, and Capture, which writes to shared storage. */
export const NAMESPACE_ADMIN_ONLY = {
  reason: 'SAS policies and keys, networking, private endpoints, geo-disaster recovery, schema groups and Capture use the shared namespace or storage, so they are restricted to tenant admins.',
  remediation: 'Ask a tenant admin to do this.',
};
/** Event types and topics are read by every workspace. */
export const BUSINESS_EVENTS_ADMIN_ONLY = {
  reason: 'Business event types and topics are shared by the whole deployment, so only a tenant admin can add or delete them.',
  remediation: 'Ask a tenant admin to do this.',
};
const CREATE_NEEDS_ITEM = {
  reason: 'Creating an event hub, queue or topic needs edit access to the item you are working in.',
  remediation: 'Open a saved item you can edit and try again, or ask a tenant admin.',
};

/** Null for a tenant admin and for access to an item that records creating the entity. */
async function denyRecordedEntity(
  session: SessionPayload, kind: EntityKind, name: string, mode: 'read' | 'write' | 'addReader', namespace?: string,
): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  if (await mayUseRecordedObject(session, objectRef(kind, name, namespace), mode === 'read' ? 'read' : 'write')) return null;
  const need = mode === 'read' ? 'open' : 'edit';
  return requireTenantAdmin(session, {
    reason: `Loom has no record that an item you can ${need} created the ${KIND_LABEL[kind]} "${name}", so only a tenant admin can use it here.`,
    remediation: `Ask for ${mode === 'read' ? 'access' : 'edit access'} to the item that created the ${KIND_LABEL[kind]}, or ask a tenant admin.`,
  });
}

/**
 * A refusal, or null when `session` may use the entity. `read` peeks; `write`
 * changes, deletes or sends; `addReader` adds a consumer group, which an
 * eventstream may also do on the hub it streams through.
 */
export async function denyEntityAccess(
  req: NextRequest, session: SessionPayload, kind: EntityKind, name: string, mode: 'read' | 'write' | 'addReader',
): Promise<NextResponse | null> {
  const denied = await denyRecordedEntity(session, kind, name, mode);
  if (denied && mode === 'addReader' && kind === 'hub') {
    const access = await pageItemAccess(req, session, MESSAGING_ITEM_TYPES);
    if (access?.canWrite && access.item.itemType === 'eventstream'
      && await itemMayUseHub(access.item, name)) return null;
  }
  return denied;
}

/**
 * The same rule for a hub an item names in its own configuration. `item` may
 * also use the hub it streams through. The caller has already checked
 * `session`'s access to `item`.
 */
export async function denyItemHub(
  session: SessionPayload, item: OwnerItem, hub: string, mode: 'read' | 'write', namespace?: string,
): Promise<NextResponse | null> {
  return await itemMayUseHub(item, hub, namespace) ? null : denyRecordedEntity(session, 'hub', hub, mode, namespace);
}

/** The mirrored database whose change feed an eventstream reads: read access to it, in the workspace named. */
export async function denyMirrorSource(session: SessionPayload, mirrorId: string, mirrorWorkspaceId: string): Promise<NextResponse | null> {
  const access = await resolveItemAccessByOid(session, mirrorId, 'mirrored-database');
  if (access?.item.workspaceId === mirrorWorkspaceId) return null;
  return NextResponse.json({
    ok: false,
    error: 'The mirrored database selected on this source was not found, or you do not have access to it. Select one you can open, or ask its owner for access.',
  }, { status: 403 });
}

/** `denyItemHub` for the event hubs a Stream Analytics job would write to with the deployment's own identity. */
export async function denySinkHubs(
  session: SessionPayload, item: OwnerItem, outputs: readonly AsaOutputCreateSpec[],
): Promise<NextResponse | null> {
  for (const o of outputs) {
    if (o.datasourceType !== 'Microsoft.EventHub/EventHub' || o.sharedAccessPolicyKey) continue;
    const denied = await denyItemHub(session, item, o.eventHubName ?? '', 'write', o.namespace?.split('.')[0]);
    if (denied) return denied;
  }
  return null;
}

/**
 * Create an entity for the item the request names and record it there. The
 * Azure create call also updates an existing entity, so a name already in use
 * is refused with a 409 unless the caller is a tenant admin. `exists` looks the
 * name up; when that fails, nothing is created.
 */
export async function createEntityForItem<T>(
  req: NextRequest, session: SessionPayload, kind: EntityKind, name: string,
  exists: () => Promise<boolean>, create: () => Promise<T>,
): Promise<{ created: T } | { denied: NextResponse }> {
  const admin = isTenantAdmin(session);
  const access = await pageItemAccess(req, session, MESSAGING_ITEM_TYPES);
  if (!admin && !access?.canWrite) return { denied: requireTenantAdmin(session, CREATE_NEEDS_ITEM)! };
  if (kind === 'hub' && !admin && isSharedWorkspaceHubName(name)) {
    return { denied: NextResponse.json({ ok: false, error: 'Event hub names that start with "loom-ws-" are reserved for the hub a workspace shares. Choose another name.' }, { status: 400 }) };
  }
  const taken = await exists();
  if (taken && !admin) {
    return {
      denied: NextResponse.json({
        ok: false,
        code: 'already_exists',
        error: `A ${KIND_LABEL[kind]} named "${name}" already exists in the shared namespace. Choose another name.`,
      }, { status: 409 }),
    };
  }
  const created = await create();
  // A record left by an entity that was deleted outside Loom does not cover a tenant admin's new one.
  if (!taken && access?.canWrite) await recordCreatedObject(access.item, objectRef(kind, name));
  else if (!taken) await forgetObject(objectRef(kind, name));
  return { created };
}

/** Delete an entity, then drop its records. */
export async function deleteEntityAndRecord(kind: EntityKind, name: string, remove: () => Promise<void>): Promise<void> {
  await remove();
  await forgetObject(objectRef(kind, name));
}
