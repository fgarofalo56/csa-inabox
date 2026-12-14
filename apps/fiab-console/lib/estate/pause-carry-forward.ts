/**
 * ESTATE PAUSE - carry the restore state of a RESUME_FAILED snapshot forward (#5348).
 *
 * A failed resume used to be a dead end: nothing could stop the estate it left half
 * running. RESUME_FAILED -> PAUSING is now legal, and this module is what makes it
 * SAFE. Pausing builds a brand-new snapshot from fresh ARM reads, and a fresh read of
 * a resource the failed resume never brought back says Paused/Stopped. Captured
 * naively that becomes `prePausePowerState: Paused`, and the next resume would leave
 * the resource off for good ("it was already stopped before Loom looked"). The
 * original restore information (power state, SKU, replica range, children,
 * consumers) would be lost, silently.
 *
 * So, before any mutation, every entry of the previous snapshot is re-read from ARM
 * and judged:
 *
 *   positively absent (404 ResourceNotFound / ResourceGroupNotFound) -> dropped, audited
 *   still stopped                                                    -> CARRIED
 *   running                                                          -> dropped (it is up
 *                                                                       and not ours to pause now)
 *   anything else (read failed, throttled, 403, transitional, Unknown) -> the whole pause
 *                                                                       is REFUSED, naming it
 *
 * A Container App needs one extra rule. Its "stopped" is a replica range with
 * minReplicas 0, and the actuator's own pause treats "already minReplicas 0" as a
 * no-op that records nothing - which would drop the original range. An app whose
 * template.scale is still min 0 is therefore "still stopped" whatever its live
 * replica count says.
 *
 * Pure of Azure SDKs: the actuator is injected, so every branch is testable.
 */

import type { EstateActuator, PowerRead } from './pause-actuator';
import { classifyTagReadFailure } from './pause-discovery-classify';
import { isPausedState, isRunningState, type PausedResourceSnapshot } from './pause-state';

const ACA_TYPE = 'microsoft.app/containerapps';

/**
 * True when a fresh ARM read establishes the resource is STILL in its paused
 * configuration (so a carried restore entry is still the truth about it).
 */
export function isStillStopped(resourceType: string, power: PowerRead): boolean {
  if (!power.reading) return false;
  if (isPausedState(power.reading.powerState)) return true;
  return resourceType.toLowerCase() === ACA_TYPE && power.scale?.minReplicas === 0;
}

export interface CarryDrop {
  resourceId: string;
  name: string;
  reason: 'absent' | 'running';
  detail: string;
}

export interface CarryPlan {
  /** Previous entries whose restore state must survive into the new snapshot. */
  carried: PausedResourceSnapshot[];
  /** Previous entries that no longer belong in the restore record. Audit these. */
  dropped: CarryDrop[];
  /** Set when any previous entry's state could not be established: refuse the pause. */
  refusal?: string;
  /** Resources behind `refusal`. */
  unreadable: Array<{ resourceId: string; name: string; detail: string }>;
}

/** Strip a pause-rejection marker: the resource IS stopped now, so it no longer applies. */
function carriedCopy(entry: PausedResourceSnapshot): PausedResourceSnapshot {
  const { pauseFailed: _pauseFailed, ...rest } = entry;
  return rest;
}

/**
 * Re-read every entry of the previous (RESUME_FAILED) snapshot and decide what the
 * new pause must preserve. Performs ONLY reads.
 */
export async function reconcilePreviousSnapshot(
  previous: Pick<{ resources: PausedResourceSnapshot[] }, 'resources'>,
  actuator: Pick<EstateActuator, 'readPower'>,
): Promise<CarryPlan> {
  const carried: PausedResourceSnapshot[] = [];
  const dropped: CarryDrop[] = [];
  const unreadable: CarryPlan['unreadable'] = [];

  for (const entry of previous.resources) {
    const power = await actuator.readPower(entry);
    if (!power.reading) {
      const error = power.error ?? 'the power read returned nothing';
      if (!power.throttled && classifyTagReadFailure(error) === 'absent') {
        dropped.push({
          resourceId: entry.resourceId,
          name: entry.name,
          reason: 'absent',
          detail: `ARM reports ${entry.name} does not exist; it was dropped from the restore record. Raw: ${error.slice(0, 200)}`,
        });
      } else {
        unreadable.push({ resourceId: entry.resourceId, name: entry.name, detail: error.slice(0, 200) });
      }
      continue;
    }
    if (isStillStopped(entry.resourceType, power)) {
      carried.push(carriedCopy(entry));
      continue;
    }
    if (isRunningState(power.reading.powerState)) {
      dropped.push({
        resourceId: entry.resourceId,
        name: entry.name,
        reason: 'running',
        detail: `${entry.name} is running now, so its earlier restore entry was dropped; it is judged fresh by this pause.`,
      });
      continue;
    }
    // Starting / Stopping / Resuming / Scaling / Unknown: neither stopped nor running.
    unreadable.push({
      resourceId: entry.resourceId,
      name: entry.name,
      detail: `ARM reports ${power.reading.powerState}, which is neither stopped nor running`,
    });
  }

  if (unreadable.length > 0) {
    return {
      carried,
      dropped,
      unreadable,
      refusal:
        `Nothing was paused. The state of ${unreadable.length} resource(s) from the failed resume was not `
        + `established: ${unreadable.map((u) => `${u.name} (${u.detail})`).join('; ')}. Pausing now `
        + 'could overwrite the record that restores them, so Loom will not act until each can be read. '
        + 'Retry in a minute or two; if it persists, resume the estate instead.',
    };
  }
  return { carried, dropped, unreadable };
}
