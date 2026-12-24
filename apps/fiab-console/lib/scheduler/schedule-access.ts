/** Who may save, enable and run a schedule that starts a Data Factory pipeline. */
import type { NextResponse } from 'next/server';
import { apiError } from '@/lib/api/respond';
import type { SessionPayload } from '@/lib/auth/session';
import { pipelineRunAccess, storedUserSession } from '@/lib/auth/pipeline-access';
import type { ScheduleDoc } from '@/lib/azure/scheduler-store';

const NEEDS = "edit access to a pipeline item that is bound to it (set as the schedule's item), or a tenant admin";

export const PIPELINE_NOT_ALLOWED = `Scheduling or running this pipeline needs ${NEEDS}.`;

/** For a run with nobody signed in. It holds whatever stopped the confirmation. */
export const OWNER_NOT_CONFIRMED =
  'The pipeline was not started: Loom could not confirm that the person who last saved this schedule may run it. '
  + `That needs ${NEEDS}. Someone who has it can open the schedule and save it again.`;

export const pipelineNotAllowed = () => apiError(PIPELINE_NOT_ALLOWED, 403, { code: 'pipeline_not_allowed' });

/** A 403, or null when `session` may save this schedule. Only `adf-pipeline` jobs are checked. */
export async function scheduleSaveRefusal(
  session: SessionPayload, s: Pick<ScheduleDoc, 'jobKind' | 'jobConfig' | 'itemRef'>,
): Promise<NextResponse | null> {
  if (s.jobKind !== 'adf-pipeline') return null;
  const { allowed } = await pipelineRunAccess(session, s.itemRef, s.jobConfig.pipelineName ?? '');
  return allowed ? null : pipelineNotAllowed();
}

/** The user a timed pipeline run acts for: who last saved the job, else who created it. */
export async function scheduleOwner(s: ScheduleDoc): Promise<SessionPayload | null> {
  const oid = s.savedBy ?? s.createdBy;
  return oid && s.jobKind === 'adf-pipeline' ? storedUserSession(oid, s.tenantId) : null;
}
