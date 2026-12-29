/**
 * Who may save, enable and run a schedule, by what the job runs. Each kind has
 * the rule of the page that does the same work:
 *
 * - a Data Factory pipeline: edit access to an item bound to it;
 * - Spark code: edit access to the schedule's notebook, pipeline or Spark item;
 * - an ADX command: edit access to the schedule's KQL item, on a database of
 *   that item.
 *
 * A tenant admin may do all of them. A timed run is checked again, for the
 * person who last saved the schedule.
 */
import type { NextResponse } from 'next/server';
import { apiError } from '@/lib/api/respond';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { pipelineRunAccess, storedUserSession } from '@/lib/auth/pipeline-access';
import type { ScheduleDoc } from '@/lib/azure/scheduler-store';

type Job = Pick<ScheduleDoc, 'jobKind' | 'jobConfig' | 'itemRef'>;

const SPARK = {
  what: 'Spark job',
  needs: "edit access to the notebook, pipeline or Spark item set as the schedule's item, or a tenant admin",
};
/** What a job of each kind is called, and what it needs. Other kinds have no check of their own here. */
const RULES: Partial<Record<string, { what: string; needs: string }>> = {
  'adf-pipeline': { what: 'pipeline', needs: "edit access to a pipeline item that is bound to it (set as the schedule's item), or a tenant admin" },
  'aml-spark': SPARK,
  'synapse-livy': SPARK,
  'adx-command': {
    what: 'command',
    needs: "edit access to the KQL database, eventhouse or queryset set as the schedule's item, and a database of that item, or a tenant admin",
  },
};
/** Items whose editors run commands on their own ADX database. */
const ADX_ITEM_TYPES = new Set(['kql-database', 'eventhouse', 'kql-queryset']);

/** For a run with nobody signed in. It holds whatever stopped the confirmation. */
export function ownerNotConfirmed(s: Job): string {
  const rule = RULES[s.jobKind];
  return `The ${rule?.what ?? 'job'} was not started: Loom could not confirm that the person who last saved this schedule may run it. `
    + `That needs ${rule?.needs ?? 'a tenant admin'}. Someone who has it can open the schedule and save it again.`;
}

export function runNotAllowed(s: Job): NextResponse {
  const rule = RULES[s.jobKind];
  return apiError(`Scheduling or running this ${rule?.what ?? 'job'} needs ${rule?.needs ?? 'a tenant admin'}.`, 403, {
    code: s.jobKind === 'adf-pipeline' ? 'pipeline_not_allowed' : 'job_not_allowed',
  });
}

async function mayRunOnAdx(session: SessionPayload, s: Job): Promise<boolean> {
  if (isTenantAdmin(session)) return true;
  if (!s.itemRef?.id || !ADX_ITEM_TYPES.has(s.itemRef.type)) return false;
  const { resolveItemAccessByOid } = await import('@/lib/auth/item-access');
  const access = await resolveItemAccessByOid(session, s.itemRef.id, s.itemRef.type);
  if (!access?.canWrite) return false;
  const { workspaceAdxScope } = await import('@/app/api/items/_lib/adx-item-scope');
  const { adxDatabaseOfLoadedItem } = await import('@/app/api/items/_lib/adx-loaded-item-db');
  return adxDatabaseOfLoadedItem(access.item).ok
    && (await workspaceAdxScope(access.item)).has(s.jobConfig.database?.trim() ?? '');
}

/** May `session` run this job now? */
export async function mayRunJob(session: SessionPayload, s: Job): Promise<boolean> {
  switch (s.jobKind) {
    case 'adf-pipeline':
      return (await pipelineRunAccess(session, s.itemRef, s.jobConfig.pipelineName ?? '')).allowed;
    case 'aml-spark':
    case 'synapse-livy': {
      const { maySendSynapseWork } = await import('@/lib/api/synapse-access');
      return maySendSynapseWork(session, s.itemRef);
    }
    case 'adx-command':
      return mayRunOnAdx(session, s);
    default:
      return true;
  }
}

/** A 403, or null when `session` may save this schedule. */
export async function scheduleSaveRefusal(session: SessionPayload, s: Job): Promise<NextResponse | null> {
  return (await mayRunJob(session, s)) ? null : runNotAllowed(s);
}

/** The user a timed run acts for: who last saved the job, else who created it. */
export async function scheduleOwner(s: ScheduleDoc): Promise<SessionPayload | null> {
  const oid = s.savedBy ?? s.createdBy;
  return oid && RULES[s.jobKind] ? storedUserSession(oid, s.tenantId) : null;
}

/** A 403, or null when `session` may replace or delete this stored schedule. */
export async function scheduleChangeRefusal(
  session: SessionPayload, s: Job & Pick<ScheduleDoc, 'createdBy' | 'savedBy'>,
): Promise<NextResponse | null> {
  const oid = session.claims.oid;
  if (oid && (s.createdBy === oid || s.savedBy === oid)) return null;
  return scheduleSaveRefusal(session, s);
}
