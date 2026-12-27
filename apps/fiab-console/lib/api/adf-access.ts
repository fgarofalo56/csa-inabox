/**
 * The access rule of the routes that act on the shared Data Factory, in one place.
 *
 *  - read   the deployment's factory: any signed-in user.
 *  - write  the deployment's factory: write access to the pipeline or data
 *           integration item the request names (`x-loom-item`).
 *  - admin  factory-wide settings and keys: tenant admin.
 *
 * Any other factory needs a tenant admin, unless a tenant admin already
 * connected that item to it (`adfFactoryBinding`). A tenant admin passes every
 * mode. The named item is a claim: the item and the caller's role on it are read
 * from the store, and a request without one is refused.
 */
import type { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { adfItemAccess } from '@/lib/auth/pipeline-access';
import { factoryOverrideFromSearchParams, isConnectedFactory, isDeploymentFactory } from '@/lib/azure/adf-factory-context';
import { itemOfRequest } from '@/lib/api/loom-item-header';
import { withSession, type RouteHandler, type SessionContext } from '@/lib/api/route-toolkit';
import type { OwnerItem } from '@/lib/azure/created-objects';

export type AdfAccessMode = 'read' | 'write' | 'admin';

const OTHER_FACTORY = {
  reason: 'Only a tenant admin can use a Data Factory other than the one this deployment uses, unless a tenant admin already connected this item to it.',
};
const FACTORY_ADMIN_ONLY = {
  reason: 'Data Factory keys, private endpoints, global parameters and new factories are restricted to tenant admins.',
};
const ITEM_WRITE_NEEDED = {
  reason: 'Changing the shared Data Factory needs edit access to the pipeline or data integration item you are working in. Open a saved item you can edit and try again.',
};

/** A refusal, or null when `session` may make this request. */
export async function denyAdfAccess(
  req: NextRequest, session: SessionPayload, mode: AdfAccessMode,
): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  if (mode === 'admin') return requireTenantAdmin(session, FACTORY_ADMIN_ONLY);
  const factory = factoryOverrideFromSearchParams(req.nextUrl.searchParams);
  const ownFactory = isDeploymentFactory(factory);
  if (mode === 'read' && ownFactory) return null;
  const access = await adfItemAccess(session, itemOfRequest(req.headers));
  if (!ownFactory && !(access && isConnectedFactory(factory, access.item.state))) {
    return requireTenantAdmin(session, OTHER_FACTORY);
  }
  return mode === 'read' || access?.canWrite ? null : requireTenantAdmin(session, ITEM_WRITE_NEEDED);
}

/** The item the request names, when `session` can edit it: a new object belongs to it. */
export async function adfItemOfRequest(req: NextRequest, session: SessionPayload): Promise<OwnerItem | null> {
  const access = await adfItemAccess(session, itemOfRequest(req.headers));
  return access?.canWrite ? access.item : null;
}

type AdfHandler<P> = (req: NextRequest, ctx: SessionContext<P> & { item: () => Promise<OwnerItem | null> }) => Promise<Response> | Response;

/** `withSession` plus {@link denyAdfAccess}. `item` is {@link adfItemOfRequest}. */
export function withAdfAccess<P = Record<string, string>>(
  mode: AdfAccessMode, handler: AdfHandler<P>,
): RouteHandler<P> {
  return withSession<P>(async (req, ctx) => {
    const denied = await denyAdfAccess(req, ctx.session, mode);
    if (denied) return denied;
    return handler(req, { ...ctx, item: () => adfItemOfRequest(req, ctx.session) });
  });
}
