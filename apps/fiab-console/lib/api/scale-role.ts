/** Refusals for work that needs a role, with a reason of their own. The sentence is also in `error`, which every editor shows. */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';

const ASK = 'Ask a tenant admin or someone with the Scale role to do this.';

/** A refusal, or null when `session` has the Scale role, which tenant admins hold. */
export async function denyWithoutScaleRole(session: SessionPayload, reason: string): Promise<NextResponse | null> {
  if (!(await denyIfNoDlzAccess(session, 'scaling'))) return null;
  return refuse(reason, ASK);
}

/** A refusal, or null for a tenant admin. */
export function denyUnlessTenantAdmin(session: SessionPayload, reason: string, remediation: string): NextResponse | null {
  return requireTenantAdmin(session) ? refuse(reason, remediation) : null;
}

const refuse = (reason: string, remediation: string) =>
  NextResponse.json({ ok: false, error: `${reason} ${remediation}`, code: 'admin_only', reason, remediation }, { status: 403 });
