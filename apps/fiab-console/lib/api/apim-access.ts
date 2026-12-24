/**
 * The access rule of the routes that change APIs and products on the shared API
 * Management service, in one place.
 *
 * An API or product whose name is the id of a Loom item belongs to that item:
 * write access to the item is enough on the deployment's own gateway. Every
 * other API or product, and every other gateway, needs a tenant admin.
 */
import type { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { getApi } from '@/lib/azure/apim-client';
import { itemsRecording, objectRef, ownArtifactName, recordCreatedObject, type OwnerItem } from '@/lib/azure/created-objects';

/**
 * Publish an item's API under `name` when that id is free or already the item's
 * own, else under the item's own suffixed id. A new API is recorded on the item.
 * A tenant admin who publishes an item again keeps `current`, the id it was
 * published under, when no item records that API.
 */
export async function publishItemApi<T>(
  session: SessionPayload, item: OwnerItem, name: string, current: unknown, put: (apiId: string) => Promise<T>,
): Promise<T> {
  const adopt = current === name && requireTenantAdmin(session) === null && !(await itemsRecording(objectRef('api', name))).length;
  const own = adopt ? { name, isNew: true } : await ownArtifactName(item, 'api', name, async (id) => !!(await getApi(id)));
  const api = await put(own.name);
  if (own.isNew) await recordCreatedObject(item, objectRef('api', own.name));
  return api;
}

/** Item types that publish an object named after their own id. */
const OWNER_TYPES = { api: ['apim-api'], product: ['apim-product', 'data-product'] } as const;

const OBJECT_ADMIN_ONLY = {
  reason: 'This API or product is shared across the deployment, so only a tenant admin can change it. You can change one that a Loom item you can edit published under its own id.',
  remediation: 'Ask a tenant admin to make this change.',
};
/** For gateway-wide settings: backends, subscriptions and keys, the developer portal, the SKU. */
export const GATEWAY_ADMIN_ONLY = {
  reason: 'API Management backends, subscriptions, keys, the developer portal and the service tier are restricted to tenant admins.',
  remediation: 'Ask a tenant admin to make this change.',
};

/** A refusal, or null when `session` may change the API or product `name` on the deployment's own gateway. */
export async function denyApimObject(session: SessionPayload, kind: 'api' | 'product', name: string): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  if (/^[A-Za-z0-9_-]{1,80}$/.test(name)) {
    for (const type of OWNER_TYPES[kind]) {
      if ((await resolveItemAccessByOid(session, name, type))?.canWrite) return null;
    }
  }
  return requireTenantAdmin(session, OBJECT_ADMIN_ONLY);
}

/** `denyApimObject` for a request, which may name another gateway. */
export async function denyApimObjectAccess(
  req: NextRequest, session: SessionPayload, kind: 'api' | 'product', name: string,
): Promise<NextResponse | null> {
  return req.nextUrl.searchParams.get('gateway')?.trim()
    ? requireTenantAdmin(session, OBJECT_ADMIN_ONLY)
    : denyApimObject(session, kind, name);
}
