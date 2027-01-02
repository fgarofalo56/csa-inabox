/**
 * mirror-stop — Stop for `mirrored-database`, shared by the `/lifecycle` and
 * `/state` routes. The caller authorizes the request BEFORE calling this.
 *
 * An ADF Copy (Snowflake) mirror re-runs on a Data Factory trigger, so
 * `Stopped` is saved only once that trigger is known to be off or absent.
 *
 * The confirmation lives in `disarmExistingCopyPipeline`, and only Stop asks
 * for it (`STOP_CONFIRM`). The browser gives up at `CLIENT_FETCH_TIMEOUT_MS`,
 * so the Data Factory work and the telemetry that follows it are each bounded.
 */
import { MIRROR_ADF_COPY_FAMILY } from './mirror-engine';
import {
  answerWithin, disarmExistingCopyPipeline, type CopyDisarmConfirm, type CopyDisarmOutcome,
} from './mirror-adf-copy';
import { updateItemState } from './item-state-update';
import type { WorkspaceItem } from '@/lib/types/workspace';

export type MirrorStopResult =
  | { stopped: true; saved: WorkspaceItem; note: string }
  | { stopped: false; httpStatus: 502 | 503; error: string };

/**
 * `confirmWithinMs` ends before `finishWithinMs` so that an unconfirmed stop
 * still leaves time to repair a delete-first pipeline.
 */
export const STOP_CONFIRM: CopyDisarmConfirm = {
  callCapMs: 4_000, pollMs: 1_000, confirmWithinMs: 8_000, finishWithinMs: 12_000,
};

/** Longest /lifecycle waits for run telemetry after `Stopped` is saved. */
export const STOP_TELEMETRY_CAP_MS = 3_000;

/** Run telemetry for the Stop receipt, or null: it never decides the result. */
export function stopTelemetry<T>(work: Promise<T>): Promise<T | null> {
  return answerWithin(work, STOP_TELEMETRY_CAP_MS).catch(() => null);
}

/** The trigger outcomes that establish the schedule is off. Any other fails Stop. */
const SCHEDULE_OFF: Partial<Record<CopyDisarmOutcome['trigger'], string>> = {
  'stopped': 'Its Data Factory schedule was stopped, so no further scheduled copies will start.',
  'already-stopped': 'Its Data Factory schedule was already stopped.',
  'absent': 'It has no Data Factory schedule, so no scheduled copies will start.',
};

/**
 * The message for the other engines. Stop changes nothing in Data Factory for
 * them; this only keeps the message true.
 */
function otherEngineNote(state: Record<string, any>): string {
  const engine = state.lastRun?.engine;
  // The ADF CDC resource runs continuously and is not stopped here. A run saved
  // without an engine, on a deployment with the CDC path configured, may have
  // used it.
  const cdcPossible = !engine && !!state.lastRun
    && !!process.env.LOOM_ADF_NAME && !!process.env.LOOM_MIRROR_SOURCE_LINKED_SERVICE
    && ['AzureSqlDatabase', 'AzureSqlMI', 'SqlServer2025', 'MSSQL'].includes(String(state.sourceType || ''));
  if (engine === 'adf-cdc' || cdcPossible) {
    const name = state.lastRun?.cdcName ? ` ${state.lastRun.cdcName}` : '';
    return (
      'Mirror marked Stopped, but Stop does not stop Data Factory change data capture. ' +
      `${engine === 'adf-cdc' ? 'This mirror uses' : 'This mirror may use'} a CDC resource${name}: ` +
      'if it is running, source changes are still replicated. Stop it in Data Factory Studio.'
    );
  }
  return 'Mirror stopped. The source change feed and landed snapshots remain; Start to resume. ' +
    'New source changes are not replicated while stopped.';
}

export async function stopMirror(item: WorkspaceItem): Promise<MirrorStopResult> {
  const state = (item.state || {}) as Record<string, any>;
  const sourceType = String(state.sourceType || state.definition?.properties?.source?.type || '');
  // `lastRun.engine` still finds the schedule after the source type was edited.
  const isCopy = MIRROR_ADF_COPY_FAMILY.has(sourceType) || state.lastRun?.engine === 'adf-copy';

  let note: string;
  if (isCopy) {
    const disarm = await disarmExistingCopyPipeline(item.id, STOP_CONFIRM);
    const off = SCHEDULE_OFF[disarm.trigger];
    if (!off) {
      const notChecked = disarm.trigger === 'not-checked';
      return {
        stopped: false,
        httpStatus: notChecked ? 503 : 502,
        error:
          'Stop did not complete: Loom could not confirm that the Data Factory schedule for this mirror is off, ' +
          `so the mirror's status was not changed and scheduled copies may still run. ${disarm.summary} ` +
          (notChecked
            ? 'Redeploy so that LOOM_ADF_NAME, LOOM_SUBSCRIPTION_ID and LOOM_DLZ_RG are set, then press Stop again.'
            : 'Press Stop again. If it keeps failing, stop that trigger in Data Factory Studio (Manage, Triggers).'),
      };
    }
    // The pipeline half of the summary matters only when the disarm had to act on it.
    const repair = disarm.pipeline === 'rewritten' || disarm.pipeline === 'rewrite-failed' ? ` ${disarm.summary}` : '';
    note = `Mirror stopped. ${off} A copy run that had already started is not cancelled and may still finish. ` +
      `Landed data remains; Start to resume.${repair}`;
  } else {
    note = otherEngineNote(state);
  }

  const saved = await updateItemState({ id: item.id, workspaceId: item.workspaceId }, (now) => ({
    ...now, mirroringStatus: 'Stopped', lastStateChange: new Date().toISOString(),
  }));
  return { stopped: true, saved, note };
}
