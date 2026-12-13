/**
 * #5614 item 5 - EVENT HUBS SPILL-OVER ALLOCATOR.
 *
 * Eventstreams share ONE Event Hub per workspace (`loom-ws-<ws>`). Event Hubs
 * Standard caps a namespace at 10 hubs and a hub at 20 consumer groups
 * ($Default counts), so "one hub per workspace" cannot hold forever, and the
 * Commercial Loom namespace was measured ALREADY at 10/10 hubs (legacy per-item
 * hubs). This module turns the pure placement (`resolveEventstreamHubPlacement`)
 * into a CONCRETE `{namespace, hub, sinkHub}`:
 *
 *   1. STICKY - an item whose state already records a shared hub is never
 *      re-placed (its consumer groups already live there).
 *   2. Otherwise hubs are tried in order `<base>`, `<base>-2`, `<base>-3` ...
 *      A hub fits when its existing consumer-group count plus the item's
 *      MISSING groups is <= EH_STANDARD_MAX_CONSUMER_GROUPS. All of an item's
 *      groups go on ONE hub.
 *   3. A hub that does not exist yet is created in the first namespace with
 *      room: main, then each `LOOM_EVENTHUB_SPILL_NAMESPACES` entry in order.
 *      Room = hubs + slots needed <= EH_STANDARD_MAX_HUBS, where the slots are
 *      the hub itself plus its `-out` sink ONLY when the item actually needs a
 *      sink hub (an Event Hub destination) and that sink does not exist.
 *
 * SINK DECISION: sinks are PER SHARED HUB (`<hub>-out`, in the hub's own
 * namespace) - see `sinkHubForSharedHub`.
 *
 * Every error is TRUE (deploy-integrity.md R7): exhaustion names the cap that
 * was hit; an ARM READ failure is "could not read" - never a "full" claim.
 *
 * Server-only.
 */
import {
  EventHubConsumerGroupCapError,
  listConsumerGroupsIn,
  listEventHubsIn,
  readEventHubsConfig,
  type EventHubsConfig,
} from './eventhubs-client';
import {
  eventstreamRecordedHub,
  eventstreamRecordedNamespace,
  sharedWorkspaceHubOrdinal,
  sharedWorkspaceSpillHubName,
  sinkHubForSharedHub,
  type EventstreamHubPlacement,
} from './backing-name';

/** Event Hubs Standard: hubs per namespace. */
export const EH_STANDARD_MAX_HUBS = 10;
/** Event Hubs Standard: consumer groups per hub, `$Default` included. */
export const EH_STANDARD_MAX_CONSUMER_GROUPS = 20;

export const EH_CAPACITY_EXHAUSTED = 'eventhubs_capacity_exhausted';
export const EH_CAPACITY_UNREADABLE = 'eventhubs_capacity_unreadable';

/**
 * The capacity-exhausted remedy, TRUE for whichever situation produced it
 * (deploy-integrity.md R7). With spill namespaces configured, raising the root
 * param adds another. With NONE configured the Console cannot tell WHY (count 0,
 * a customer-owned adopted namespace the platform deliberately leaves alone, or a
 * deploy that has not landed yet), so it states only what it observed and the
 * rule the deploy applies, instead of telling the operator to raise a count that
 * may be a no-op for their namespace (#5614 item 5c). Ends so that the caller's
 * `or delete unused Event Hubs ...` clause continues the sentence.
 */
export function spillRemedy(configured: number): string {
  if (configured > 0) {
    return `Remedy: ${configured} spill namespace(s) are configured now; `
      + 'raise the ROOT parameter `eventHubSpillNamespaceCount` (declared in platform/fiab/bicep/main.bicep, default 1, max 8; it is not set in any params/*.bicepparam file, so add `param eventHubSpillNamespaceCount = <n>` to the param file you deploy with, e.g. platform/fiab/bicep/params/commercial-full.bicepparam, or pass it on the command line) and redeploy so another namespace is added to LOOM_EVENTHUB_SPILL_NAMESPACES, ';
  }
  return 'Remedy: NO spill namespace is configured on this Console (LOOM_EVENTHUB_SPILL_NAMESPACES is empty). '
    + 'The deploy adds spill namespaces (root parameter `eventHubSpillNamespaceCount`, default 1) only beside a namespace Loom provisioned, or beside an ADOPTED namespace Loom owns: its resource group is named `rg-csa-loom-*`, or the adopt entry sets `eventhubs.extra.spill` to "true". '
    + 'A customer-owned adopted namespace gets no spill namespace, so raising the count does nothing for it: ';
}

/** The configured spill namespaces, in order (`LOOM_EVENTHUB_SPILL_NAMESPACES`, comma list). */
export function spillNamespacesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of String(env.LOOM_EVENTHUB_SPILL_NAMESPACES || '').split(',')) {
    const n = raw.trim();
    if (n && !seen.has(n.toLowerCase())) {
      seen.add(n.toLowerCase());
      out.push(n);
    }
  }
  return out;
}

/**
 * Every shared hub is full (or every namespace is out of hub slots). A
 * subclass of the per-hub cap error so every existing handler that maps
 * `EventHubConsumerGroupCapError` (routes, the installer) maps this too, with
 * its own stable `code`.
 */
export class EventHubsCapacityExhaustedError extends EventHubConsumerGroupCapError {
  readonly capKind: 'hubs_per_namespace' | 'consumer_groups_per_hub';
  readonly namespacesChecked: string[];
  constructor(init: {
    hub: string;
    capKind: 'hubs_per_namespace' | 'consumer_groups_per_hub';
    namespacesChecked: string[];
    detail: string;
    needed: number;
  }) {
    const cap = init.capKind === 'hubs_per_namespace' ? EH_STANDARD_MAX_HUBS : EH_STANDARD_MAX_CONSUMER_GROUPS;
    super(init.hub, 0, init.needed, cap);
    this.name = 'EventHubsCapacityExhaustedError';
    this.code = EH_CAPACITY_EXHAUSTED;
    this.capKind = init.capKind;
    this.namespacesChecked = init.namespacesChecked;
    this.message = init.detail;
  }
}

export const EH_NAMESPACE_NOT_CONFIGURED = 'eventhubs_namespace_not_configured';

/**
 * The item records an Event Hubs namespace that is neither the main namespace
 * nor in LOOM_EVENTHUB_SPILL_NAMESPACES. Falling back to main would silently
 * orphan the item's data (its hub + consumer groups live in the recorded
 * namespace), so this is a classified error, never a fallback. 409, not
 * retryable: a retry changes nothing until the namespace is configured again.
 */
export class EventHubsNamespaceNotConfiguredError extends EventHubConsumerGroupCapError {
  constructor(readonly namespace: string, readonly configured: string[]) {
    super(namespace, 0, 0);
    this.name = 'EventHubsNamespaceNotConfiguredError';
    this.code = EH_NAMESPACE_NOT_CONFIGURED;
    this.message =
      `This eventstream's data is in Event Hubs namespace '${namespace}', which is no longer configured on this Console `
      + `(configured: ${configured.length ? configured.map((n) => `'${n}'`).join(', ') : 'none'}; main namespace plus LOOM_EVENTHUB_SPILL_NAMESPACES). `
      + 'Nothing was read or created, and the Console did NOT fall back to the main namespace because that would orphan the stream\'s hub and consumer groups. '
      + `Remedy: restore '${namespace}' in LOOM_EVENTHUB_SPILL_NAMESPACES (keep eventHubSpillNamespaceCount at or above its previous value) and redeploy.`;
  }
}

/**
 * The namespaces could not be READ, so capacity is UNKNOWN. Deliberately not a
 * capacity error: nothing was established about being full.
 */
export class EventHubsCapacityUnreadableError extends Error {
  readonly status = 503;
  readonly code = EH_CAPACITY_UNREADABLE;
  constructor(readonly namespace: string, readonly cause: unknown) {
    const status = (cause as { status?: number } | null)?.status;
    super(
      `Could not read Event Hubs namespace '${namespace}'${status ? ` (ARM ${status})` : ''}: ${cause instanceof Error ? cause.message : String(cause)}. `
      + 'Capacity was NOT determined, so no hub was chosen and nothing was created; this is not a capacity failure. '
      + 'Check the Console identity can read the namespace (Contributor / Azure Event Hubs Data Owner) and retry.',
    );
    this.name = 'EventHubsCapacityUnreadableError';
  }
}

/** True for the allocator's classified, TRUE-message errors (routes map them to their own status + code). */
export function isClassifiedEventHubsPlacementError(e: unknown): e is Error & { code: string; status: number } {
  const code = (e as { code?: unknown } | null)?.code;
  return e instanceof Error
    && (code === EH_CAPACITY_EXHAUSTED || code === EH_CAPACITY_UNREADABLE || code === EH_NAMESPACE_NOT_CONFIGURED)
    && typeof (e as { status?: unknown }).status === 'number';
}

export interface EventHubsAllocatorDeps {
  listHubs(cfg: EventHubsConfig): Promise<Array<{ name: string }>>;
  listConsumerGroups(cfg: EventHubsConfig, hub: string): Promise<Array<{ name: string }>>;
}

const realDeps: EventHubsAllocatorDeps = {
  listHubs: (cfg) => listEventHubsIn(cfg),
  listConsumerGroups: (cfg, hub) => listConsumerGroupsIn(cfg, hub),
};

export interface EventHubAllocation {
  namespace: string;
  /** The ARM coordinates of `namespace` (same subscription + RG as main). */
  cfg: EventHubsConfig;
  hub: string;
  /** `<hub>-out`, in the same namespace. */
  sinkHub: string;
  /** True when the item's recorded hub was verified to exist and reused (never re-placed). */
  sticky: boolean;
  /** True when `hub` does not exist yet and the caller will create it. */
  hubIsNew: boolean;
}

export interface AllocateInput {
  workspaceId: string;
  itemId: string;
  /** The item's current state (recorded hub / namespace). */
  state?: Record<string, unknown> | null;
  /** The SHARED placement from `resolveEventstreamHubPlacement` (its `consumerGroups` is the item's slice). */
  placement: EventstreamHubPlacement;
  /** The main namespace's coordinates (default: `readEventHubsConfig()`). */
  main?: EventHubsConfig;
  /** Spill namespaces, in order (default: `LOOM_EVENTHUB_SPILL_NAMESPACES`). */
  spillNamespaces?: readonly string[];
  /** True when the item needs its `-out` sink hub (an Event Hub destination behind a transform). */
  needsSinkHub?: boolean;
  deps?: EventHubsAllocatorDeps;
}

/** The namespaces an item may legitimately live in: main, then spill, in order. */
function namespaceConfigs(main: EventHubsConfig, spill: readonly string[]): EventHubsConfig[] {
  const out: EventHubsConfig[] = [main];
  for (const ns of spill) {
    if (!out.some((c) => c.namespace.toLowerCase() === ns.toLowerCase())) out.push({ ...main, namespace: ns });
  }
  return out;
}

/**
 * The ARM coordinates for the item's recorded namespace, or the configured main
 * namespace when none is recorded. A recorded namespace that is neither main nor
 * a configured spill namespace THROWS `EventHubsNamespaceNotConfiguredError`
 * (item state is user-writable: it must not redirect the Console's ARM /
 * data-plane token to an arbitrary namespace, and a silent fall back to main
 * would orphan the item's data).
 * Legacy and dedicated items record the main namespace, so they keep today's.
 */
export function eventHubsConfigForItem(
  state: Record<string, unknown> | null | undefined,
  opts: { main?: EventHubsConfig; spillNamespaces?: readonly string[] } = {},
): EventHubsConfig {
  const main = opts.main ?? readEventHubsConfig();
  const recorded = eventstreamRecordedNamespace(state);
  if (!recorded) return main;
  const all = namespaceConfigs(main, opts.spillNamespaces ?? spillNamespacesFromEnv());
  const hit = all.find((c) => c.namespace.toLowerCase() === recorded.toLowerCase());
  if (!hit) throw new EventHubsNamespaceNotConfiguredError(recorded, all.map((c) => c.namespace));
  return hit;
}

/**
 * The namespace override for the DATA-PLANE client (send / peek): the item's
 * recorded namespace when it is main or a configured spill namespace, else
 * `undefined` when none is recorded. A recorded namespace that is no longer
 * configured throws `EventHubsNamespaceNotConfiguredError` (never a fallback).
 */
export function eventHubsNamespaceForItem(
  state: Record<string, unknown> | null | undefined,
  opts: { mainNamespace?: string; spillNamespaces?: readonly string[] } = {},
): string | undefined {
  const recorded = eventstreamRecordedNamespace(state);
  if (!recorded) return undefined;
  const main = (opts.mainNamespace ?? process.env.LOOM_EVENTHUB_NAMESPACE ?? '').trim();
  const allowed = [main, ...(opts.spillNamespaces ?? spillNamespacesFromEnv())].filter(Boolean);
  const hit = allowed.find((n) => n.toLowerCase() === recorded.toLowerCase());
  if (!hit) throw new EventHubsNamespaceNotConfiguredError(recorded, allowed);
  return hit;
}

async function guarded<T>(namespace: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new EventHubsCapacityUnreadableError(namespace, e);
  }
}

/**
 * Choose the concrete hub + namespace for an item on the SHARED placement.
 * See the module header for the rules.
 */
export async function allocateEventstreamHub(input: AllocateInput): Promise<EventHubAllocation> {
  const { placement, workspaceId } = input;
  if (placement.mode !== 'shared') {
    throw new Error(`allocateEventstreamHub: only a shared placement is allocated (got '${placement.mode}').`);
  }
  const main = input.main ?? readEventHubsConfig();
  const spill = input.spillNamespaces ?? spillNamespacesFromEnv();
  const nsList = namespaceConfigs(main, spill);

  // 1. STICKY: already on one of this workspace's shared hubs -> never re-place.
  //    Only an EXISTING recorded hub is reused: `transportHub` is user-writable,
  //    so `<base>-9999` must never make the server create an arbitrary ordinal.
  //    A recorded hub that does not exist falls through to normal placement.
  //    A recorded namespace that is no longer configured THROWS (never main).
  const deps = input.deps ?? realDeps;
  const recordedHub = eventstreamRecordedHub(input.state);
  if (recordedHub && sharedWorkspaceHubOrdinal(recordedHub, workspaceId) !== null) {
    const cfg = eventHubsConfigForItem(input.state, { main, spillNamespaces: spill });
    const existing = await guarded(cfg.namespace, () => deps.listHubs(cfg));
    if (existing.some((h) => String(h.name || '').toLowerCase() === recordedHub.toLowerCase())) {
      return { namespace: cfg.namespace, cfg, hub: recordedHub, sinkHub: sinkHubForSharedHub(recordedHub), sticky: true, hubIsNew: false };
    }
  }

  const slice = input.placement.consumerGroups;
  const needsSink = input.needsSinkHub === true;

  // One item alone can never exceed a hub: $Default + its groups must fit in 20.
  if (1 + slice.length > EH_STANDARD_MAX_CONSUMER_GROUPS) {
    throw new EventHubsCapacityExhaustedError({
      hub: sharedWorkspaceSpillHubName(workspaceId, 1),
      capKind: 'consumer_groups_per_hub',
      namespacesChecked: [],
      needed: slice.length,
      detail:
        `This eventstream needs ${slice.length} consumer group(s) (one for its Stream Analytics input plus one per destination) and every Event Hub also holds $Default, `
        + `which exceeds the Standard-tier cap of ${EH_STANDARD_MAX_CONSUMER_GROUPS} consumer groups per event hub, so no single hub - shared or dedicated - can hold it. `
        + 'Remedy: remove destinations from this eventstream, or split it into two eventstreams. '
        + 'Raising eventHubSpillNamespaceCount does not help: all of an item\'s groups must be on one hub.',
    });
  }

  // 2. Read every namespace up front (a failure in ANY of them is "could not read").
  const hubsByNs = new Map<string, Set<string>>();
  for (const c of nsList) {
    const hubs = await guarded(c.namespace, () => deps.listHubs(c));
    hubsByNs.set(c.namespace.toLowerCase(), new Set(hubs.map((h) => String(h.name || '').toLowerCase())));
  }

  const wanted = new Set(slice.map((g) => g.toLowerCase()));
  let sawFullHub = false;
  let tripped: { hub: string; used: number } | null = null;

  for (let n = 1; ; n++) {
    const hub = sharedWorkspaceSpillHubName(workspaceId, n);
    const sink = sinkHubForSharedHub(hub);
    const holders = nsList.filter((c) => hubsByNs.get(c.namespace.toLowerCase())!.has(hub.toLowerCase()));

    // 2a. The hub exists: does the item's slice fit?
    for (const c of holders) {
      const names = hubsByNs.get(c.namespace.toLowerCase())!;
      const cgs = await guarded(c.namespace, () => deps.listConsumerGroups(c, hub));
      const have = new Set(cgs.map((g) => String(g.name || '').toLowerCase()));
      const missing = [...wanted].filter((g) => !have.has(g)).length;
      const cgOk = cgs.length + missing <= EH_STANDARD_MAX_CONSUMER_GROUPS;
      const sinkSlot = needsSink && !names.has(sink.toLowerCase()) ? 1 : 0;
      const hubsOk = names.size + sinkSlot <= EH_STANDARD_MAX_HUBS;
      if (cgOk && hubsOk) {
        return { namespace: c.namespace, cfg: c, hub, sinkHub: sink, sticky: false, hubIsNew: false };
      }
      if (!cgOk) { sawFullHub = true; tripped ??= { hub, used: cgs.length }; }
    }
    if (holders.length > 0) continue; // this ordinal is taken; try the next hub name

    // 2b. The hub is new: first namespace with room for it (and its sink if needed).
    const slots = 1 + (needsSink ? 1 : 0);
    for (const c of nsList) {
      const names = hubsByNs.get(c.namespace.toLowerCase())!;
      if (names.size + slots <= EH_STANDARD_MAX_HUBS) {
        return { namespace: c.namespace, cfg: c, hub, sinkHub: sink, sticky: false, hubIsNew: true };
      }
    }

    // 3. No namespace has room for a new hub: exhausted.
    const counts = nsList.map((c) => `'${c.namespace}' ${hubsByNs.get(c.namespace.toLowerCase())!.size}/${EH_STANDARD_MAX_HUBS} hubs`).join(', ');
    const sinkNote = needsSink ? ' (a new hub plus its -out sink needs 2 free hub slots)' : '';
    throw new EventHubsCapacityExhaustedError({
      hub,
      capKind: 'hubs_per_namespace',
      namespacesChecked: nsList.map((c) => c.namespace),
      needed: slice.length,
      detail:
        `No Event Hub is available for this eventstream. `
        + (sawFullHub
          ? `The workspace's existing shared hub(s) cannot take its ${slice.length} consumer group(s) (Standard-tier cap ${EH_STANDARD_MAX_CONSUMER_GROUPS} per hub, $Default included; '${tripped!.hub}' holds ${tripped!.used}), and `
          : '')
        + `no Event Hubs namespace has room for a new hub${sinkNote}: ${counts} (Standard-tier cap ${EH_STANDARD_MAX_HUBS} hubs per namespace). `
        + spillRemedy(spill.length)
        + 'or delete unused Event Hubs (legacy per-item hubs count against the cap). '
        + '"Dedicated Event Hub" for this eventstream also needs a free hub slot, so it helps only after one is freed.',
    });
  }
}
