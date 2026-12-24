/**
 * Pipeline resource-binding resolver — shared by the ADF + Synapse pipeline
 * BFF routes.
 *
 * Root-cause this fixes: the Loom item id (a Cosmos GUID) was being passed
 * straight to ADF/Synapse `getPipeline()` as the Azure *pipeline name*. Azure
 * has no pipeline named that GUID, so every GET/run/runs/validate/debug 404'd.
 *
 * The real model: a Loom pipeline item BINDS to a real Azure ADF/Synapse
 * pipeline. The binding lives in the Cosmos item's `state`:
 *
 *   state.pipelineName       — the Azure pipeline NAME (what Azure REST wants)
 *   state.factory            — (ADF) factory name override, optional
 *   state.workspace          — (Synapse) workspace name override, optional
 *
 * Routes resolve `{ pipelineName, factory?, workspace? }` from item state via
 * `resolveBinding()`, NOT from the raw route id. When unbound, callers should
 * 412 with a structured `{ ok:false, code:'unbound' }` so the editor can show
 * its bind picker.
 *
 * No mocks. The item lookup is a real Cosmos query (same pattern as
 * /api/cosmos-items). Pipeline operations stay in adf-client / synapse-dev-client.
 */

import { itemsContainer } from '@/lib/azure/cosmos-client';
import { resolveWorkspaceAccessByOid, ambientAccessOptsFor } from '@/lib/auth/workspace-access';
import {
  ADF_FACTORY_BINDING_KEY, FACTORY_NOT_CONNECTED, factoryKey, isConnectedFactory, isDeploymentFactory,
  resolveFactoryOverride, type FactoryOverride,
} from '@/lib/azure/adf-factory-context';
// The ADF/Synapse WIRE translator. Imported rather than duplicated so the
// publish path and the install path cannot disagree about the shape (#3700).
// `_seed-dev-pipeline` imports only `cloud-endpoints`, so this adds no cycle.
import { buildDevPipelineProperties } from '@/lib/install/provisioners/_seed-dev-pipeline';
import type { WorkspaceItem } from '@/lib/types/workspace';

export interface PipelineBinding {
  /** The real Azure pipeline name to use for every REST call. */
  pipelineName: string;
  /** Optional ADF factory NAME override (defaults to env LOOM_ADF_NAME). */
  factory?: string;
  /** Optional ADF factory SUBSCRIPTION override — the cross-sub factory the item was bound against. */
  factorySubscriptionId?: string;
  /** Optional ADF factory RESOURCE GROUP override — the cross-sub factory the item was bound against. */
  factoryResourceGroup?: string;
  /** Optional Synapse workspace override (defaults to env LOOM_SYNAPSE_WORKSPACE). */
  workspace?: string;
  /** The Cosmos item this binding came from (so callers can re-save state). */
  item: WorkspaceItem;
}

/**
 * Build the selected-factory override for a resolved binding so a per-item ADF
 * route can wrap its adf-client calls in `withFactoryOverride(...)` and target
 * the SAME factory the item was bound against (persisted at bind time). Returns
 * `undefined` when the item was bound against the env-default factory (no
 * factory coords stored) — the calls then use the env default, unchanged.
 */
export function bindingFactoryOverride(binding: PipelineBinding): FactoryOverride | undefined {
  return resolveFactoryOverride({
    subscriptionId: binding.factorySubscriptionId,
    resourceGroup: binding.factoryResourceGroup,
    factoryName: binding.factory,
  });
}

export class UnboundPipelineError extends Error {
  readonly code = 'unbound';
  constructor(public itemType: string, public itemId: string) {
    super(
      `Loom pipeline item ${itemId} (${itemType}) is not bound to a real Azure pipeline. ` +
        `Pick or create a pipeline in the editor to bind it.`,
    );
    this.name = 'UnboundPipelineError';
  }
}

/** The item names a factory that is neither the deployment's nor recorded by the server. */
export class FactoryNotConnectedError extends Error {
  readonly code = 'factory_not_connected';
  constructor() {
    super(FACTORY_NOT_CONNECTED);
    this.name = 'FactoryNotConnectedError';
  }
}

export class ItemNotFoundError extends Error {
  readonly code = 'not_found';
  constructor(public itemType: string, public itemId: string) {
    super(`Item ${itemId} (${itemType}) not found in this tenant.`);
    this.name = 'ItemNotFoundError';
  }
}

/**
 * Load a Loom item by (id, itemType) and authorize the caller against the
 * workspace that owns it. Mirrors the access model of /api/cosmos-items so RBAC
 * stays consistent.
 *
 * `itemType` accepts a single type OR a list of acceptable types. This matters
 * because the pipeline family aliases at creation time: an interactively-created
 * `adf-pipeline` / `synapse-pipeline` tile (both `aliasOf:'data-pipeline'` in the
 * catalog) is PERSISTED with `itemType:'data-pipeline'`, while a bundle-installed
 * item may genuinely carry `itemType:'adf-pipeline'` (or `'synapse-pipeline'`).
 * The ADF/Synapse route handlers therefore pass BOTH their own type and
 * `'data-pipeline'` so either persisted form resolves. The list is matched via a
 * parameterized `IN (...)` — no string concatenation of values.
 *
 * #2942 — THE AUTHORIZATION STEP USED TO BE AN OWNER-ONLY POINT READ:
 *
 *     const { resource } = await ws.item(item.workspaceId, tenantId).read<Workspace>();
 *     if (!resource || resource.tenantId !== tenantId) return null;
 *
 * i.e. `assertOwner` inlined byte-for-byte. The `workspaces` container is
 * partitioned by `/tenantId` and `Workspace.tenantId` stores the workspace
 * CREATOR's Entra oid, so that point read can only ever find a workspace the
 * CALLER created. It answers "did this caller create the workspace", not "may
 * this caller access it". A tenant admin who did not personally create the
 * workspace therefore got `null` → `ItemNotFoundError` → the data-pipeline
 * editor showed "Item <id> (adf-pipeline) not found in this tenant" and never
 * rendered its canvas — while `GET /api/cosmos-items/data-pipeline/<id>`
 * returned 200 for the SAME caller, because that route resolves through
 * `resolveItemAccessByOid` → `resolveWorkspaceAccessByOid` (owner → ACL → tid
 * boundary → admin-open). Same root cause as #2941's `assertOwner` on the
 * semantic-model model route.
 *
 * It now uses that canonical ladder. `tenantId` here is the caller's Entra oid
 * (legacy naming, matching the ~30 call sites that pass `session.claims.oid`);
 * the tid boundary and the tenant-admin bypass come from the AMBIENT request
 * session for that same principal via `ambientAccessOptsFor`, so no call site
 * had to change.
 *
 * WRITE-SCOPED BY DEFAULT, exactly like `loadOwnedItem`: this helper backs both
 * reads AND `persistBinding` (a Cosmos mutation) plus the run/debug/validate/
 * trigger actions, so a shared read-only Viewer must not pass it. That is also
 * strictly NOT weaker than the previous owner-only behavior. A genuinely
 * read-only caller opts in with `{ allowReadRoles: true }`.
 */
export async function loadPipelineItem(
  itemId: string,
  itemType: string | string[],
  tenantId: string,
  opts: { allowReadRoles?: boolean } = {},
): Promise<WorkspaceItem | null> {
  const types = (Array.isArray(itemType) ? itemType : [itemType]).filter(Boolean);
  const items = await itemsContainer();
  const typePlaceholders = types.map((_, i) => `@t${i}`);
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: `SELECT * FROM c WHERE c.id = @id AND c.itemType IN (${typePlaceholders.join(', ')})`,
      parameters: [
        { name: '@id', value: itemId },
        ...types.map((t, i) => ({ name: `@t${i}`, value: t })),
      ],
    })
    .fetchAll();
  const item = resources[0];
  if (!item) return null;
  const access = await resolveWorkspaceAccessByOid(
    tenantId,
    item.workspaceId,
    await ambientAccessOptsFor(tenantId),
  );
  if (!access) return null;
  if (!opts.allowReadRoles && !access.canWrite) return null;
  return item;
}

function readBindingFromState(item: WorkspaceItem): {
  pipelineName?: string; factory?: string; factorySubscriptionId?: string; factoryResourceGroup?: string; workspace?: string;
} {
  const state = (item.state || {}) as Record<string, unknown>;
  const pipelineName = typeof state.pipelineName === 'string' ? state.pipelineName.trim() : '';
  const factory = typeof state.factory === 'string' ? state.factory.trim() : undefined;
  const factorySubscriptionId = typeof state.factorySubscriptionId === 'string' ? state.factorySubscriptionId.trim() : undefined;
  const factoryResourceGroup = typeof state.factoryResourceGroup === 'string' ? state.factoryResourceGroup.trim() : undefined;
  const workspace = typeof state.workspace === 'string' ? state.workspace.trim() : undefined;
  return { pipelineName: pipelineName || undefined, factory, factorySubscriptionId, factoryResourceGroup, workspace };
}

/**
 * Resolve the bound Azure pipeline name (+ optional factory/workspace) for a
 * Loom item.
 *
 * Throws:
 *   - ItemNotFoundError      when the item doesn't exist in the tenant
 *   - UnboundPipelineError   when the item exists but has no state.pipelineName
 *   - FactoryNotConnectedError when an ADF caller's item names another factory
 *                              that no tenant admin connected it to
 *
 * Callers map those to 404 / 412 / 403 respectively.
 *
 * `opts.allowReadRoles` is for a STRICTLY read-only caller (e.g. rendering the
 * editor's bind picker). It is deliberately NOT the default: `resolveBinding`
 * also backs run / debug / validate / trigger, which execute or mutate.
 */
export async function resolveBinding(
  itemId: string,
  itemType: string | string[],
  tenantId: string,
  opts: { allowReadRoles?: boolean } = {},
): Promise<PipelineBinding> {
  const item = await loadPipelineItem(itemId, itemType, tenantId, opts);
  // For not-found messages use the caller's primary (first) requested type —
  // e.g. 'adf-pipeline' — since the item genuinely doesn't exist. When the item
  // IS found, prefer its ACTUAL persisted itemType (often 'data-pipeline').
  const primaryType = Array.isArray(itemType) ? itemType[0] : itemType;
  if (!item) throw new ItemNotFoundError(primaryType, itemId);
  const { pipelineName, factory, factorySubscriptionId, factoryResourceGroup, workspace } = readBindingFromState(item);
  if (!pipelineName) throw new UnboundPipelineError(item.itemType || primaryType, itemId);
  const binding = { pipelineName, factory, factorySubscriptionId, factoryResourceGroup, workspace, item };
  // `state.factory*` is item state, so it is a claim until the server recorded it.
  if (
    (Array.isArray(itemType) ? itemType : [itemType]).includes('adf-pipeline')
    && !isConnectedFactory(bindingFactoryOverride(binding), item.state)
  ) throw new FactoryNotConnectedError();
  return binding;
}

/**
 * Persist a binding onto the Loom item's `state`. Used by the editor's
 * "bind to existing" / "create new + bind" actions. Returns the updated item.
 *
 * WRITE — intentionally uses `loadPipelineItem`'s write-scoped default (no
 * `allowReadRoles`): a shared read-only Viewer must never be able to re-bind an
 * item, even though #2942 loosened the READ path for admins/members.
 *
 * `opts.connectFactory` records a factory other than the deployment's as this
 * item's. Pass it only after a tenant-admin check.
 */
export async function persistBinding(
  itemId: string,
  itemType: string | string[],
  tenantId: string,
  binding: {
    pipelineName: string;
    factory?: string;
    factorySubscriptionId?: string;
    factoryResourceGroup?: string;
    workspace?: string;
  },
  opts: { connectFactory?: boolean } = {},
): Promise<WorkspaceItem> {
  const item = await loadPipelineItem(itemId, itemType, tenantId);
  const primaryType = Array.isArray(itemType) ? itemType[0] : itemType;
  if (!item) throw new ItemNotFoundError(primaryType, itemId);
  if (!binding.pipelineName || !binding.pipelineName.trim()) {
    throw new Error('pipelineName is required to bind');
  }
  const nextState: Record<string, unknown> = {
    ...(item.state || {}),
    pipelineName: binding.pipelineName.trim(),
  };
  // Persist the SELECTED factory the item was bound against so per-item ops
  // (run/save/validate/triggers) target the same factory the tree + bind
  // dropdown listed from. A cleared (undefined) coord leaves any prior value in
  // place; an empty-string coord (deselect) removes it so the item re-follows
  // the env default.
  if (binding.factory !== undefined) {
    if (binding.factory.trim()) nextState.factory = binding.factory.trim();
    else delete nextState.factory;
  }
  if (binding.factorySubscriptionId !== undefined) {
    if (binding.factorySubscriptionId.trim()) nextState.factorySubscriptionId = binding.factorySubscriptionId.trim();
    else delete nextState.factorySubscriptionId;
  }
  if (binding.factoryResourceGroup !== undefined) {
    if (binding.factoryResourceGroup.trim()) nextState.factoryResourceGroup = binding.factoryResourceGroup.trim();
    else delete nextState.factoryResourceGroup;
  }
  if (binding.workspace) nextState.workspace = binding.workspace.trim();
  if (opts.connectFactory) {
    const coords = {
      subscriptionId: binding.factorySubscriptionId, resourceGroup: binding.factoryResourceGroup, factoryName: binding.factory,
    };
    if (isDeploymentFactory(coords)) delete nextState[ADF_FACTORY_BINDING_KEY];
    else nextState[ADF_FACTORY_BINDING_KEY] = factoryKey(coords);
  }
  const next: WorkspaceItem = {
    ...item,
    state: nextState,
    updatedAt: new Date().toISOString(),
  };
  const items = await itemsContainer();
  const { resource } = await items.item(item.id, item.workspaceId).replace<WorkspaceItem>(next);
  return resource as WorkspaceItem;
}

/**
 * WHICH SHAPE a bundle's stamped `state.content` is translated INTO.
 *
 * `'canvas'` — what the DESIGNER reads. The bundle's per-activity `config` is
 *              spread onto the activity ROOT, which is where
 *              `extractActivities()` and the node inspectors look.
 * `'adf'`    — the ADF / Synapse WIRE format. Config is nested under
 *              `typeProperties`, with the well-known siblings (`policy`,
 *              `linkedServiceName`, `inputs`, `outputs`, `description`) lifted
 *              back to the activity root, which is where the SERVICE looks.
 *
 * @see pipelineDefinitionFromContent
 */
export type PipelineDefinitionTarget = 'canvas' | 'adf';

/**
 * Build a pipeline definition (`{ name?, properties: { activities, parameters } }`)
 * from a bundle's stamped `state.content` (AdfPipelineContent /
 * SynapsePipelineContent), in the shape the named `target` reads.
 *
 * Why this exists: when an app installs a pipeline item, the bundle's rich
 * activity graph is stamped into `state.content.activities`, but the editor
 * loads its canvas from the LIVE ADF/Synapse pipeline. When that live object
 * isn't present yet (unprovisioned / RBAC-gated / not-yet-created) the canvas
 * would open EMPTY. The default `'canvas'` target maps the stamped content into
 * the exact pipeline-JSON shape `extractActivities()` / the designer expect, so
 * the canvas renders every activity + dependency + parameter even with no live
 * backend object.
 *
 * ── WHY THE TARGET IS AN EXPLICIT PARAMETER (#3700) ─────────────────────────
 * Two translators existed and both looked plausible. This one spread the
 * bundle's `config` onto the activity ROOT; `buildDevPipelineProperties` (the
 * install path) nests it under `typeProperties`. ADF reads `typeProperties` and
 * IGNORES root-level keys, so `POST /api/items/data-pipeline/[id]/publish`
 * called this function, PUT the canvas shape to ADF, and published a pipeline
 * whose activities carried `notebookPath` where the service never looks. The
 * PUT succeeded; the pipeline was inert — a green result over a dead resource.
 * Measured on the Commercial estate at SHA d5804399: of 13 `data-pipeline`
 * items, 2 had activities in the canvas root shape and ZERO had activities in
 * the wire shape.
 *
 * A caller must now NAME the shape it wants, and the wire shape is produced by
 * the single install-path translator rather than by a second implementation of
 * it — so the two cannot drift, and a caller cannot pick the wrong one by
 * accident without writing the word `adf` or `canvas`.
 *
 * For `'canvas'`, the bundle's per-activity `config` is the activity body (it
 * already carries `typeProperties` / `policy` / `linkedServiceName` /
 * `description` for normal activities, or `expression` / `items` / child
 * `activities` for control-flow activities), so it is spread directly onto the
 * activity. `dependsOn` is the compact `string[]` form, expanded to ADF's
 * `[{activity, dependencyConditions}]` on both targets.
 *
 * Returns null when `content` isn't a pipeline-shaped bundle content.
 */
export function pipelineDefinitionFromContent(
  content: unknown,
  pipelineName?: string,
  opts: { target?: PipelineDefinitionTarget } = {},
): { name?: string; properties: { activities: unknown[]; parameters?: Record<string, unknown> } } | null {
  const c = content as
    | { kind?: string; activities?: Array<{ name: string; type: string; config?: any; dependsOn?: string[] }>; parameters?: Record<string, unknown> }
    | undefined;
  if (!c || (c.kind !== 'adf-pipeline' && c.kind !== 'synapse-pipeline')) return null;
  if (!Array.isArray(c.activities)) return null;

  if (opts.target === 'adf') {
    // Delegate to the install-path translator — the one PR #3696 verified
    // against the real `app-azure-realtime-analytics` bundle — rather than
    // reimplementing the nesting here.
    return {
      ...(pipelineName ? { name: pipelineName } : {}),
      properties: buildDevPipelineProperties(c) as { activities: unknown[]; parameters?: Record<string, unknown> },
    };
  }

  const activities = c.activities.map((a) => {
    const { config, dependsOn } = a;
    const activity: Record<string, unknown> = {
      // `config` is the activity body (typeProperties/policy/linkedServiceName/
      // description, or control-flow expression/items/activities). Spread first
      // so the canonical name/type below always win.
      ...(config && typeof config === 'object' ? config : {}),
      name: a.name,
      type: a.type,
    };
    if (Array.isArray(dependsOn) && dependsOn.length) {
      activity.dependsOn = dependsOn.map((d) => ({ activity: d, dependencyConditions: ['Succeeded'] }));
    }
    return activity;
  });

  return {
    ...(pipelineName ? { name: pipelineName } : {}),
    properties: {
      activities,
      ...(c.parameters && typeof c.parameters === 'object' ? { parameters: c.parameters } : {}),
    },
  };
}

/**
 * The keys ADF/Synapse read at an ACTIVITY ROOT, used to decide what belongs
 * under `typeProperties` when an activity arrives in the CANVAS shape.
 *
 * Grounded in the published ADF ARM schema — cloud-endpoint-literal-ok: a CITED
 * document, not an endpoint this module calls, and the activity JSON it
 * describes is identical in every sovereign cloud, so there is no per-cloud
 * form for `cloud-endpoints.ts` to resolve.
 * (`https://schema.management.azure.com/schemas/2018-06-01/Microsoft.DataFactory.json`, cloud-endpoint-literal-ok)
 * Fetched 2026-09-07, HTTP 200, 693244 bytes: `definitions.Activity.properties`
 * is exactly `{name, type, description, dependsOn, userProperties}` and
 * `definitions.ExecutionActivity` adds `{linkedServiceName, policy}`;
 * `typeProperties` is the per-activity-type body (`notebookPath`,
 * `source`/`sink`, `expression`, `items`, nested `activities`, …). `inputs` and
 * `outputs` are the legacy v1-style dataset siblings, kept because live
 * definitions still carry them.
 *
 * THIS SET IS NOT — AND CANNOT BE — COMPLETE, which is why it is no longer the
 * sole decision. That same fetched schema contains ZERO occurrences of `state`
 * and `onInactiveMarkAs` (the Deactivate-activity fields), so the published
 * schema does not even describe every root key ADF accepts today, and
 * `Activity` declares `additionalProperties` precisely because the service
 * tolerates root keys this document does not enumerate. Any closed allowlist
 * used as "move everything else" is therefore destructive-by-default over
 * definitions it did not author. See `normalizeActivity` for the discriminator
 * that replaced that default.
 */
const ADF_ACTIVITY_ROOT_KEYS: ReadonlySet<string> = new Set([
  'name', 'type', 'dependsOn', 'policy', 'linkedServiceName',
  'inputs', 'outputs', 'description', 'userProperties', 'typeProperties',
]);

/** Control-flow containers nest child activities INSIDE `typeProperties`. Each
 *  child is itself an activity and needs the same normalization. */
const NESTED_ACTIVITY_KEYS = ['activities', 'ifTrueActivities', 'ifFalseActivities', 'defaultActivities'];

/**
 * Normalize ONE activity to the wire shape.
 *
 * THE DISCRIMINATOR IS THE PRESENCE OF `typeProperties`, NOT THE ALLOWLIST.
 *
 * The first cut of this function moved every root key absent from
 * `ADF_ACTIVITY_ROOT_KEYS` into `typeProperties`. Review falsified that with a
 * live-ADF fixture: a Copy activity deactivated in ADF Studio arrives as
 * `{name, type, state:'Inactive', onInactiveMarkAs:'Skipped', policy,
 * typeProperties:{source,sink}}`, and the allowlist MOVED `state` and
 * `onInactiveMarkAs` under `typeProperties` — so a re-import silently
 * RE-ACTIVATED a deliberately disabled activity and shipped ADF two keys it
 * does not expect there. That is the very class of silent breakage #3700 exists
 * to fix, inflicted by the fix itself, and it reaches three write boundaries:
 * export branch 1 and the detail GET both read definitions LIVE FROM ADF and
 * hand them to the editor, which PUTs them back.
 *
 * The allowlist could not be repaired by adding those two keys: I could not
 * establish a complete root-key set from any source available here (the
 * published ARM schema above omits both), and the next field ADF adds would
 * break it again the same way. So the destructive default is gone:
 *
 *   - Activity HAS a `typeProperties` object  -> it is ALREADY wire-shaped.
 *     Every root key stays at the root, untouched, whether or not this file
 *     knows the key. Recursion still descends into control-flow children.
 *   - Activity has NO `typeProperties`        -> it is the CANVAS shape (the
 *     bundle install path spreads control-flow config onto the root). The
 *     allowlist collects the body, exactly as before.
 *
 * That matches every authoring path in the app: the editors build activities
 * with `typeProperties` already nested (see `azure-services-editors.tsx`
 * activity builders), and only `pipelineDefinitionFromContent(target:'canvas')`
 * produces the flat form. It makes the function idempotent for ANY definition
 * ADF can return, not merely for the ones whose root keys were enumerated here
 * — which is what the export route's round-trip comment actually promises.
 *
 * WHERE THIS DISCRIMINATOR IS BLIND, SAID OUT LOUD: THE MIXED SHAPE.
 *
 * "Only `target:'canvas'` produces the flat form" was true of this module and
 * FALSE of the round trip through the editor, and review measured the gap. A
 * canvas-shaped activity reaching the editor gets patched with
 * `onPatch({ typeProperties: setPath(activity.typeProperties || {}, ...) })`
 * (`lib/components/pipeline/activity-forms.tsx:545`) through the shallow merge
 * in `patchActivity` (`lib/editors/data-pipeline-editor.tsx:582`), so ONE
 * inspector edit yields `{ name, type, notebookPath, baseParameters,
 * typeProperties: {...} }` — bundle config still at the root, a NEW
 * `typeProperties` beside it. This function then sees `typeProperties`, takes
 * the preserve-everything branch and leaves `notebookPath` where ADF does not
 * look: #3700's own "publishes green and does nothing", surviving the fix for
 * it. Probed, not reasoned:
 *
 *   root keys      : ['name','type','notebookPath','baseParameters','typeProperties']
 *   typeProperties : {"libraries":[{"jar":"dbfs:/x.jar"}]}
 *
 * THIS FUNCTION CANNOT DECIDE IT, and that is why the repair is not here. On a
 * mixed activity `{name,type,foo,typeProperties}` is byte-identical whether
 * `foo` is leaked canvas config or a root key ADF added that this codebase does
 * not know, so moving and preserving are both wrong for some real input. The
 * published ARM schema cannot break the tie either — re-fetched 2026-09-08,
 * HTTP 200, 693244 bytes: `definitions.Activity.properties` is
 * `{additionalProperties, dependsOn, description, name, userProperties}` and the
 * whole document contains ZERO occurrences of `onInactiveMarkAs` or `"state"`.
 *
 * SO THE CLASS IS NARROWED AT ITS SOURCE INSTEAD — ON TWO OF THREE BRANCHES:
 * `GET /api/items/data-pipeline/[id]` wire-shapes the definition it hands the
 * editor on the two branches whose PROVENANCE that route knows, because Loom
 * authored both: a saved `state.definition` and a bundle `content` translation.
 * A definition read LIVE from ADF is passed through untouched. On those two
 * branches the editor holds a PURE wire shape and an inspector patch can no
 * longer manufacture a mixed one. See the comment at that call site for why the
 * live branch is deliberately excluded, and for the measurements that the
 * translation is safe for the canvas and the inspector.
 *
 * RESIDUAL, not fixed and not hidden — TWO populations, because an earlier
 * revision of this paragraph listed only the second and read as if the class
 * were closed:
 *
 *   1. A PIPELINE PRE-FIX LOOM ITSELF PUBLISHED. #3700's finding is that three
 *      write paths PUT the CANVAS shape, so for every pipeline published before
 *      that fix, ADF holds `notebookPath` at the activity root. `getPipeline`
 *      returns that canvas shape, the live branch hands it to the editor
 *      unrepaired, and ONE inspector patch mints the mixed activity above —
 *      which then reaches this function's preserve branch on the way back out.
 *      "A definition read from ADF is already the wire shape" is therefore FALSE
 *      of exactly the population Loom created, and it is NOT why the live branch
 *      is skipped; the decidability argument at the call site is.
 *   2. A client that POSTs a hand-built mixed activity straight to `publish` /
 *      `PUT [id]`. That document was authored by neither this editor nor ADF,
 *      and ADF ignoring or rejecting the stray key is the honest outcome.
 *
 * Repairing either HERE would require the guess the paragraph above shows is not
 * available.
 */
function normalizeActivity(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const a = raw as Record<string, unknown>;
  const existing = (a.typeProperties && typeof a.typeProperties === 'object' && !Array.isArray(a.typeProperties))
    ? (a.typeProperties as Record<string, unknown>)
    : undefined;
  const alreadyWireShaped = existing !== undefined;

  const root: Record<string, unknown> = {};
  const moved: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) {
    if (k === 'typeProperties') continue;
    // Already wire-shaped: PRESERVE every root key, known or not. Only the
    // canvas shape gets its unknown keys collected into the type body.
    if (alreadyWireShaped || ADF_ACTIVITY_ROOT_KEYS.has(k)) root[k] = v;
    else moved[k] = v;
  }
  // ON CONFLICT THE EXISTING `typeProperties` WINS. A definition that already
  // carries one is already wire-shaped for that key, and letting a stray root
  // key overwrite it would let a half-migrated document silently downgrade.
  const typeProperties: Record<string, unknown> = { ...moved, ...(existing ?? {}) };


  for (const key of NESTED_ACTIVITY_KEYS) {
    const nested = typeProperties[key];
    if (Array.isArray(nested)) typeProperties[key] = nested.map(normalizeActivity);
  }
  // Switch: `cases: [{ value, activities[] }]`.
  if (Array.isArray(typeProperties.cases)) {
    typeProperties.cases = (typeProperties.cases as unknown[]).map((c) => {
      if (!c || typeof c !== 'object') return c;
      const cc = c as Record<string, unknown>;
      return Array.isArray(cc.activities)
        ? { ...cc, activities: (cc.activities as unknown[]).map(normalizeActivity) }
        : cc;
    });
  }

  // Only emit `typeProperties` when there is something in it OR the input had
  // one — an activity type with no body (e.g. a bare Wait built by hand) should
  // not gain an empty object it did not have.
  const out: Record<string, unknown> = { ...root };
  if (Object.keys(typeProperties).length > 0 || existing !== undefined) out.typeProperties = typeProperties;
  return out;
}

/**
 * Coerce a pipeline definition into the ADF/Synapse WIRE shape at the WRITE
 * BOUNDARY (#3700).
 *
 * THE DEFECT. `pipelineDefinitionFromContent`'s default `'canvas'` target
 * spreads each activity's config onto the activity ROOT, because that is where
 * `extractActivities()` and the node inspectors look. The data-pipeline EDITOR
 * therefore holds, saves to Cosmos, and POSTs that root shape — and three write
 * paths PUT it to ADF verbatim:
 *
 *   1. `POST [id]/publish` with `body.definition` (the canvas spec the editor's
 *      Publish button sends),
 *   2. `POST [id]/publish` falling through to `state.definition` (which branch 1
 *      persisted), and
 *   3. `PUT [id]` — "Save = publish" — with `body.definition.properties`.
 *
 * ADF reads `typeProperties` and IGNORES root-level keys, so the PUT returned
 * 200 and authored a pipeline whose `DatabricksNotebook` activity carried
 * `notebookPath` where the service never looks: a pipeline that publishes
 * successfully and does nothing. Only branch 4 (bundle content, no saved
 * definition) passed `target: 'adf'` and got the nesting right.
 *
 * WHY AT THE BOUNDARY AND NOT IN THE EDITOR. The canvas shape is CORRECT for the
 * canvas — `extractActivities()` depends on it — and Cosmos holds what the
 * editor last showed. Translating on the way out is the one place both the
 * editor's shape and the service's shape can be true at once, and it also
 * repairs the ~13 items already persisted in the root shape without a migration.
 *
 * IDEMPOTENT on wire-shaped input: an activity that already has `typeProperties`
 * and no stray root keys is returned with the same keys and the same values, so
 * a definition read back FROM ADF (export, round-trip) survives this unchanged.
 * That property is pinned by `__tests__/pipeline-binding.test.ts`, because
 * "idempotent" asserted in a comment is how the second translator got written.
 *
 * NOT CLAIMED: this does not VALIDATE the definition. A `typeProperties` body
 * that is wrong for its activity type is still wrong after this runs — ADF
 * rejects it at commit, which is the honest outcome. This only puts each key
 * where the service looks for it.
 *
 * Accepts either a full definition (`{ name?, properties }`) or a bare
 * `properties` object; returns the same shape it was given.
 */
export function toAdfWireShape<T>(definition: T): T {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return definition;
  const d = definition as Record<string, unknown>;
  if (d.properties && typeof d.properties === 'object' && !Array.isArray(d.properties)) {
    return { ...d, properties: toAdfWireShape(d.properties) } as T;
  }
  if (!Array.isArray(d.activities)) return definition;
  return { ...d, activities: d.activities.map(normalizeActivity) } as T;
}

/**
 * Map a binding/lookup error to an HTTP status + structured body shape.
 * Routes use this so the editor always gets `{ ok:false, code, error }`.
 */
export function bindingErrorResponse(e: unknown): {
  status: number;
  body: { ok: false; code?: string; error: string; itemType?: string; itemId?: string };
} {
  if (e instanceof UnboundPipelineError) {
    return { status: 412, body: { ok: false, code: 'unbound', error: e.message, itemType: e.itemType, itemId: e.itemId } };
  }
  if (e instanceof FactoryNotConnectedError) {
    return { status: 403, body: { ok: false, code: e.code, error: e.message } };
  }
  if (e instanceof ItemNotFoundError) {
    return { status: 404, body: { ok: false, code: 'not_found', error: e.message, itemType: e.itemType, itemId: e.itemId } };
  }
  const msg = (e as any)?.message || String(e);
  return { status: 502, body: { ok: false, error: msg } };
}
