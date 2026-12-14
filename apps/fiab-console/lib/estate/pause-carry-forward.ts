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
 *   positively absent (its own ARM GET: 404 ResourceNotFound / ResourceGroupNotFound,
 *     see ./pause-absent)                                            -> dropped, audited
 *   still stopped                                                    -> CARRIED
 *   running                                                          -> dropped (it is up
 *                                                                       and not ours to pause now)
 *   anything else (read failed, throttled, 403, any other 404, transitional, Unknown)
 *                                                                    -> the whole pause is REFUSED, naming it
 *
 * Two shapes need more than the one power word:
 *
 *   Container App. Its "stopped" is a replica range with minReplicas 0, and the actuator's
 *   own pause treats "already minReplicas 0" as a no-op that records nothing - which would
 *   drop the original range. An app whose template.scale is still min 0 is therefore "still
 *   stopped" whatever its live replica count says.
 *
 *   Databricks workspace. The power word is FOLDED: the workspace reads Online if ANY child
 *   runs. When child A came back and child B did not, "running" would drop the entry and the
 *   fresh capture would record only A, so B would never be restarted. Each recorded child is
 *   therefore judged on its own state: still stopped = survives (with its original recorded
 *   state), running = the fresh capture records it, gone = nothing to restore, anything else
 *   or no child states at all = refuse. Nothing else has `children`; AKS, VMs, Stream
 *   Analytics and the flexible servers report one unfolded state.
 *
 * Pure of Azure SDKs: the actuator is injected, so every branch is testable.
 */

import { dbxStateClass, type EstateActuator, type PowerRead } from './pause-actuator';
import { isOwnResourceAbsent } from './pause-absent';
import {
  isPausedState,
  isRunningState,
  type EstateComputeChild,
  type PausedResourceSnapshot,
} from './pause-state';

const ACA_TYPE = 'microsoft.app/containerapps';
const DBX_TYPE = 'microsoft.databricks/workspaces';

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
  reason: 'absent' | 'running' | 'nothing-to-restore';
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
 * Merge the children a failed resume left stopped (original recorded state) with what the
 * fresh capture found running. No duplicates; a carried child keeps its ORIGINAL record.
 */
export function mergeCarriedChildren(
  fresh: PausedResourceSnapshot,
  carried: PausedResourceSnapshot | undefined,
): PausedResourceSnapshot {
  if (!carried?.children || carried.children.length === 0) return fresh;
  const seen = new Set(carried.children.map((c) => c.id));
  const merged: EstateComputeChild[] = [
    ...carried.children,
    ...(fresh.children ?? []).filter((c) => !seen.has(c.id)),
  ];
  return { ...fresh, children: merged };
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
  const refuse = (e: PausedResourceSnapshot, detail: string) =>
    unreadable.push({ resourceId: e.resourceId, name: e.name, detail: detail.slice(0, 200) });

  for (const entry of previous.resources) {
    const power = await actuator.readPower(entry);
    if (!power.reading) {
      const error = power.error ?? 'the power read returned nothing';
      if (!power.throttled && isOwnResourceAbsent(error, entry.resourceId)) {
        dropped.push({
          resourceId: entry.resourceId,
          name: entry.name,
          reason: 'absent',
          detail: `ARM reports ${entry.name} does not exist; it was dropped from the restore record. Raw: ${error.slice(0, 200)}`,
        });
      } else {
        refuse(entry, error);
      }
      continue;
    }

    // A folded power word (Databricks): judge each recorded child on its own.
    if (
      entry.resourceType.toLowerCase() === DBX_TYPE
      && entry.children && entry.children.length > 0
      && power.reading.powerState !== 'Unknown'
    ) {
      const states = power.childStates;
      if (!states) {
        refuse(entry, 'the state of its recorded warehouses/clusters was not established');
        continue;
      }
      const byId = new Map(states.map((c) => [c.id, c.state]));
      const survivors: EstateComputeChild[] = [];
      const unsettled: string[] = [];
      for (const child of entry.children) {
        const st = byId.get(child.id);
        if (st === undefined) continue; // deleted since the pause: nothing to restore
        const cls = dbxStateClass(st);
        if (cls === 'stopped') survivors.push(child);
        else if (cls !== 'running') unsettled.push(`${child.name} is ${st}`);
      }
      if (unsettled.length > 0) {
        refuse(entry, `a recorded warehouse/cluster is neither stopped nor running (${unsettled.join(', ')})`);
        continue;
      }
      if (survivors.length > 0) {
        carried.push({ ...carriedCopy(entry), children: survivors });
      } else {
        dropped.push({
          resourceId: entry.resourceId,
          name: entry.name,
          reason: byId.size > 0 && entry.children.some((c) => byId.has(c.id)) ? 'running' : 'nothing-to-restore',
          detail: `${entry.name} has no recorded warehouse/cluster left to restore; its earlier restore entry was dropped.`,
        });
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
    refuse(entry, `ARM reports ${power.reading.powerState}, which is neither stopped nor running`);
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
