/**
 * workspace-bindings — best-effort post-create side-effects when a Loom
 * workspace is created with capacity + domain selected:
 *
 *   1. Capacity → Fabric assignToCapacity (queued if no bound Fabric
 *      group yet — captured as `queued` status; the first PBI-backed
 *      artifact create will do the actual assignment)
 *   2. Domain → Purview catalog register (workspace asset under the
 *      domain) + marketplace listing publish (Cosmos
 *      `marketplace-listings` container)
 *
 * Both run as best-effort — failures get captured into the workspace
 * doc's `capacityAssignment` / `domainRegistration` status fields so the
 * UI can surface them, but the workspace itself was already persisted
 * by the time these run.
 */

import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { workspaceScopedCredential } from '@/lib/azure/workspace-credential-factory';
import type { Workspace } from '@/lib/types/workspace';
import { assignWorkspaceToCapacity, FabricError } from './fabric-client';
import { registerAtlasEntity, deleteAtlasEntityByQualifiedName, PurviewError, PurviewNotConfiguredError } from './purview-client';
import type { TeardownResourceResult } from './resource-teardown';
import { marketplaceListingsContainer } from './cosmos-client';
import { armBase, armScope } from './cloud-endpoints';
import {
  createWorkspaceUami,
  workspaceIdentityConfigGate,
  workspaceIdentityMode,
  workspaceUamiName,
} from './workspace-identity-client';
import { ensureWorkspaceGrants } from './workspace-grants';

export { workspaceIdentityProvisioningEnabled } from './workspace-identity-client';

export interface BindingResult {
  capacityAssignment?: Workspace['capacityAssignment'];
  domainRegistration?: Workspace['domainRegistration'];
  backingRgProvision?: Workspace['backingRgProvision'];
  workspaceIdentity?: Workspace['workspaceIdentity'];
  /** W4-1: the auto-bound API Gateway Plane cost center (code = workspace slug). */
  costCenter?: { status: 'created' | 'exists' | 'skipped' | 'failed'; id?: string; code?: string; error?: string; at: string };
}

export interface BindingOptions {
  /** When true, provision a dedicated Azure resource group for this workspace. */
  provisionBackingRg?: boolean;
}

/**
 * Run all side-effects after a workspace create. Never throws — every
 * error is captured into the returned status fields. Callers MUST
 * `replace()` the workspace document with the merged result so the UI
 * shows the right state.
 */
export async function applyWorkspaceBindings(ws: Workspace, opts: BindingOptions = {}): Promise<BindingResult> {
  const out: BindingResult = {};

  // --- Capacity binding ---
  if (ws.capacity) {
    if (ws.fabricGroupId) {
      try {
        await assignWorkspaceToCapacity(ws.fabricGroupId, ws.capacity);
        out.capacityAssignment = {
          status: 'assigned',
          capacityId: ws.capacity,
          at: new Date().toISOString(),
        };
      } catch (e: any) {
        out.capacityAssignment = {
          status: 'failed',
          capacityId: ws.capacity,
          error: e instanceof FabricError
            ? `Fabric ${e.status}: ${e.message}`
            : (e?.message || String(e)),
          at: new Date().toISOString(),
        };
      }
    } else {
      // No bound Fabric/Power BI group yet — that's normal for a brand-new
      // Loom workspace. Queue the assignment for the first PBI-backed
      // artifact create. The lazy-bind logic in the PBI editors picks
      // this up.
      out.capacityAssignment = {
        status: 'queued',
        capacityId: ws.capacity,
        queuedReason:
          'No bound Fabric/Power BI group on this workspace yet. ' +
          'The first PBI-backed artifact (Report / Semantic Model / Dashboard) ' +
          "will create the Fabric group and assign it to the chosen capacity.",
        at: new Date().toISOString(),
      };
    }
  }

  // --- Domain → Purview register + marketplace publish ---
  if (ws.domain) {
    const purviewSucceeded = await tryRegisterInPurview(ws);
    const marketplaceListingId = await publishToMarketplace(ws, purviewSucceeded?.guid);

    if (purviewSucceeded?.guid) {
      out.domainRegistration = {
        status: 'registered',
        purviewAssetGuid: purviewSucceeded.guid,
        marketplaceListingId,
        at: new Date().toISOString(),
      };
    } else {
      out.domainRegistration = {
        status: 'failed',
        marketplaceListingId,
        error: purviewSucceeded?.error || 'Purview registration failed; marketplace listing still published.',
        at: new Date().toISOString(),
      };
    }
  }

  // --- Optional dedicated backing resource group (ARM PUT) ---
  if (opts.provisionBackingRg) {
    out.backingRgProvision = await tryProvisionBackingRg(ws);
  }

  // --- I1: per-workspace managed identity (uami-ws-<id> + scoped grants) ---
  // Always recorded (a 'skipped' status with mode off is the regression-guard
  // receipt); provisions ONLY when LOOM_WORKSPACE_IDENTITY_MODE != off AND the
  // sub/RG config gate is clear. Best-effort — never blocks the create.
  out.workspaceIdentity = await applyWorkspaceIdentity(ws);

  // --- W4-1: auto-bound cost center (code = workspace slug); best-effort, never throws ---
  out.costCenter = await (await import('@/lib/api-gateway/cost-centers/workspace-hook')).applyWorkspaceCostCenter(ws);

  return out;
}

// ---------------------------------------------------------------------------
// I1 — per-workspace managed identity, provision-on-create.
//
// Activates the DORMANT workspace-identity-client scaffolding: creates
// uami-ws-<workspaceId> via ARM (same name the bulk/IaC path
// landing-zone/workspace-identity.bicep uses, so the two paths converge) and
// idempotently PUTs its scoped lake grant. All ARM writes ride the client's
// serialized throttle queue (UAMI 2-req/s/sub create throttle + the general
// ~200-token ARM write bucket — Learn: request-limits-and-throttling).
// Best-effort: every outcome (including 'skipped' when mode=off, the default)
// is captured into the returned status block; NEVER throws.
// ---------------------------------------------------------------------------
export async function applyWorkspaceIdentity(ws: Workspace): Promise<Workspace['workspaceIdentity']> {
  const at = new Date().toISOString();
  const mode = workspaceIdentityMode();
  if (mode === 'off') return { status: 'skipped', at };
  const gate = workspaceIdentityConfigGate();
  if (gate) {
    return { status: 'skipped', mode, at, error: `Per-workspace identity is ON (mode=${mode}) but not configured — set ${gate.missing}.` };
  }
  const location = process.env.LOOM_LOCATION || process.env.LOOM_REGION || process.env.LOOM_ALERT_LOCATION;
  if (!location) {
    return { status: 'failed', mode, at, uamiName: workspaceUamiName(ws.id), error: 'LOOM_LOCATION (or LOOM_REGION) is not set — cannot create the workspace UAMI.' };
  }
  try {
    const uami = await createWorkspaceUami(ws.id, location);
    const grants = await ensureWorkspaceGrants(ws, uami);
    return {
      status: 'provisioned',
      uamiName: uami.name || workspaceUamiName(ws.id),
      uamiClientId: uami.clientId,
      principalId: uami.principalId,
      grants,
      mode: mode === 'enforce' ? 'enforce' : 'shadow',
      at,
    };
  } catch (e: any) {
    return { status: 'failed', mode, at, uamiName: workspaceUamiName(ws.id), error: e?.message || String(e) };
  }
}

// ---------------------------------------------------------------------------
// Backing resource group — optional dedicated Azure RG per workspace.
//
// ARM PUT /subscriptions/{sub}/resourceGroups/{name}?api-version=2021-04-01.
// Uses the Console UAMI ARM credential (Contributor at subscription scope, the
// same identity the setup/scaling clients use). Sovereign-cloud correct via
// armBase()/armScope(). Best-effort — any failure is captured into the status
// field and never blocks the workspace create.
// ---------------------------------------------------------------------------

const ARM_RG_API = '2021-04-01';
// I5 pilot migration: the backing-RG ARM credential rides the factory's shared
// chain (Aca-first → MI → DAC — arm-credential.ts), resolved per getToken call.
const armCredential = workspaceScopedCredential();

/** Build the backing RG name from the configurable prefix + a short workspace id. */
export function backingRgName(ws: Pick<Workspace, 'id'>): string {
  const prefix = process.env.LOOM_WORKSPACE_RG_PREFIX || 'rg-loom-ws-';
  return `${prefix}${ws.id.replace(/-/g, '').slice(0, 8)}`;
}

async function tryProvisionBackingRg(ws: Workspace): Promise<Workspace['backingRgProvision']> {
  const at = new Date().toISOString();
  const sub = process.env.LOOM_SUBSCRIPTION_ID;
  const location = process.env.LOOM_LOCATION || process.env.LOOM_REGION || process.env.LOOM_ALERT_LOCATION;
  if (!sub) {
    return { status: 'failed', error: 'LOOM_SUBSCRIPTION_ID is not set — cannot create a backing resource group.', at };
  }
  if (!location) {
    return { status: 'failed', error: 'LOOM_LOCATION (or LOOM_REGION) is not set — cannot create a backing resource group.', at };
  }
  const rgName = backingRgName(ws);
  try {
    const t = await armCredential.getToken(armScope());
    if (!t?.token) return { status: 'failed', rgName, error: 'Failed to acquire ARM token for resource-group provision.', at };
    const url = `${armBase()}/subscriptions/${sub}/resourceGroups/${encodeURIComponent(rgName)}?api-version=${ARM_RG_API}`;
    // GET BEFORE PUT (#5612): a PUT on an existing RG would overwrite its tags
    // and make a customer's RG indistinguishable from one Loom created.
    const probe = await armCountedFetch(url, { method: 'GET', headers: { authorization: `Bearer ${t.token}` }, cache: 'no-store' });
    if (probe.ok) {
      const existing: any = await probe.json().catch(() => ({}));
      const ours = existing?.tags?.loomWorkspaceId === ws.id && existing?.tags?.managedBy === 'csa-loom';
      // Self-heal keeps the recorded ownership; adopting a foreign RG is NOT ownership. No PUT either way.
      return {
        status: 'provisioned',
        rgName,
        createdByLoom: ours ? ws.backingRgProvision?.createdByLoom === true : false,
        ...(ours ? {} : { adopted: true }),
        at,
      };
    }
    if (probe.status !== 404) {
      return { status: 'failed', rgName, error: `ARM ${probe.status} probing the resource group before create; not created.`, at };
    }
    const res = await armCountedFetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        location,
        tags: { loomWorkspaceId: ws.id, loomWorkspaceName: ws.name, managedBy: 'csa-loom' },
      }),
      cache: 'no-store',
    });
    if (!res.ok) {
      const body = await res.text();
      return {
        status: 'failed',
        rgName,
        error: `ARM ${res.status}: ${body.slice(0, 300)}${res.status === 403 ? ' (grant the Console UAMI Contributor at subscription scope)' : ''}`,
        at,
      };
    }
    return { status: 'provisioned', rgName, createdByLoom: true, creationEvidence: `GET 404 then PUT ${res.status}`, at };
  } catch (e: any) {
    return { status: 'failed', rgName, error: e?.message || String(e), at };
  }
}

/** Atlas identity create registers; delete must target the same pair. */
const WS_ATLAS_TYPE = 'fabric_workspace';
const wsAtlasQualifiedName = (id: string) => `https://app.fabric.microsoft.com/groups/${id}`;
/** Marketplace listing id create publishes. */
export const workspaceListingId = (id: string) => `ws-${id}`;

const errMsg = (e: any) => (e?.message || String(e)).slice(0, 300);
const isGone = (e: any) => e?.code === 404 || e?.statusCode === 404 || (e instanceof PurviewError && e.status === 404);

/**
 * #5612 - undo the registrations create made: the Purview Atlas entity, the
 * marketplace listing `ws-<id>`, and (cascade only) the dedicated backing RG.
 * Idempotent (already-gone = `not_found`, counted as removed). NEVER throws;
 * a failure is returned as `result:'error'` so callers surface it as an orphan.
 * Does nothing for a workspace that never registered or provisioned anything.
 */
export async function teardownWorkspaceBindings(
  ws: Workspace,
  opts: { cascade?: boolean } = {},
): Promise<TeardownResourceResult[]> {
  const out: TeardownResourceResult[] = [];
  const registered = !!(ws.domainRegistration || ws.domain);

  if (registered) {
    const qn = wsAtlasQualifiedName(ws.id);
    try {
      const removed = await deleteAtlasEntityByQualifiedName(WS_ATLAS_TYPE, qn);
      out.push({ kind: 'purview-atlas-entity', ref: qn, result: removed ? 'deleted' : 'not_found' });
    } catch (e: any) {
      if (e instanceof PurviewNotConfiguredError && !ws.domainRegistration?.purviewAssetGuid) {
        out.push({ kind: 'purview-atlas-entity', ref: qn, result: 'skipped', error: 'Purview not configured and no asset was ever recorded.' });
      } else if (isGone(e)) {
        out.push({ kind: 'purview-atlas-entity', ref: qn, result: 'not_found' });
      } else {
        out.push({ kind: 'purview-atlas-entity', ref: qn, result: 'error', error: errMsg(e) });
      }
    }

    const listingId = workspaceListingId(ws.id);
    try {
      const c = await marketplaceListingsContainer();
      await c.item(listingId, ws.tenantId).delete();
      out.push({ kind: 'marketplace-listing', ref: listingId, result: 'deleted' });
    } catch (e: any) {
      out.push(isGone(e)
        ? { kind: 'marketplace-listing', ref: listingId, result: 'not_found' }
        : { kind: 'marketplace-listing', ref: listingId, result: 'error', error: errMsg(e) });
    }
  }

  const rg = ws.backingRgProvision;
  if (opts.cascade && rg?.status === 'provisioned' && rg.rgName) {
    out.push(await teardownBackingRg(ws, rg.rgName));
  }
  return out;
}

/** Delete the dedicated RG only when Loom provably created it (recorded + derived name + tags). */
async function teardownBackingRg(ws: Workspace, rgName: string): Promise<TeardownResourceResult> {
  const kind = 'backing-resource-group';
  if (ws.backingRgProvision?.createdByLoom !== true) {
    return { kind, ref: rgName, result: 'skipped', error: 'Not recorded as created by Loom (adopted, or created before ownership was recorded); not deleted.' };
  }
  if (rgName !== backingRgName(ws)) {
    return { kind, ref: rgName, result: 'skipped', error: 'Recorded RG name is not the Loom-derived name for this workspace; not deleted.' };
  }
  const sub = process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) return { kind, ref: rgName, result: 'error', error: 'LOOM_SUBSCRIPTION_ID is not set - cannot verify or delete the backing resource group.' };
  try {
    const t = await armCredential.getToken(armScope());
    if (!t?.token) return { kind, ref: rgName, result: 'error', error: 'Failed to acquire ARM token for resource-group delete.' };
    const url = `${armBase()}/subscriptions/${sub}/resourceGroups/${encodeURIComponent(rgName)}?api-version=${ARM_RG_API}`;
    const headers = { authorization: `Bearer ${t.token}` };
    const got = await armCountedFetch(url, { method: 'GET', headers, cache: 'no-store' });
    if (got.status === 404) return { kind, ref: rgName, result: 'not_found' };
    if (!got.ok) return { kind, ref: rgName, result: 'error', error: `ARM ${got.status} reading the resource group; not deleted.` };
    const body: any = await got.json().catch(() => ({}));
    if (body?.tags?.loomWorkspaceId !== ws.id || body?.tags?.managedBy !== 'csa-loom') {
      return { kind, ref: rgName, result: 'skipped', error: 'Resource group is not tagged as created by Loom for this workspace; not deleted.' };
    }
    const del = await armCountedFetch(url, { method: 'DELETE', headers, cache: 'no-store' });
    if (del.status === 404) return { kind, ref: rgName, result: 'not_found' };
    if (!del.ok) return { kind, ref: rgName, result: 'error', error: `ARM ${del.status} deleting the resource group.` };
    return { kind, ref: rgName, result: 'deleted' };
  } catch (e: any) {
    return { kind, ref: rgName, result: 'error', error: errMsg(e) };
  }
}

async function tryRegisterInPurview(ws: Workspace): Promise<{ guid?: string; error?: string }> {
  try {
    // CLASSIC Data Map: register the workspace as an Atlas entity. (Data
    // products are a unified-catalog-only concept and are not available on the
    // classic Data Map account — see purview-client.ts.) Atlas dedupes on the
    // qualifiedName, so re-creating a workspace with the same id is idempotent.
    const upsert = await registerAtlasEntity({
      typeName: WS_ATLAS_TYPE,
      qualifiedName: wsAtlasQualifiedName(ws.id),
      displayName: ws.name,
      comment: ws.description || `Loom workspace ${ws.name}`,
      owner: ws.createdBy,
      attributes: {
        loomDomain: ws.domain || 'default',
        loomWorkspaceId: ws.id,
      },
    });
    return { guid: upsert.primaryGuid };
  } catch (e: any) {
    if (e instanceof PurviewNotConfiguredError) {
      // Also covers PurviewUnifiedCatalogGateError (a subclass) — though
      // registerAtlasEntity is a classic Data Map call and won't gate.
      return {
        error:
          'Purview not configured (LOOM_PURVIEW_ACCOUNT env var unset). ' +
          'Workspace created; domain tag persisted; Purview registration skipped.',
      };
    }
    if (e instanceof PurviewError) {
      return { error: `Purview ${e.status || 502}: ${e.message}` };
    }
    return { error: e?.message || String(e) };
  }
}

async function publishToMarketplace(ws: Workspace, purviewGuid?: string): Promise<string | undefined> {
  try {
    const c = await marketplaceListingsContainer();
    const listing = {
      id: workspaceListingId(ws.id),
      tenantId: ws.tenantId,
      workspaceId: ws.id,
      name: ws.name,
      description: ws.description,
      domain: ws.domain,
      owner: ws.createdBy,
      sensitivity: 'Internal',
      purviewAssetGuid: purviewGuid,
      publishedAt: new Date().toISOString(),
      status: 'published',
    };
    const { resource } = await c.items.upsert(listing);
    return (resource as any)?.id || listing.id;
  } catch {
    // Marketplace publish is non-critical — swallow + return undefined.
    return undefined;
  }
}
