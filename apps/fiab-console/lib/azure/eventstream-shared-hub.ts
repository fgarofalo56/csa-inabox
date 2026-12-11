/**
 * #5614 - SHARED WORKSPACE EVENT HUB: the slice operations both the auto-bind
 * provider (`auto-bind-providers.eventstreamAutoBind`) and the stand-up path
 * (`eventstream-standup.standUpEventstreamAzure`) run against the one hub a
 * Loom workspace's eventstreams share (`.claude/rules/shared-by-default.md`).
 *
 * Isolation inside the shared hub has two halves:
 *   - a consumer group per item (and per destination) - `ensureSharedHubSlice`
 *     here;
 *   - every event carries the user property `loomItemId`, and the item's
 *     Stream Analytics query keeps only its own events - `loomItemIdWhere` in
 *     `./eventstream-item-events`.
 *
 * Names come from `./backing-name` (the ONE derivation); capacity constants and
 * the classified cap error from `./eventhubs-client`.
 *
 * Server-only.
 */
import {
  createConsumerGroupIn,
  createEventHubIn,
  listConsumerGroupsIn,
  listEventHubsIn,
  EventHubConsumerGroupCapError,
  EVENT_HUBS_STANDARD_MAX_CONSUMER_GROUPS_PER_HUB,
  SHARED_WORKSPACE_HUB_SPEC,
  isConsumerGroupQuotaFailure,
  type EventHubsConfig,
} from './eventhubs-client';
import { isSharedWorkspaceHubName, resolveEventstreamHubPlacement } from './backing-name';

/**
 * ADX data connections from a SHARED hub (#5614): REFUSE, don't filter.
 *
 * An ADX Event Hubs data connection ingests a hub's messages through one
 * consumer group. Every item's events are on the shared hub, so a data
 * connection on it would land EVERY item's events in the target table. The
 * only per-event discriminator is the `loomItemId` user property, and the ADX
 * Event Hubs connector maps event SYSTEM properties into columns, not custom
 * application properties (those only drive dynamic routing), so an update
 * policy has nothing to filter on. The sound choice is therefore to refuse a
 * shared-hub source and point at the Dedicated Event Hub switch. An
 * eventstream's OWN ADX destination is unaffected: it is written by the item's
 * Stream Analytics job, whose query already keeps only this item's events.
 *
 * Returns null for a non-shared hub, else the refusal the data-connection
 * route returns (409). The switch is
 * `POST /api/items/eventstream/<id>/dedicated-hub { dedicated: true }`.
 *
 * A hub is shared when (a) an eventstream item's STORED state places it there
 * (`resolveEventstreamHubPlacement` -> mode 'shared', its hub or the `-out`
 * sink hub) - see `eventstreamsOnSharedHub` - or (b) its name carries the
 * reserved `loom-ws-` prefix, which a dedicated or legacy hub can never carry
 * (`dedicatedEventHubName` prefixes `es-`). Nothing the caller sends besides
 * the hub itself is consulted.
 */
export function sharedHubDataConnectionRefusal(
  eventHubResourceIdOrName: string,
  sharedEventstreams: readonly { id: string; displayName: string }[] = [],
  consumer: 'adx-data-connection' | 'asa-input' = 'adx-data-connection',
): { code: string; error: string; eventstreams: string[] } | null {
  const leaf = String(eventHubResourceIdOrName || '').split('/').filter(Boolean).pop() || '';
  if (!isSharedWorkspaceHubName(leaf) && sharedEventstreams.length === 0) return null;
  const named = sharedEventstreams.map((e) => `'${e.displayName}'`);
  const which = named.length
    ? `Open the eventstream ${named.join(' or ')} and select the "Dedicated Event Hub" checkbox above its designer tabs `
    : 'Open the eventstream whose events you want and select the "Dedicated Event Hub" checkbox above its designer tabs ';
  const asa = consumer === 'asa-input';
  return {
    code: asa ? 'shared_hub_input_refused' : 'shared_hub_data_connection_refused',
    error:
      `Event Hub '${leaf}' is the SHARED workspace hub: it carries other eventstream items' events, and `
      + (asa
        ? 'a Stream Analytics input on it would read all of them. '
        : 'an ADX data connection on it would ingest all of them into one table. ')
      + which
      + `(it gives that eventstream its own Event Hub), then create the ${asa ? 'input' : 'data connection'} on that hub - or add an ADX `
      + '(KQL database) destination to the eventstream, which ingests only that eventstream\'s events through its Stream '
      + 'Analytics job.',
    eventstreams: sharedEventstreams.map((e) => e.id),
  };
}

/**
 * The eventstream items whose STORED placement is the shared hub `hub` (or its
 * `-out` sink hub). Placement comes from `resolveEventstreamHubPlacement`, i.e.
 * the server-owned receipt and recorded hub - never a request flag. Pure.
 */
export function eventstreamsOnSharedHub<T extends { id: string; displayName: string; workspaceId: string; state?: Record<string, unknown> | null }>(
  hubResourceIdOrName: string,
  eventstreams: readonly T[],
): T[] {
  const leaf = (String(hubResourceIdOrName || '').split('/').filter(Boolean).pop() || '').toLowerCase();
  if (!leaf) return [];
  return eventstreams.filter((e) => {
    if (!e?.id || !e.workspaceId) return false;
    const p = resolveEventstreamHubPlacement({ itemId: e.id, displayName: e.displayName || '', workspaceId: e.workspaceId, state: e.state || {} });
    if (p.mode !== 'shared') return false;
    const hub = p.hub.toLowerCase();
    return leaf === hub || leaf === `${hub}-out`;
  });
}

export interface SharedHubSliceResult {
  /** True when this call created the shared hub (the first eventstream in the workspace). */
  hubCreated: boolean;
  /** Consumer groups this call created (already-present ones are not repeated). */
  createdConsumerGroups: string[];
}

/**
 * Make sure the shared hub exists (created ONCE per workspace - a later item
 * finds it in the list and never PUTs it again) and that every one of this
 * item's consumer groups exists on it.
 *
 * Capacity: a Standard hub holds 20 consumer groups ($Default included). When
 * the missing groups would exceed that, NOTHING is created and an
 * `EventHubConsumerGroupCapError` is thrown that names the cap and the remedy;
 * an ARM quota 400 during a create is mapped to the same error.
 */
export async function ensureSharedHubSlice(
  cfg: EventHubsConfig,
  hub: string,
  consumerGroups: readonly string[],
  steps?: string[],
): Promise<SharedHubSliceResult> {
  const hubs = await listEventHubsIn(cfg);
  let hubCreated = false;
  if (!hubs.some((h) => (h.name || '').toLowerCase() === hub.toLowerCase())) {
    await createEventHubIn(cfg, { name: hub, ...SHARED_WORKSPACE_HUB_SPEC });
    hubCreated = true;
    steps?.push(`Created the shared workspace Event Hub '${hub}' (${SHARED_WORKSPACE_HUB_SPEC.partitionCount} partitions).`);
  } else {
    steps?.push(`Shared workspace Event Hub '${hub}' already exists; reusing it.`);
  }

  const existing = await listConsumerGroupsIn(cfg, hub);
  const have = new Set(existing.map((c) => (c.name || '').toLowerCase()));
  const missing = consumerGroups.filter((cg) => !have.has(cg.toLowerCase()));
  const cap = EVENT_HUBS_STANDARD_MAX_CONSUMER_GROUPS_PER_HUB;
  if (missing.length && existing.length + missing.length > cap) {
    throw new EventHubConsumerGroupCapError(hub, existing.length, missing.length, cap);
  }
  const createdConsumerGroups: string[] = [];
  for (const cg of missing) {
    try {
      await createConsumerGroupIn(cfg, hub, cg, 'Loom eventstream slice (#5614)');
    } catch (e) {
      if (isConsumerGroupQuotaFailure(e)) {
        throw new EventHubConsumerGroupCapError(hub, existing.length + createdConsumerGroups.length, missing.length - createdConsumerGroups.length, cap);
      }
      throw e;
    }
    createdConsumerGroups.push(cg);
    steps?.push(`Created consumer group '${cg}' on '${hub}'.`);
  }
  return { hubCreated, createdConsumerGroups };
}
