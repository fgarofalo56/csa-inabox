/**
 * AUTO-BIND PROVIDERS — the concrete Azure backings, one per Loom item family.
 *
 * Each provider teaches the engine (`./auto-bind`) four service-specific things
 * and nothing else:
 *
 *   backingNameFor  the deterministic name (delegated to `./backing-name`)
 *   preflight       can we reach the service, and at what coordinates
 *   probe           does an object of this name exist  (MUST NOT create)
 *   create          make it                            (only when probe said no)
 *
 * …plus one OPTIONAL fifth, added by #3549:
 *
 *   seedFromContent author the item's OWN content into the object `create` just
 *                   made (delegated to `./auto-bind-seed`, which in turn calls
 *                   the INSTALLER's seeder so the two cannot diverge)
 *
 * Idempotency, self-heal, drift detection and outcome classification are the
 * ENGINE's job. A provider that implements the four hooks correctly gets all of
 * those for free and cannot get them wrong — which is the whole point of the
 * seam, given that the five pre-existing per-item provisioners each re-derived
 * this logic (and its naming) independently.
 *
 * ---------------------------------------------------------------------------
 * SEEDING DISCIPLINE (#3549 — "the empty twin")
 * ---------------------------------------------------------------------------
 * `create` deliberately makes an EMPTY object, which is right for a blank item
 * the user just made from the catalog picker. It is WRONG for an item that
 * already carries authored content — a bundle install stamps the graph onto
 * `state.content` and then config-gates before authoring the Azure object, so
 * the first open found nothing, created an empty object, bound to it, and
 * reported healthy forever. Live: 36 of 41 ADF pipelines had `activities: []`.
 *
 * So every provider whose backing object can hold bundle content implements
 * `seedFromContent`. That is ALL FIVE below, and the coverage test in
 * `__tests__/auto-bind-seed.test.ts` FAILS if a provider is registered without
 * it and without a documented reason — the enumeration is mechanical, not
 * eyeballed.
 *
 * ---------------------------------------------------------------------------
 * PREFLIGHT DISCIPLINE (auto-bind-by-default §5 — "Infra prerequisites are
 * DEPLOYED, not requested"). A provider must NOT report `unavailable` for a
 * value the platform could have discovered. The ADF provider is the worked
 * example: when `LOOM_ADF_NAME` is unset it does NOT gate — it queries Azure
 * Resource Graph for a factory the identity can already see (bicep deploys one
 * in every real estate; only the env plumbing was missing). `unavailable` is
 * reserved for facts a retry and a lookup genuinely cannot change: no resource
 * of that kind exists anywhere the identity can read, or the identity is denied.
 *
 * ---------------------------------------------------------------------------
 * COVERAGE — the honest table
 * ---------------------------------------------------------------------------
 * COVERED here (all five seed their content):
 *   data-pipeline / adf-pipeline     → ADF pipeline           (adf-client)
 *   data-pipeline / synapse-pipeline → Synapse pipeline       (synapse-dev-client)
 *   eventstream                      → Event Hubs entity      (eventhubs-client)
 *   eventhouse / kql-database        → ADX database           (kusto-client)
 *   lakehouse                        → ADLS Delta root        (adls-client)
 *
 * NOT covered, deliberately, with the reason:
 *   warehouse  — the Azure-native backing is a Synapse DEDICATED SQL pool.
 *                Creating one is a multi-minute ARM provision that bills from
 *                the moment it exists, so it falls squarely in the rule's
 *                "cost-material opt-in" carve-out. Today every warehouse item
 *                shares the one pool named by `LOOM_SYNAPSE_DEDICATED_POOL`,
 *                and the warehouse provisioner creates no per-item object at
 *                all — so there is no name to bind. Binding a warehouse to a
 *                per-item SCHEMA in the shared pool is the right design and is
 *                a separate change.
 *   notebook   — the backing is a Synapse/Databricks notebook ARTIFACT whose
 *                creation requires the notebook CONTENT (cells, language,
 *                attached pool). An empty artifact created at item-create time
 *                would be overwritten by the first save, so the binding is
 *                correctly established at save, not at open. Its editor already
 *                opens on the real surface, so it is not a #2942-class dead end.
 *
 * Server-only.
 */
import {
  EVENT_HUB_NAME_RULES,
  sanitizeBackingName,
  safePipelineName, suffixedArtifactName,
  safeAdlsRelPath,
  lakehouseItemRootPath,
  lakehouseContainerOrder,
  isLakehouseItemRootOf,
  resolveEventstreamHubPlacement,
  sharedWorkspaceHubOrdinal,
  eventstreamItemConsumerGroups,
  eventstreamDestinationNames,
  eventstreamRecordedHub,
  eventstreamDedicatedOptIn,
} from './backing-name';
import {
  KqlWorkspaceDbError,
  isWorkspaceDatabaseName,
  dedicatedKqlDatabaseName,
  kqlDedicatedOptIn,
  kqlReceiptDatabase,
  kqlRecordedDatabase,
  resolveKqlPlacement,
  sharedKqlReceipt,
  workspaceDatabaseName,
} from './kql-workspace-db';
import {
  ADF_FACTORY_BINDING_KEY, FACTORY_NOT_CONNECTED, factoryKey, isConnectedFactory, isDeploymentFactory,
} from './adf-factory-context';
import { DEFAULT_PIPELINE_RUNTIME } from '@/lib/components/pipeline/types';
import type { AutoBindContext, AutoBindPreflight, AutoBindProvider } from './auto-bind';

/** Read a string off the item's state bag. */
function stateString(ctx: AutoBindContext, key: string): string | null {
  const v = ctx.state?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** Attach an HTTP status to a thrown error so the engine can classify it. */
function statusError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

/** True when an ARM/data-plane throw means "no such object" rather than a fault. */
function isNotFound(e: unknown): boolean {
  const status = (e as { status?: number; statusCode?: number })?.status
    ?? (e as { statusCode?: number })?.statusCode;
  if (status === 404) return true;
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return msg.includes(' 404') || msg.includes('notfound') || msg.includes('not found');
}

// ===========================================================================
// data-pipeline → Azure Data Factory pipeline   (the #2942 headline)
// ===========================================================================

/**
 * Which pipeline backend a `data-pipeline` item uses.
 *
 * The route slug decides when there is one: an item opened through
 * `/api/items/adf-pipeline/…` is on ADF, through `/api/items/synapse-pipeline/…`
 * on Synapse. That is the OPEN path.
 *
 * The CREATE path has no slug, and getting its default wrong is not cosmetic —
 * it creates the backing object in a service the editor never calls, leaving the
 * user on an empty canvas while a stray pipeline sits in the other backend. A
 * `data-pipeline` item opens `DataPipelineEditor`, which starts on
 * `DEFAULT_PIPELINE_RUNTIME` and delegates to `AdfPipelineEditor` /
 * `SynapsePipelineEditor` accordingly — so the create-time default is READ FROM
 * THAT CONSTANT rather than restated here, and the two cannot drift.
 *
 * `LOOM_PIPELINE_BACKEND` still overrides, with one exception: the value
 * `'fabric'` (legal for the INSTALL path, `provisioning-engine.resolveTarget`)
 * never selects a Fabric backing here. Per `no-fabric-dependency.md` the
 * Azure-native path is the default and Fabric is opt-in per item, so a
 * tenant-wide `fabric` setting falls through to the Azure-native default.
 */
function pipelineBackend(ctx: AutoBindContext): 'adf' | 'synapse' {
  if (ctx.slugHint === 'adf-pipeline' || ctx.itemType === 'adf-pipeline') return 'adf';
  if (ctx.slugHint === 'synapse-pipeline' || ctx.itemType === 'synapse-pipeline') return 'synapse';
  const env = process.env.LOOM_PIPELINE_BACKEND;
  if (env === 'adf' || env === 'synapse') return env;
  return DEFAULT_PIPELINE_RUNTIME === 'synapse' ? 'synapse' : 'adf';
}

export const adfPipelineAutoBind: AutoBindProvider = {
  provider: 'adf-pipeline',
  itemTypes: ['data-pipeline', 'adf-pipeline'],

  claims: (ctx) => pipelineBackend(ctx) === 'adf',

  // EXACTLY the call `lib/install/provisioners/adf-pipeline.ts` makes —
  // fallback string included — so attach-if-exists finds the installer's
  // pipeline instead of creating a duplicate.
  backingNameFor: (ctx) => {
    const name = safePipelineName(ctx.displayName, 'loom-adf-pipeline');
    return { name, sanitized: name !== ctx.displayName };
  },

  /**
   * Resolve the factory to bind against, in the order that avoids ever asking
   * the user for something the platform can find:
   *
   *   1. A factory the item is ALREADY pinned to (`state.factory*`) — a
   *      previously bound item keeps its factory across renames and redeploys.
   *      It must be the deployment's factory, the one the server recorded on
   *      the item, or the one discovery (step 3) returns; otherwise this is
   *      `unavailable` until a tenant admin connects the item to it.
   *   2. The env-pinned default (`LOOM_ADF_NAME` + sub + rg) when configured.
   *   3. DISCOVERY — the first factory Resource Graph can see in the resource
   *      groups of this deployment. Bicep deploys one; this finds it when the env plumbing is
   *      missing, instead of gating on `LOOM_ADF_NAME`.
   *
   * Only when all three come up empty is this genuinely `unavailable`, and then
   * the reason names the real remediation (deploy/grant), not an env var the
   * deploy should have set.
   */
  preflight: async (ctx): Promise<AutoBindPreflight> => {
    const pinnedName = stateString(ctx, 'factory');
    const pinnedSub = stateString(ctx, 'factorySubscriptionId');
    const pinnedRg = stateString(ctx, 'factoryResourceGroup');
    const pinned = { factoryName: pinnedName, subscriptionId: pinnedSub, resourceGroup: pinnedRg };
    const notConnected: AutoBindPreflight = { ok: false, kind: 'unavailable', reason: FACTORY_NOT_CONNECTED };
    const connected = isConnectedFactory(pinned, ctx.state);
    if (connected && pinnedName && pinnedSub && pinnedRg) {
      return { ok: true, coords: { factoryName: pinnedName, subscriptionId: pinnedSub, resourceGroup: pinnedRg } };
    }

    const { adfConfigGate, resolveFactoryCoords } = await import('./adf-client');
    if (!adfConfigGate()) {
      if (!connected) return notConnected;
      const c = resolveFactoryCoords();
      return {
        ok: true,
        coords: { factoryName: c.factoryName, subscriptionId: c.subscriptionId, resourceGroup: c.resourceGroup },
      };
    }

    const { discoverFirstResourceOfType } = await import('./resource-graph-coords');
    const { adminSubscriptionId, loomResourceGroupScopes } = await import('./loom-subscriptions');
    const adminSub = adminSubscriptionId();
    const found = await discoverFirstResourceOfType({
      resourceType: 'Microsoft.DataFactory/factories',
      within: adminSub ? loomResourceGroupScopes(adminSub) : [],
    });
    if (found) {
      const coords = { factoryName: found.name, subscriptionId: found.subscriptionId, resourceGroup: found.resourceGroup };
      return connected || factoryKey(pinned) === factoryKey(coords) ? { ok: true, coords } : notConnected;
    }
    return {
      ok: false,
      kind: 'unavailable',
      reason:
        'No Azure Data Factory is visible to the Loom identity in the resource groups of this deployment. '
        + 'Deploy one with platform/fiab/bicep/modules/landing-zone/adf.bicep, or grant the Console '
        + 'managed identity Reader on the resource group that holds it.',
      missing: 'Microsoft.DataFactory/factories',
    };
  },

  alternateNameFor: (ctx) => ({
    name: suffixedArtifactName(safePipelineName(ctx.displayName, 'loom-adf-pipeline'), ctx.itemId),
    sanitized: true,
  }),

  probe: async (name, coords, ctx) => {
    const { getPipeline } = await import('./adf-client');
    const { withFactoryOverride } = await import('./adf-factory-context');
    const factory = { factoryName: coords.factoryName, subscriptionId: coords.subscriptionId, resourceGroup: coords.resourceGroup };
    try {
      await withFactoryOverride(factory, () => getPipeline(name));
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
    // The pipeline the item is already bound to opens as it is; `isEmpty` and
    // the routes decide whether it may be changed.
    if (stateString(ctx, 'pipelineName') === name || stateString(ctx, 'adfPipelineName') === name) return true;
    // A pipeline this item did not create is neither attached nor seeded.
    const { itemOwnsAdfObject } = await import('@/lib/api/adf-ownership');
    const { NameInUseError } = await import('./created-objects');
    if (!(await withFactoryOverride(factory, () => itemOwnsAdfObject(ownerOf(ctx), 'pipeline', name)))) throw new NameInUseError('Data Factory pipeline', name);
    return true;
  },

  create: async (name, coords, ctx) => {
    const { upsertPipeline } = await import('./adf-client');
    const { createItemAdfPipeline } = await import('@/lib/api/adf-definition-access');
    const { withFactoryOverride } = await import('./adf-factory-context');
    await withFactoryOverride(
      { factoryName: coords.factoryName, subscriptionId: coords.subscriptionId, resourceGroup: coords.resourceGroup },
      // An EMPTY pipeline: the canvas opens on it immediately and the user
      // authors activities there. Seeding activities would fight the editor.
      //
      // For an item that ALREADY has an authored graph (a bundle install whose
      // provisioner config-gated), `seedFromContent` below fills this in right
      // after — see #3549. Creating empty first keeps `create` a single
      // idempotent PUT that cannot half-succeed.
      () => createItemAdfPipeline(ownerOf(ctx), name, (n) => upsertPipeline(n, { name: n, properties: { activities: [] } })),
    );
  },

  /**
   * #3549. Author the bundle's activity graph into the pipeline we just made,
   * inside the SAME factory override, so a bundle-installed pipeline whose
   * install was gated opens on its real activities instead of an empty twin.
   */
  seedFromContent: async (name, coords, ctx) => {
    const { seedPipelineFromContent } = await import('./auto-bind-seed');
    const { withFactoryOverride } = await import('./adf-factory-context');
    return withFactoryOverride(
      { factoryName: coords.factoryName, subscriptionId: coords.subscriptionId, resourceGroup: coords.resourceGroup },
      () => seedPipelineFromContent('adf', name, ctx),
    );
  },

  /**
   * #3549 (review BLOCKER 3). Is the live pipeline an EMPTY twin?
   *
   * `probe` above only answers "does a pipeline of this name exist", which is
   * exactly why the reported population stayed broken: an already-empty
   * pipeline probes TRUE, takes the `via:'existing'` path, and is never seeded.
   * This lets the engine repair it — and retry a seed that previously failed.
   *
   * Fails CLOSED: any error means we could not establish that it is empty, and
   * the engine must not overwrite on a guess. A pipeline that is not the item's
   * is never filled.
   */
  isEmpty: async (name, coords, ctx) => {
    const { getPipeline } = await import('./adf-client');
    const { itemOwnsAdfObject } = await import('@/lib/api/adf-ownership');
    const { withFactoryOverride } = await import('./adf-factory-context');
    try {
      const p: any = await withFactoryOverride(
        { factoryName: coords.factoryName, subscriptionId: coords.subscriptionId, resourceGroup: coords.resourceGroup },
        async () => ((await itemOwnsAdfObject(ownerOf(ctx), 'pipeline', name)) ? getPipeline(name) : null),
      );
      const activities = p?.properties?.activities;
      return Array.isArray(activities) && activities.length === 0;
    } catch {
      return false;
    }
  },

  /**
   * The keys `resolveBinding` (lib/azure/pipeline-binding.ts) already reads, so
   * every existing per-item route — GET/PUT/run/runs/debug/validate/triggers/
   * copilot — resolves an auto-bound item with no change whatsoever.
   */
  stateKeys: (name, coords) => ({
    pipelineName: name,
    factory: coords.factoryName,
    factorySubscriptionId: coords.subscriptionId,
    factoryResourceGroup: coords.resourceGroup,
    // A discovered factory is not the env-pinned one, so the server records it.
    ...(isDeploymentFactory(coords) ? {} : { [ADF_FACTORY_BINDING_KEY]: factoryKey(coords) }),
  }),

  /** Adopt a pre-existing hand-bound / installer-provisioned pipeline. */
  existingBinding: (ctx) => stateString(ctx, 'pipelineName') || stateString(ctx, 'adfPipelineName'),

  // #5624 - teardown receipt (only for a pipeline Loom CREATED). The factory is
  // recorded so the delete targets the factory the pipeline lives in.
  receiptIds: (name, coords) => ({
    pipelineName: name,
    backend: 'adf',
    factoryName: coords.factoryName,
    factorySubscriptionId: coords.subscriptionId,
    factoryResourceGroup: coords.resourceGroup,
  }),
};

// ===========================================================================
// data-pipeline → Synapse pipeline (the no-fabric-dependency DEFAULT backend)
// ===========================================================================

export const synapsePipelineAutoBind: AutoBindProvider = {
  provider: 'synapse-pipeline',
  itemTypes: ['data-pipeline', 'synapse-pipeline'],

  claims: (ctx) => pipelineBackend(ctx) === 'synapse',

  // EXACTLY the call `lib/install/provisioners/synapse-pipeline.ts` makes.
  backingNameFor: (ctx) => {
    const name = safePipelineName(ctx.displayName, 'loom-synapse-pipeline');
    return { name, sanitized: name !== ctx.displayName };
  },

  /**
   * Synapse has no discovery fallback equivalent to ADF's: the dev-plane host
   * is derived from the workspace NAME, and picking an arbitrary workspace out
   * of the estate would silently write pipelines into someone else's analytics
   * workspace. So an unset `LOOM_SYNAPSE_WORKSPACE` is a real gate — but note
   * it is only reachable when the item is explicitly on the Synapse backend;
   * the ADF path above never needs it.
   */
  preflight: async (): Promise<AutoBindPreflight> => {
    const { synapseConfigGate } = await import('./synapse-dev-client');
    const gate = synapseConfigGate();
    if (gate) {
      return {
        ok: false,
        kind: 'unavailable',
        reason:
          `The Synapse workspace this pipeline backend targets is not wired into the Console (${gate.missing}). `
          + 'Deploy it with platform/fiab/bicep/modules/data/synapse.bicep, or switch this item to the '
          + 'Azure Data Factory backend, which the platform can discover automatically.',
        missing: gate.missing,
      };
    }
    return { ok: true, coords: { workspace: process.env.LOOM_SYNAPSE_WORKSPACE || '' } };
  },

  alternateNameFor: (ctx) => ({
    name: suffixedArtifactName(safePipelineName(ctx.displayName, 'loom-synapse-pipeline'), ctx.itemId),
    sanitized: true,
  }),

  probe: async (name, _coords, ctx) => {
    const { getPipeline } = await import('./synapse-dev-client');
    try {
      await getPipeline(name);
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
    // The pipeline the item is already bound to opens as it is; `isEmpty` and
    // the routes decide whether it may be changed.
    if (stateString(ctx, 'pipelineName') === name) return true;
    // A pipeline this item did not create is neither attached nor seeded.
    const { itemOwnsArtifact, NameInUseError } = await import('./created-objects');
    if (!(await itemOwnsArtifact(ownerOf(ctx), 'synapse-pipeline', name))) throw new NameInUseError('Synapse pipeline', name);
    return true;
  },

  create: async (name, _coords, ctx) => {
    const { upsertPipeline } = await import('./synapse-dev-client');
    const { createItemSynapsePipeline } = await import('@/lib/api/synapse-access');
    await createItemSynapsePipeline(ownerOf(ctx), name, (n) => upsertPipeline(n, { name: n, properties: { activities: [] } } as never));
  },

  /** #3549 — see the ADF twin above. */
  seedFromContent: async (name, _coords, ctx) => {
    const { seedPipelineFromContent } = await import('./auto-bind-seed');
    return seedPipelineFromContent('synapse', name, ctx);
  },

  /** #3549 (review BLOCKER 3) — see the ADF twin. Fails CLOSED, also for a pipeline that is not the item's. */
  isEmpty: async (name, _coords, ctx) => {
    const { getPipeline } = await import('./synapse-dev-client');
    const { itemOwnsArtifact } = await import('./created-objects');
    try {
      if (!(await itemOwnsArtifact(ownerOf(ctx), 'synapse-pipeline', name))) return false;
      const p: any = await getPipeline(name);
      const activities = p?.properties?.activities;
      return Array.isArray(activities) && activities.length === 0;
    } catch {
      return false;
    }
  },

  stateKeys: (name, coords) => ({
    pipelineName: name,
    ...(coords.workspace ? { workspace: coords.workspace } : {}),
  }),

  existingBinding: (ctx) => stateString(ctx, 'pipelineName'),

  /** #5624 - teardown receipt (only for a pipeline Loom CREATED). */
  receiptIds: (name) => ({ pipelineName: name, backend: 'synapse' }),
};

// ===========================================================================
// eventstream → the SHARED workspace Event Hub + this item's consumer groups
// (#5614, `.claude/rules/shared-by-default.md`); an own hub only on the
// dedicated opt-in or for a legacy item that already has one.
// ===========================================================================

/** The item, as `./created-objects` reads it. */
const ownerOf = (ctx: AutoBindContext) => ({ id: ctx.itemId, workspaceId: ctx.workspaceId, state: ctx.state });

/** The placement the provider and the stand-up share (one pure decision in `./backing-name`). */
function eventstreamPlacement(ctx: AutoBindContext) {
  return resolveEventstreamHubPlacement({
    itemId: ctx.itemId,
    displayName: ctx.displayName,
    workspaceId: ctx.workspaceId,
    state: ctx.state,
  });
}

/** True when `name` is one of THIS workspace's shared hubs (`<base>` or a spill `<base>-N`; not merely `loom-ws-`-shaped). */
function isThisWorkspacesSharedHub(name: string, ctx: AutoBindContext): boolean {
  return sharedWorkspaceHubOrdinal(name, ctx.workspaceId) !== null;
}

/**
 * #5614 item 5 - the spill allocator's concrete choice for THIS bind. Decided
 * (async, may read ARM) in `preflight`, read back by the sync `backingNameFor`
 * through the engine's own ctx object. Absent (e.g. a name-only caller that
 * never ran preflight) -> the placement's sync hub.
 */
const eventstreamAllocations = new WeakMap<AutoBindContext, { hub: string }>();

/** The item's slice on the shared hub, from its persisted topology. */
function eventstreamSlice(ctx: AutoBindContext): string[] {
  return eventstreamItemConsumerGroups(ctx.itemId, eventstreamDestinationNames(ctx.state));
}

export const eventstreamAutoBind: AutoBindProvider = {
  provider: 'eventstream',
  itemTypes: ['eventstream'],

  /**
   * Shared workspace hub by default; the display-name hub only when the
   * server-owned receipt opted into dedicated (or a legacy own hub exists, which
   * `existingBinding` adopts before this target is ever consulted).
   */
  backingNameFor: (ctx) => {
    const place = eventstreamPlacement(ctx);
    if (place.mode === 'shared') return { name: eventstreamAllocations.get(ctx)?.hub ?? place.hub, sanitized: true };
    const r = sanitizeBackingName(ctx.displayName, EVENT_HUB_NAME_RULES);
    return { name: place.hub, sanitized: place.hub !== ctx.displayName || r.sanitized };
  },

  preflight: async (ctx): Promise<AutoBindPreflight> => {
    const { eventhubsConfigGate, readEventHubsConfig } = await import('./eventhubs-client');
    const gate = eventhubsConfigGate();
    if (gate) {
      return {
        ok: false,
        kind: 'unavailable',
        reason:
          `The Event Hubs namespace that backs eventstreams is not wired into the Console (${gate.missing}). `
          + 'It is deployed by platform/fiab/bicep/modules/landing-zone/eventhubs.bicep and wired into the '
          + 'Console env by platform/fiab/bicep/modules/admin-plane/main.bicep.',
        missing: gate.missing,
      };
    }
    const place = eventstreamPlacement(ctx);
    const { allocateEventstreamHub, eventHubsConfigForItem } = await import('./eventhubs-allocator');
    // Shared: the allocator picks the hub AND the namespace (spill-over). Own
    // hub: the item's recorded namespace, else the configured main one.
    const cfg = place.mode === 'shared'
      ? await (async () => {
        const a = await allocateEventstreamHub({ workspaceId: ctx.workspaceId, itemId: ctx.itemId, state: ctx.state, placement: place, main: readEventHubsConfig() });
        eventstreamAllocations.set(ctx, { hub: a.hub });
        return a.cfg;
      })()
      : eventHubsConfigForItem(ctx.state);
    return {
      ok: true,
      coords: { namespace: cfg.namespace, subscriptionId: cfg.subscriptionId, resourceGroup: cfg.resourceGroup },
    };
  },

  /**
   * Own hub: does it exist. Shared hub: does it exist AND does this item's
   * slice exist on it — so the second item onto an existing shared hub still
   * reaches `create`, which adds its consumer groups (and never re-creates the hub).
   */
  probe: async (name, coords, ctx) => {
    const { listEventHubsIn, listConsumerGroupsIn } = await import('./eventhubs-client');
    const cfg = { namespace: coords.namespace, subscriptionId: coords.subscriptionId, resourceGroup: coords.resourceGroup };
    const hubs = await listEventHubsIn(cfg);
    if (!hubs.some((h) => h.name.toLowerCase() === name.toLowerCase())) return false;
    if (!isThisWorkspacesSharedHub(name, ctx)) {
      // The hub the item is already bound to opens as it is, with no receipt;
      // the routes decide whether it may be used.
      if (stateString(ctx, 'transportHub') === name) return true;
      const { itemMayUseHub, NameInUseError } = await import('./created-objects');
      if (!(await itemMayUseHub(ownerOf(ctx), name, cfg.namespace))) throw new NameInUseError('event hub', name);
      return true;
    }
    const have = new Set((await listConsumerGroupsIn(cfg, name)).map((c) => (c.name || '').toLowerCase()));
    return eventstreamSlice(ctx).every((cg) => have.has(cg.toLowerCase()));
  },

  create: async (name, coords, ctx) => {
    const cfg = { namespace: coords.namespace, subscriptionId: coords.subscriptionId, resourceGroup: coords.resourceGroup };
    if (isThisWorkspacesSharedHub(name, ctx)) {
      // The hub is created once per workspace; this item gets only its slice.
      const { ensureSharedHubSlice } = await import('./eventstream-shared-hub');
      await ensureSharedHubSlice(cfg, name, eventstreamSlice(ctx));
      return;
    }
    const { ensureItemHub } = await import('./created-objects');
    await ensureItemHub(ownerOf(ctx), cfg, { name });
  },

  /**
   * #3549. `create` makes the transport (or the slice) and stops, so a bundle
   * eventstream declaring destinations + transforms landed with no consumer
   * groups and no Stream Analytics job — the streaming shape of `activities:[]`.
   */
  seedFromContent: async (name, _coords, ctx) => {
    const { seedEventstreamFromContent } = await import('./auto-bind-seed');
    return seedEventstreamFromContent(name, ctx);
  },

  /** The keys the eventstream editor already reads to decide live-vs-draft. */
  stateKeys: (name, coords) => ({
    transportHub: name,
    eventHubNamespace: coords.namespace,
  }),

  existingBinding: (ctx) => eventstreamRecordedHub(ctx.state),

  /**
   * #5614 - shared hub: the SHARED receipt (the hub is retained by teardown,
   * only this item's consumer groups go), stamped on every path including
   * `attached`. Own hub: the pre-#5614 flat receipt (stamped only when Loom
   * created it), marked `shared:'false'` when it is a dedicated opt-in.
   */
  receiptIds: (name, coords, ctx) => {
    if (isThisWorkspacesSharedHub(name, ctx)) {
      return { shared: true, eventHub: name, eventHubNamespace: coords.namespace, consumerGroups: eventstreamSlice(ctx) };
    }
    const flat: Record<string, string> = { eventHub: name };
    if (eventstreamDedicatedOptIn(ctx.state)) flat.shared = 'false';
    return flat;
  },
};

// ===========================================================================
// eventhouse / kql-database → Azure Data Explorer database
// ===========================================================================

/** Databases the item's SERVER-OWNED records name: receipt, adxCreatedDatabases, its workspace database. */
export function kqlOwnedDatabases(ctx: AutoBindContext): Set<string> {
  const owned = new Set<string>();
  const receiptDb = kqlReceiptDatabase(ctx.state, ctx.workspaceId);
  if (receiptDb) owned.add(receiptDb);
  const created = (ctx.state as Record<string, unknown> | null | undefined)?.adxCreatedDatabases;
  if (Array.isArray(created)) for (const d of created) if (typeof d === 'string' && d.trim()) owned.add(d.trim());
  if (ctx.workspaceId) {
    try {
      owned.add(workspaceDatabaseName(ctx.workspaceId));
    } catch {
      /* no decidable workspace database: nothing to add */
    }
  }
  return owned;
}

/**
 * The item's state as auto-bind may read it: the user-writable name keys
 * (`kqlDatabase`, `database`) survive only when they name a database the item's
 * server-owned records already name. Any other value is ignored, so no bind,
 * create, seed or policy write is ever aimed at a database taken from them.
 */
export function kqlServerState(ctx: AutoBindContext): Record<string, unknown> {
  const state = { ...((ctx.state as Record<string, unknown> | null | undefined) || {}) };
  const owned = kqlOwnedDatabases(ctx);
  for (const k of ['kqlDatabase', 'database']) {
    const v = state[k];
    if (typeof v === 'string' && !owned.has(v.trim())) delete state[k];
  }
  return state;
}

/** The KQL placement the provider, the installer and the dedicated route share (one pure decision in `./kql-workspace-db`), over the item's server-owned records. */
function kqlPlacementOf(ctx: AutoBindContext) {
  return resolveKqlPlacement({
    itemId: ctx.itemId,
    displayName: ctx.displayName,
    workspaceId: ctx.workspaceId,
    state: kqlServerState(ctx),
  });
}

/** The first create of a server-owned dedicated opt-in: no recorded database, target derived from the display name. */
function isFirstDedicatedTarget(name: string, ctx: AutoBindContext): boolean {
  return kqlDedicatedOptIn(ctx.state)
    && !kqlRecordedDatabase(kqlServerState(ctx), ctx.workspaceId)
    && name === dedicatedKqlDatabaseName(ctx.displayName);
}

/** Databases this very `create` call made (ARM 201), per context: the only non-recorded database it may then seed. */
const kqlCreatedInThisCall = new WeakMap<object, Set<string>>();
/** Contexts whose shared database was created in this call and is not yet Succeeded: seeding waits for the next open. */
const kqlSeedDeferred = new WeakSet<object>();

/** Classified, non-retryable (`unavailable`): a retry cannot change another owner's database name. */
function nameTakenError(name: string): Error {
  return Object.assign(
    new Error(
      `A KQL database named "${name}" already exists on this cluster and is not recorded for this item; `
      + 'choose a different item name.',
    ),
    { status: 409, code: 'kql_database_name_taken' },
  );
}

/**
 * #5614 - ONE shared ADX database per Loom WORKSPACE (`loomws_<workspaceId>`),
 * created by the first item (idempotent get-or-create) and attached to by every
 * later one, which creates NO database. The item's tables live in it under its
 * own id-derived prefix and a folder named after the item (`seedFromContent`).
 * A per-item database only on the dedicated opt-in, or for a legacy item that
 * already has one. Isolation is database-granular at the workspace boundary.
 */
export const adxDatabaseAutoBind: AutoBindProvider = {
  provider: 'adx-database',
  itemTypes: ['eventhouse', 'kql-database'],

  backingNameFor: (ctx) => {
    const place = kqlPlacementOf(ctx);
    return { name: place.database, sanitized: place.database !== ctx.displayName };
  },

  preflight: async (ctx): Promise<AutoBindPreflight> => {
    const { kustoConfigGate } = await import('./kusto-client');
    const gate = kustoConfigGate();
    if (gate) {
      return {
        ok: false,
        kind: 'unavailable',
        reason:
          `No Azure Data Explorer cluster is wired into the Console (${gate.missing}). `
          + 'It is deployed by platform/fiab/bicep/modules/admin-plane/adx-cluster.bicep (the shared admin-plane cluster) '
          + 'or platform/fiab/bicep/modules/landing-zone/adx.bicep (a landing zone), and wired into the Console env by '
          + 'platform/fiab/bicep/modules/admin-plane/main.bicep.',
        missing: gate.missing,
      };
    }
    try {
      kqlPlacementOf(ctx);
    } catch (e) {
      // True message: the placement could not be decided (no workspace id), not "ADX is missing".
      if (e instanceof KqlWorkspaceDbError) return { ok: false, kind: 'unavailable', reason: e.message };
      throw e;
    }
    return { ok: true, coords: { clusterUri: process.env.LOOM_KUSTO_CLUSTER_URI || '' } };
  },

  /**
   * Own database: does it exist. Shared database: does it exist AND does THIS
   * item's slice exist in it (its declared tables, prefixed) - so the 2nd item
   * onto an existing workspace database still reaches `create` + seed, and a
   * database deleted out of band is re-created on the next open (self-heal).
   */
  probe: async (name, _coords, ctx) => {
    const { listDatabases } = await import('./kusto-client');
    const dbs = await listDatabases();
    if (!dbs.some((d) => d.name === name)) return false;
    const place = kqlPlacementOf(ctx);
    // #5614 - the FIRST dedicated create targets a name derived from the
    // user-writable display name. An existing database under that name is only
    // attachable when the item's own server-owned records already name it;
    // otherwise it belongs to someone else and is refused, untouched.
    if (isFirstDedicatedTarget(name, ctx) && !kqlOwnedDatabases(ctx).has(name)) {
      throw nameTakenError(name);
    }
    if (place.mode !== 'shared' || name !== place.database) return true;
    const { sharedSlicePresent } = await import('@/lib/install/provisioners/kql-db-shared');
    return sharedSlicePresent(name, place.tablePrefix, ctx);
  },

  create: async (name, _coords, ctx) => {
    const place = kqlPlacementOf(ctx);
    if (place.mode === 'shared' && name === place.database) {
      // Get-or-create: only the FIRST item in the workspace creates the database.
      const { ensureWorkspaceDatabase } = await import('@/lib/install/provisioners/kql-db-shared');
      const res = await ensureWorkspaceDatabase(name);
      // ARM answers 'Accepted' before the database is queryable. The item is
      // still recorded against it NOW (the database is the workspace's and ARM
      // has accepted it); only the table seeding waits - it is deferred to the
      // next open, which re-checks the item's slice.
      if (res.created && res.provisioningState && res.provisioningState !== 'Succeeded') {
        kqlSeedDeferred.add(ctx);
      }
      return;
    }
    // #5614: an own database is (re-)created only under a name the SERVER owns:
    // the one on the item's provisioning receipt, or - only for the server-owned
    // dedicated opt-in with NO recorded database yet - the name the server picks
    // for that first create. A name in user-writable state (`state.database`,
    // `kqlDatabase`) is never created from it, nor is a display-name-derived one otherwise.
    const receiptDb = kqlReceiptDatabase(ctx.state, ctx.workspaceId);
    const firstDedicatedCreate = isFirstDedicatedTarget(name, ctx);
    if (name !== receiptDb && !firstDedicatedCreate) {
      throw statusError(
        `The database "${name}" recorded on this item does not exist, and it is not a database Loom created for this item `
        + `(its provisioning receipt names ${receiptDb ? `"${receiptDb}"` : 'none'}), so it was not re-created. `
        + 'Pick the database from the KQL database item that owns it, or remove the recorded name to bind this item to its own database.',
        403,
      );
    }
    // Existence pre-flight BEFORE the ARM PUT: Create-Or-Update on an existing
    // database rewrites its soft-delete / hot-cache settings before any check can
    // run. A target that exists and is not one of this item's records is refused
    // with no PUT; a list that cannot be read fails closed (the throw is classified
    // by the engine and nothing is created). The 201 test below stays as the race backstop.
    const { listDatabases, createDatabase } = await import('./kusto-client');
    const present = await listDatabases();
    const lower = name.toLowerCase();
    if (present.some((d) => String(d.name).toLowerCase() === lower) && !kqlOwnedDatabases(ctx).has(name)) {
      throw nameTakenError(name);
    }
    const res = await createDatabase(name, { hotCacheDays: 7, softDeleteDays: 30 });
    if (firstDedicatedCreate) {
      // Bind ONLY a real create (ARM 201). A 200 means the PUT updated a database
      // that appeared after the probe: refuse rather than record it. A 201 that is
      // still provisioning binds (the next open must not meet its own database as
      // a stranger); seeding is repaired on a later open.
      if (!res.created) throw nameTakenError(name);
      const made = kqlCreatedInThisCall.get(ctx) ?? new Set<string>();
      made.add(name);
      kqlCreatedInThisCall.set(ctx, made);
      return;
    }
    // ARM answers 'Accepted' before the database is queryable. Surfacing that
    // as a RETRY (rather than pretending it is bound) is what makes the editor
    // show a progress state that resolves itself, instead of a canvas whose
    // first query 404s.
    if (res.provisioningState && res.provisioningState !== 'Succeeded') {
      throw statusError(`ADX database "${name}" is still provisioning (${res.provisioningState}).`, 202);
    }
  },

  /**
   * #3549. `create` returns as soon as ARM reports Succeeded, so a bundle
   * eventhouse declaring tables + sample rows landed as an EMPTY database -
   * and being a real database, every downstream query answered "no results"
   * rather than erroring, which is why it went unnoticed.
   * #5614: on the shared database the bundle lands under the item's prefix + folder.
   */
  seedFromContent: async (name, _coords, ctx) => {
    // Seeding (tables, rows, policies) is a write: only into a database that is
    // one of the item's records, or that this very call just created.
    if (!kqlOwnedDatabases(ctx).has(name) && !kqlCreatedInThisCall.get(ctx)?.has(name)) {
      return { seeded: false, detail: `Not seeded: "${name}" is not a database recorded for this item.` };
    }
    const place = kqlPlacementOf(ctx);
    if (place.mode === 'shared' && name === place.database) {
      if (kqlSeedDeferred.has(ctx)) {
        return { seeded: false, detail: `Seeding deferred: "${name}" is still being created; the next open by a user with edit access completes it.` };
      }
      const { seedKqlSharedFromContent } = await import('@/lib/install/provisioners/kql-db-shared');
      return seedKqlSharedFromContent(name, place, ctx);
    }
    const { seedKqlDatabaseFromContent } = await import('./auto-bind-seed');
    return seedKqlDatabaseFromContent(name, ctx);
  },

  stateKeys: (name, coords) => ({
    kqlDatabase: name,
    ...(coords.clusterUri ? { kustoClusterUri: coords.clusterUri } : {}),
  }),

  /**
   * The database the item is already on (`kqlDatabase` / `database` / the
   * installer receipt) - never another workspace's `loomws_*`. A dedicated
   * opt-in on an item still recorded on the workspace database drops it, so the
   * engine binds the item's own database instead of re-adopting the shared one.
   */
  existingBinding: (ctx) => {
    const rec = kqlRecordedDatabase(kqlServerState(ctx), ctx.workspaceId);
    if (rec && isWorkspaceDatabaseName(rec) && kqlDedicatedOptIn(ctx.state)) return null;
    return rec;
  },

  /** A previously recorded name is a candidate only when the item's server-owned records (or its own resolution) name it. */
  acceptsCandidate: (name, ctx) => {
    if (kqlOwnedDatabases(ctx).has(name)) return true;
    try {
      return kqlPlacementOf(ctx).database === name;
    } catch {
      return false;
    }
  },

  /**
   * #5614 - workspace database: the SHARED receipt `{shared, database,
   * tablePrefix, folder}` (database retained by teardown, only the item's
   * prefixed tables dropped), stamped on every path including `attached`. Own
   * database: the pre-#5614 flat receipt (stamped only when Loom created it),
   * marked `shared:'false'` for a dedicated opt-in.
   */
  receiptIds: (name, _coords, ctx) => {
    const place = kqlPlacementOf(ctx);
    if (place.mode === 'shared' && name === place.database) return sharedKqlReceipt(place);
    return { database: name, ...(place.mode === 'dedicated' ? { shared: 'false' } : {}) };
  },
};

// ===========================================================================
// lakehouse → ADLS Gen2 Delta root
// ===========================================================================

export const lakehouseAutoBind: AutoBindProvider = {
  provider: 'lakehouse-adls',
  itemTypes: ['lakehouse'],

  // The ITEM-UNIQUE root (`lakehouses/<name>--<itemId>`, see
  // `lakehouseItemRootPath`): display names are not unique, so the item id is
  // part of the path and each lakehouse gets a directory of its own. The
  // installer (`lib/install/provisioners/lakehouse.ts`) writes this same root,
  // with the same ownership marker, for a lakehouse created on or after
  // LAKEHOUSE_ITEM_ROOT_SINCE; a lakehouse created earlier keeps the name-only
  // `lakehouseRootPath` it was installed with. Either way the installer records
  // its root in the provisioning receipt, which `resolveLakehouseStorage`
  // reads first (steps 1/2).
  backingNameFor: (ctx) => ({
    name: lakehouseItemRootPath(ctx.displayName, ctx.itemId),
    // Report whether the DISPLAY NAME itself had to change; the structural
    // `lakehouses/` prefix and the `--<itemId>` suffix are not part of the
    // mapping a human is inspecting.
    sanitized: safeAdlsRelPath(ctx.displayName) !== ctx.displayName,
  }),

  /**
   * Pick the container the same way the lakehouse provisioner does — the item's
   * own pinned container first, then `landing` (the raw zone, a new lakehouse's
   * natural home), then `bronze`, then whatever exists — so an auto-bound
   * lakehouse and an installer-provisioned one share a container as well as a
   * root.
   *
   * Reads the CONFIGURED container names rather than listing the account: this
   * runs on every lakehouse open, the configured set is what the provisioner's
   * listing can return anyway, and it keeps the choice deterministic.
   *
   * The choice itself is {@link lakehouseContainerOrder} — shared with the
   * resolver, so the container created here is the container read there (#4759).
   */
  preflight: async (ctx): Promise<AutoBindPreflight> => {
    const pinned = stateString(ctx, 'adlsContainer');
    const { configuredContainerNames } = await import('./adls-client');
    const configured = configuredContainerNames() as string[];
    const container = lakehouseContainerOrder(configured, pinned)[0];
    if (!container) {
      return {
        ok: false,
        kind: 'unavailable',
        reason:
          'No ADLS Gen2 container is wired into the Console, so a lakehouse has nowhere to live. '
          + 'Deploy the medallion containers with platform/fiab/bicep/modules/data/storage.bicep.',
        missing: 'LOOM_LANDING_URL (or LOOM_BRONZE_URL)',
      };
    }
    return { ok: true, coords: { container } };
  },

  /**
   * A directory counts as THIS item's root when its ownership marker says so,
   * or when it carries no marker and is either:
   *   - this item's own id-bearing item root (`lakehouses/<name>--<itemId>`):
   *     no other item's root can be at that path, and a first write (a table
   *     save, an upload) creates it with no marker. It is adopted, and marked
   *     for this item so later reads need no rule; or
   *   - the root this item already has on record (`state.lakehouseRoot`,
   *     written only by the server) from before markers existed.
   * A directory marked for another item, or an unmarked name-only directory
   * this item has no record of, is reported absent, so the engine creates this
   * item's own root.
   */
  probe: async (name, coords, ctx) => {
    const { readLakehouseRootOwner, stampLakehouseRootOwner } = await import('./lakehouse-abfss');
    const r = await readLakehouseRootOwner(coords.container, name);
    if (!r.exists) return false;
    if (r.owner === ctx.itemId) return true;
    if (r.owner !== null) return false;
    if (isLakehouseItemRootOf(name, ctx.itemId)) {
      // Best-effort: an unmarked own item root is this item's either way.
      await stampLakehouseRootOwner(coords.container, name, ctx.itemId, r);
      return true;
    }
    return name === stateString(ctx, 'lakehouseRoot');
  },

  /** Creates the root with this item's ownership marker, never over an existing directory. */
  create: async (name, coords, ctx) => {
    const { createOwnedLakehouseRoot } = await import('./lakehouse-abfss');
    await createOwnedLakehouseRoot(coords.container, name, ctx.itemId);
  },

  /**
   * #3549. `create` makes ONE directory — the root — so a bundle lakehouse
   * declaring folders and seeded Delta tables opened onto an empty tree.
   */
  seedFromContent: async (name, coords, ctx) => {
    const { seedLakehouseFromContent } = await import('./auto-bind-seed');
    return seedLakehouseFromContent(name, coords, ctx);
  },

  /**
   * Persisted by `persistAutoBindPatch` on create (and on any later ensure).
   * `resolveLakehouseAbfss` step 2c reads exactly these two keys (#4759), so
   * the container written here IS the container every lakehouse route reads.
   */
  stateKeys: (name, coords) => ({
    lakehouseRoot: name,
    adlsContainer: coords.container,
  }),

  existingBinding: (ctx) => stateString(ctx, 'lakehouseRoot'),

  /**
   * #5624 - teardown receipt. The id-bearing item root (`lakehouses/<name>--<itemId>`)
   * is exclusive to this item even when found rather than created, so it is
   * recorded on any path. A legacy name-only root is NOT (another workspace's
   * lakehouse can share it): no receipt, teardown skips it.
   */
  ownsAttached: (name, ctx) => isLakehouseItemRootOf(name, ctx.itemId),
  receiptIds: (name, coords) => ({ container: coords.container, rootPath: name }),
};

/**
 * The live registry. Order matters only for `claims()` ties; the pipeline pair
 * are mutually exclusive by construction (`pipelineBackend` returns exactly one
 * of 'adf' | 'synapse'), so exactly one ever claims a `data-pipeline`.
 */
export const AUTO_BIND_PROVIDERS: readonly AutoBindProvider[] = [
  adfPipelineAutoBind,
  synapsePipelineAutoBind,
  eventstreamAutoBind,
  adxDatabaseAutoBind,
  lakehouseAutoBind,
];
