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
import { getProduct, getSubscription, listProductApis, listProducts, slugSid } from '@/lib/azure/apim-client';

const NOT_YOURS = {
  reason: 'You can manage the subscriptions you made in the marketplace. The others are restricted to tenant admins.',
  remediation: 'Subscribe under your own account, or ask a tenant admin.',
};
export const ALL_APIS_ADMIN_ONLY = {
  reason: 'A subscription to every API is restricted to tenant admins.',
  remediation: 'Subscribe to one product or API, or ask a tenant admin.',
};
export const APPROVAL_ADMIN_ONLY = {
  reason: 'Only a tenant admin can change the state of this subscription: its product or API needs approval, or it was suspended or ended by someone else.',
  remediation: 'Ask a tenant admin to change it.',
};
const PAUSED_BY_SUBSCRIBER = 'Suspended by the subscriber';
/** The comment stored with a state change, so a subscriber resumes only what they suspended themselves. */
export const stateCommentFor = (session: SessionPayload, sid: string, state: string): string =>
  state === 'suspended' && isOwnSubscription(session, sid) ? PAUSED_BY_SUBSCRIBER : `Set to ${state} in Loom`;

/** The id prefix of the user's own subscriptions, or '' for a session without a user id. */
function ownPrefix(session: SessionPayload): string {
  const oid = session.claims.oid?.trim().toLowerCase();
  return oid ? `mkt-${createHash('sha256').update(oid).digest('hex').slice(0, 24)}-` : '';
}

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

function targetOf(scope: string | undefined): Target {
  const m = /\/(products|apis)\/([^/]+)$/.exec(scope ?? '');
  if (!m) return {};
  return m[1] === 'products' ? { product: decodeURIComponent(m[2]) } : { api: decodeURIComponent(m[2]) };
}

/** True when nobody has to approve access: a published product that asks for no approval, or an API in one. */
export async function needsNoApproval(t: Target): Promise<boolean> {
  const open = (p: { state?: string; approvalRequired?: boolean } | null) => p?.state === 'published' && !p.approvalRequired;
  if (t.product) return open(await getProduct(t.product));
  if (!t.api) return false;
  for (const p of (await listProducts()).filter(open)) {
    if ((await listProductApis(p.name)).some((a) => a.name === t.api)) return true;
  }
  return false;
}

/** May a subscriber give their own subscription this state? Other changes need a tenant admin. */
export async function subscriberMaySet(sid: string, state: string): Promise<boolean> {
  if (state === 'cancelled') return true;
  const sub = await getSubscription(sid);
  // Also for `suspended`: it would replace the comment of whoever suspended or ended it.
  const theirs = sub?.state === 'active' || sub?.state === 'submitted'
    || (sub?.state === 'suspended' && sub.stateComment === PAUSED_BY_SUBSCRIBER);
  return theirs && (state === 'suspended' || needsNoApproval(targetOf(sub?.scope)));
}
