/**
 * #5614 - the "Dedicated Event Hub" opt-in for one eventstream
 * (`.claude/rules/shared-by-default.md` §2: off by default, recorded ONLY in
 * the server-owned `state.provisioning` receipt, cost-disclosed in the gate
 * registry, never a gate).
 *
 * Called only by `POST /api/items/eventstream/[id]/dedicated-hub`. The generic
 * PATCH cannot reach the flag: `provisioning` is a SERVER_DERIVED_SCOPE key
 * (`app/api/items/_lib/server-derived-scope.ts`) and the eventstream PUT writes
 * only topology keys; the placement reads ONLY `state.provisioning`.
 *
 * Transitions:
 *   shared -> dedicated   stands the item up on its own hub (the pre-#5614
 *                         path), deletes this item's consumer groups from the
 *                         shared hub, rewrites the receipt to `shared:'false'`.
 *   unbound -> either     records the choice; the next bind/provision uses it.
 *   legacy own hub -> on  records the choice; the hub is already the item's own.
 *   dedicated (bound) -> off  REFUSED (409): moving a live stream off its own
 *                         hub is a user-initiated migration (ADR 0013), and the
 *                         platform does not delete a hub holding events.
 *
 * Server-only.
 */
import {
  eventstreamDedicatedOptIn,
  eventstreamRecordedHub,
  resolveEventstreamHubPlacement,
  type EventstreamHubPlacement,
} from './backing-name';
import { decodeIdList } from '@/lib/install/secondary-id-list';

export interface DedicatedHubItem {
  id: string;
  displayName: string;
  workspaceId: string;
  state: Record<string, unknown>;
}

export interface DedicatedHubDeps {
  /** Stands the item up (eventstream-standup.standUpEventstreamAzure, bound). */
  standUp(item: DedicatedHubItem, state: Record<string, unknown>, steps: string[]): Promise<{
    transportHub: string; ehId: string; eventHubNamespace: string;
    asaJobId: string | null; asaJobName: string | null; provisionedAt: string;
  }>;
  deleteConsumerGroup(hub: string, name: string): Promise<void>;
}

export type DedicatedHubOutcome =
  | { ok: true; changed: boolean; dedicated: boolean; patch: Record<string, unknown> | null; steps: string[]; warning?: string }
  | { ok: false; status: number; code: string; error: string };

/** The placement summary the editor toggle renders. */
export function dedicatedHubStatus(item: DedicatedHubItem): {
  dedicated: boolean; mode: EventstreamHubPlacement['mode']; hub: string; bound: boolean;
} {
  const place = resolveEventstreamHubPlacement({ itemId: item.id, displayName: item.displayName, workspaceId: item.workspaceId, state: item.state });
  return { dedicated: eventstreamDedicatedOptIn(item.state), mode: place.mode, hub: place.hub, bound: !!eventstreamRecordedHub(item.state) };
}

function provisioningOf(state: Record<string, unknown>): Record<string, unknown> {
  const p = state.provisioning;
  return p && typeof p === 'object' && !Array.isArray(p) ? { ...(p as Record<string, unknown>) } : {};
}

function secondaryIdsOf(prov: Record<string, unknown>): Record<string, string> {
  const s = prov.secondaryIds;
  return s && typeof s === 'object' && !Array.isArray(s) ? { ...(s as Record<string, string>) } : {};
}

/** Apply the opt-in choice. Returns the state patch for the caller to persist. */
export async function setDedicatedEventHub(
  item: DedicatedHubItem,
  dedicated: boolean,
  deps: DedicatedHubDeps,
): Promise<DedicatedHubOutcome> {
  const steps: string[] = [];
  const state = item.state || {};
  const prov = provisioningOf(state);
  const current = resolveEventstreamHubPlacement({ itemId: item.id, displayName: item.displayName, workspaceId: item.workspaceId, state });
  const bound = !!eventstreamRecordedHub(state);

  if (eventstreamDedicatedOptIn(state) === dedicated) {
    return { ok: true, changed: false, dedicated, patch: null, steps: ['No change: the eventstream already has this setting.'] };
  }

  if (!dedicated) {
    if (bound && current.mode === 'dedicated') {
      return {
        ok: false,
        status: 409,
        code: 'dedicated_hub_in_use',
        error:
          `This eventstream is live on its own Event Hub '${current.hub}'. Moving it back onto the shared workspace hub is a `
          + 'migration that is not automated (ADR 0013: existing hubs are kept, never deleted by a setting). Keep the dedicated '
          + 'hub, or create a new eventstream (shared by default) and delete this one.',
      };
    }
    return { ok: true, changed: true, dedicated, patch: { provisioning: { ...prov, dedicatedEventHub: false } }, steps: ['Dedicated Event Hub turned off.'] };
  }

  // dedicated === true
  if (!bound || current.mode !== 'shared') {
    // Unbound: the next bind/provision creates the own hub. Legacy: already its own hub.
    const sids = secondaryIdsOf(prov);
    const nextProv = { ...prov, dedicatedEventHub: true, ...(bound ? { secondaryIds: { ...sids, shared: 'false' } } : {}) };
    steps.push(bound ? `Recorded the dedicated setting; the eventstream is already on its own hub '${current.hub}'.` : 'Recorded the dedicated setting; the eventstream gets its own hub when it is bound.');
    return { ok: true, changed: true, dedicated, patch: { provisioning: nextProv }, steps };
  }

  // Bound to the shared hub -> stand up its own hub, then drop its shared slice.
  const nextState = { ...state, provisioning: { ...prov, dedicatedEventHub: true } };
  const r = await deps.standUp(item, nextState, steps);
  const sids = secondaryIdsOf(prov);
  const slice = decodeIdList(sids.consumerGroups);
  const failed: string[] = [];
  for (const cg of slice) {
    if (cg.toLowerCase() === '$default') continue;
    try {
      await deps.deleteConsumerGroup(current.hub, cg);
      steps.push(`Deleted consumer group '${cg}' from the shared hub '${current.hub}'.`);
    } catch (e: any) {
      failed.push(cg);
      steps.push(`Could not delete consumer group '${cg}' from '${current.hub}': ${e?.message || e}`);
    }
  }
  const { shared: _s, consumerGroups: _c, eventHubNamespace: _n, ...rest } = sids;
  const patch: Record<string, unknown> = {
    transportHub: r.transportHub,
    eventHubNamespace: r.eventHubNamespace,
    ehId: r.ehId,
    asaJobId: r.asaJobId,
    asaJobName: r.asaJobName,
    provisionedAt: r.provisionedAt,
    // The auto-bind record named the shared hub; dropping it lets the engine
    // adopt the recorded own hub (`existingBinding`) instead of rebinding shared.
    autoBind: null,
    provisioning: {
      ...prov,
      dedicatedEventHub: true,
      status: typeof prov.status === 'string' ? prov.status : 'created',
      secondaryIds: { ...rest, backend: 'eventhubs', eventHub: r.transportHub, ehId: r.ehId, shared: 'false' },
    },
  };
  return {
    ok: true,
    changed: true,
    dedicated,
    patch,
    steps,
    ...(failed.length
      ? { warning: `The eventstream moved to its own hub '${r.transportHub}', but ${failed.length} consumer group(s) were not removed from the shared hub '${current.hub}' and are no longer recorded on this item: ${failed.join(', ')}. Delete them from the Event Hubs namespace.` }
      : {}),
  };
}
