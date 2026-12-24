/** Who may start, stop or set up an Azure ML compute instance: its own user, or the Scale role. */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { ciIsOwnedBy, getCI } from '@/lib/azure/aml-client';

/** A refusal, or null when `session` may run the compute instance. */
export async function denyComputeInstance(session: SessionPayload, name: string): Promise<NextResponse | null> {
  if (!(await denyIfNoDlzAccess(session, 'scaling'))) return null;
  const ci = await getCI(name);
  if (ci && ciIsOwnedBy(ci, session.claims.oid)) return null;
  return requireTenantAdmin(session, {
    reason: `The compute instance "${name}" is not assigned to you, so running it needs the Scale role.`,
    remediation: 'Choose "My compute" to use an instance of your own, or ask a tenant admin.',
  });
}
