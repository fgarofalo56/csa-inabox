/**
 * Who may manage a marketplace subscription and use its keys, in one place.
 *
 * A subscription made through the marketplace carries its subscriber in its id:
 * the server derives the id from the signed-in user, never from the request.
 * That user manages it; every other subscription needs a tenant admin.
 */
import { createHash } from 'node:crypto';
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import {
  getApi, getProduct, getSubscription, listProductApis, listProducts, slugSid,
  type ApimSubscriptionSummary,
} from '@/lib/azure/apim-client';
import { listSubscriptionsWithPrefix } from '@/lib/azure/apim-subscription-list';

const NOT_YOURS = {
  reason: 'You can manage the subscriptions you made in the marketplace. The others are restricted to tenant admins.',
  remediation: 'Subscribe under your own account, or ask a tenant admin.',
};
export const ALL_APIS_ADMIN_ONLY = {
  reason: 'A subscription to every API is restricted to tenant admins.',
  remediation: 'Subscribe to one product or API, or ask a tenant admin.',
};
export const APPROVAL_ADMIN_ONLY = {
  reason: 'Only a tenant admin can make this change: the product or API needs approval, or a subscription of yours to it was suspended or ended by someone else.',
  remediation: 'Ask a tenant admin to change it.',
};
const PAUSED_BY_SUBSCRIBER = 'Suspended by the subscriber';
const ENDED_BY_SUBSCRIBER = 'Cancelled by the subscriber';
/** The comment stored with a state change: it tells a subscriber's own pause or cancellation from anyone else's. */
export function stateCommentFor(session: SessionPayload, sid: string, state: string): string {
  if (isOwnSubscription(session, sid)) {
    if (state === 'suspended') return PAUSED_BY_SUBSCRIBER;
    if (state === 'cancelled') return ENDED_BY_SUBSCRIBER;
  }
  return `Set to ${state} in Loom`;
}

/** True when someone other than the subscriber suspended, ended or rejected it. */
const isHeld = (s: ApimSubscriptionSummary | null): boolean =>
  (s?.state === 'suspended' && s.stateComment !== PAUSED_BY_SUBSCRIBER)
  || (s?.state === 'cancelled' && s.stateComment !== ENDED_BY_SUBSCRIBER)
  || s?.state === 'rejected';

/** The id prefix of the user's own subscriptions, or '' for a session without a user id. */
function ownPrefix(session: SessionPayload): string {
  const oid = session.claims.oid?.trim().toLowerCase();
  return oid ? `mkt-${createHash('sha256').update(oid).digest('hex').slice(0, 24)}-` : '';
}
/** The subscriber's prefix in a marketplace subscription id. */
const prefixOf = (sid: string): string => /^mkt-[0-9a-f]{24}-/.exec(sid)?.[0] ?? '';

/** The id of the user's own subscription with this display name. */
export function ownSubscriptionId(session: SessionPayload, displayName: string): string {
  const prefix = ownPrefix(session);
  if (!prefix) throw new Error('The session has no user id, so a subscription cannot be made for it.');
  return `${prefix}${slugSid(displayName).slice(4, 200)}`;
}

export function isOwnSubscription(session: SessionPayload, sid: string): boolean {
  const prefix = ownPrefix(session);
  return !!prefix && sid.startsWith(prefix);
}

/** A refusal, or null when `session` may manage the subscription `sid` and use its keys. */
export function denySubscriptionAccess(session: SessionPayload, sid: string): NextResponse | null {
  return isOwnSubscription(session, sid) ? null : requireTenantAdmin(session, NOT_YOURS);
}

type Target = { product?: string; api?: string };

/** Azure compares the names of products and APIs without regard to case. */
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function targetOf(scope: string | undefined): Target {
  const m = /\/(products|apis)\/([^/]+)$/i.exec(scope ?? '');
  if (!m) return {};
  return same(m[1], 'products') ? { product: decodeURIComponent(m[2]) } : { api: decodeURIComponent(m[2]) };
}

/** True when nobody has to approve access: a published product that asks for no approval, or an API in one. */
export async function needsNoApproval(t: Target): Promise<boolean> {
  const open = (p: { state?: string; approvalRequired?: boolean } | null) => p?.state === 'published' && !p.approvalRequired;
  if (t.product) return open(await getProduct(t.product));
  if (!t.api) return false;
  for (const p of (await listProducts()).filter(open)) {
    if ((await listProductApis(p.name)).some((a) => same(a.name, t.api))) return true;
  }
  return false;
}

/** The target under the name Azure returns for it, or null when the lookup returns none. */
async function storedTarget(t: Target): Promise<Target | null> {
  if (t.product) {
    const product = (await getProduct(t.product))?.name;
    return product ? { product } : null;
  }
  const api = t.api && (await getApi(t.api))?.name;
  return api ? { api } : null;
}

/**
 * May the owner of the subscription id `sid` have active access to the target
 * without a tenant admin? Not while a subscription of theirs to the same product
 * or API, or to one that contains the other, is held.
 */
export async function mayActivate(sid: string, asked: Target): Promise<boolean> {
  const t = await storedTarget(asked);
  if (!t || !(await needsNoApproval(t))) return false;
  const prefix = prefixOf(sid);
  if (!prefix) return false;
  const contains = async (product: string, api: string) => (await listProductApis(product)).some((a) => same(a.name, api));
  for (const s of (await listSubscriptionsWithPrefix(prefix)).filter(isHeld)) {
    const held = targetOf(s.scope);
    if (t.product && (same(held.product, t.product) || (held.api && await contains(t.product, held.api)))) return false;
    if (t.api && (same(held.api, t.api) || (held.product && await contains(held.product, t.api)))) return false;
  }
  return true;
}

/** True when an active subscription of the user covers the API, directly or through a product. */
export async function hasActiveSubscriptionTo(session: SessionPayload, api: string): Promise<boolean> {
  const prefix = ownPrefix(session);
  if (!prefix) return false;
  for (const s of (await listSubscriptionsWithPrefix(prefix)).filter((x) => x.state === 'active')) {
    const t = targetOf(s.scope);
    if (same(t.api, api)) return true;
    if (t.product && (await listProductApis(t.product)).some((a) => same(a.name, api))) return true;
  }
  return false;
}

/** May a subscriber give their own subscription this state, or delete it? Other changes need a tenant admin. */
export async function subscriberMaySet(sid: string, state: 'active' | 'suspended' | 'cancelled' | 'deleted'): Promise<boolean> {
  const sub = await getSubscription(sid);
  if (state === 'cancelled' || state === 'deleted') return !isHeld(sub);
  // Also for `suspended`: it would replace the comment of whoever suspended or ended it.
  const theirs = sub?.state === 'active' || sub?.state === 'submitted'
    || (sub?.state === 'suspended' && sub.stateComment === PAUSED_BY_SUBSCRIBER);
  return theirs && (state === 'suspended' || mayActivate(sid, targetOf(sub?.scope)));
}
