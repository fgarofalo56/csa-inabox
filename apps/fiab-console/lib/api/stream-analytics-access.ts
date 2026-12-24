/**
 * The access rule of the shared Stream Analytics jobs, in one place. Reads are
 * open to any signed-in user.
 *
 * A job belongs to the item that Loom recorded as its creator, or to the
 * eventstream named in the job's own owner tag: write access to that item is
 * needed to change it. The Scale role can also start and stop a job. Every other
 * job needs a tenant admin.
 */
import type { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { mayUseRecordedObject } from '@/lib/api/recorded-object-access';
import { denyItemHub } from '@/lib/api/messaging-entity-access';
import { pageItemAccess } from '@/lib/api/page-item-access';
import { objectRef } from '@/lib/azure/created-objects';
import { getJobTags } from '@/lib/azure/stream-analytics-client';

async function mayChangeJob(session: SessionPayload, name: string): Promise<boolean> {
  if (isTenantAdmin(session) || (await mayUseRecordedObject(session, objectRef('asa', name), 'write'))) return true;
  const owner = (await getJobTags(name))?.loomItemId;
  return !!owner && !!(await resolveItemAccessByOid(session, owner, 'eventstream'))?.canWrite;
}

/** A refusal, or null when `session` may change the job, or start and stop it (`run`). */
export async function denyAsaJob(session: SessionPayload, name: string, mode: 'change' | 'run' = 'change'): Promise<NextResponse | null> {
  if (await mayChangeJob(session, name)) return null;
  if (mode === 'run' && !(await denyIfNoDlzAccess(session, 'scaling'))) return null;
  return requireTenantAdmin(session, {
    reason: `Loom has no record that an item you can edit created the Stream Analytics job "${name}", so only a tenant admin can change it.`,
    remediation: 'Use a job that your item created, or ask a tenant admin.',
  });
}

const ASA_ITEM_TYPES: ReadonlySet<string> = new Set(['stream-analytics-job', 'eventstream']);

/**
 * A refusal, or null when the job may read or write the event hub an input or
 * output names. An input or output with its own access key uses that key.
 */
export async function denyAsaHub(
  req: NextRequest, session: SessionPayload,
  spec: { datasourceType: string; eventHubName?: string; namespace?: string; sharedAccessPolicyKey?: string }, mode: 'read' | 'write',
): Promise<NextResponse | null> {
  if (!/eventhub/i.test(spec.datasourceType) || spec.sharedAccessPolicyKey) return null;
  const access = await pageItemAccess(req, session, ASA_ITEM_TYPES);
  const item = access?.canWrite ? access.item : { id: '', workspaceId: '' };
  return denyItemHub(session, item, spec.eventHubName ?? '', mode, spec.namespace?.split('.')[0]);
}
