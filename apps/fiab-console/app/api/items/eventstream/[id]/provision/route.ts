/**
 * POST /api/items/eventstream/[id]/provision
 *
 * Provisions the saved canvas topology onto the Azure-native Eventstream
 * backend — **no Microsoft Fabric required** (per no-fabric-dependency.md):
 *
 *   source ─▶ [Azure Event Hub]  (the transport stream)
 *               │
 *               ▼
 *          [Stream Analytics job]  (the transform, when transforms exist)
 *               │
 *               ▼
 *          destination  (Kusto/ADX or a sink Event Hub)
 *
 * Reads the persisted `{ sources, transforms, sinks }` topology from Cosmos
 * (saved by the visual designer via PUT) and delegates to the SHARED
 * standUpEventstreamAzure() in lib/azure/eventstream-standup.ts — the SAME
 * function the install-time provisioner calls, so an operator-provisioned
 * eventstream and a bundle-installed one stand up the identical Azure backend.
 * Returns the ARM resource IDs of the Event Hub + Stream Analytics job as the
 * provisioning receipt.
 *
 * Honest gates (no vaporware): when the Event Hubs namespace env is unset the
 * route 503s with the exact missing var; when Stream Analytics env is unset but
 * the topology has transforms, the EH side still provisions and the response is
 * `partial:true` with a precise hint naming LOOM_ASA_RG. Stream Analytics is
 * not offered in DoD regions — there the EH side provisions and the response
 * discloses that the transform must run on an alternative processor.
 */

import { NextRequest, NextResponse } from 'next/server';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { loadKustoItem, saveItemState, KustoError } from '@/lib/azure/kusto-client';
import { EventHubsArmError, EventHubConsumerGroupCapError } from '@/lib/azure/eventhubs-client';
import { EventHubsCapacityUnreadableError } from '@/lib/azure/eventhubs-allocator';
import { mergeProvisioningReceipt, flattenReceipt } from '@/lib/azure/auto-bind';
import { decodeIdList } from '@/lib/install/secondary-id-list';
import { SaqlScopeError } from '@/lib/azure/eventstream-saql-scope';
import { NameInUseError } from '@/lib/azure/created-objects';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import {
  standUpEventstreamAzure,
  EventstreamConfigGateError,
  EventstreamSinkDatabaseError,
  type EsSourceNode,
  type EsSinkNode,
  type EsTransformNode,
} from '@/lib/azure/eventstream-standup';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Resolve the topology arrays from persisted state (multi → single → none). */
function resolveTopology(state: Record<string, any> | undefined): {
  sources: EsSourceNode[]; sinks: EsSinkNode[]; transforms: EsTransformNode[];
} {
  const s = state || {};
  const sources: EsSourceNode[] = Array.isArray(s.sources) && s.sources.length
    ? s.sources
    : s.source ? [s.source] : [];
  const sinks: EsSinkNode[] = Array.isArray(s.sinks) && s.sinks.length
    ? s.sinks
    : s.sink ? [s.sink] : [];
  const transforms: EsTransformNode[] = Array.isArray(s.transforms) ? s.transforms : [];
  return { sources, sinks, transforms };
}

/**
 * #5614 - the receipt's consumer groups NEVER shrink. A renamed or removed
 * destination's group still exists on the shared hub until teardown deletes
 * it, and teardown deletes only what the receipt lists, so the receipt keeps
 * the UNION of what it listed before and what this stand-up created.
 */
function unionConsumerGroups(prior: unknown, fresh: readonly string[]): string[] {
  const sids = prior && typeof prior === 'object' ? (prior as { secondaryIds?: Record<string, unknown> }).secondaryIds : undefined;
  const old = decodeIdList(sids?.consumerGroups);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const cg of [...old, ...fresh]) {
    const k = cg.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(cg); }
  }
  return out;
}

export const POST = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const limited = await enforceRateLimit(session, 'provision');
  if (limited) return limited;

  const { id } = params;

  try {
    const item = await loadKustoItem(id, 'eventstream', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });

    const topology = resolveTopology(item.state);
    if (topology.sources.length === 0 || topology.sinks.length === 0) {
      return NextResponse.json(
        {
          ok: false,
          error: 'The topology needs at least one source and one destination before it can be provisioned.',
          hint: 'Add a source and a destination on the canvas, save, then provision.',
        },
        { status: 422 },
      );
    }

    // Shared Azure-native stand-up (Event Hub + optional Stream Analytics).
    // #5614 - placed on the shared workspace hub by default (own hub for a
    // dedicated opt-in or a legacy item), decided from the item's state.
    const result = await standUpEventstreamAzure(item.displayName, id, topology, undefined, {
      workspaceId: item.workspaceId,
      state: item.state as Record<string, unknown> | undefined,
      allowUnrecordedHub: isTenantAdmin(session),
    });
    const priorReceipt = (item.state as Record<string, unknown> | undefined)?.provisioning;

    // Persist the backend refs so GET reports runtimeStatus:'live' (not draft),
    // and - on the shared hub - this item's slice in its server-owned receipt so
    // delete removes exactly these consumer groups and never the shared hub.
    await saveItemState(item, {
      ehId: result.ehId,
      transportHub: result.transportHub,
      eventHubNamespace: result.eventHubNamespace,
      asaJobId: result.asaJobId,
      asaJobName: result.asaJobName,
      provisionedAt: result.provisionedAt,
      ...(result.placement === 'shared'
        ? {
            provisioning: mergeProvisioningReceipt(priorReceipt, flattenReceipt({
              shared: true,
              eventHub: result.transportHub,
              eventHubNamespace: result.eventHubNamespace,
              consumerGroups: unionConsumerGroups(priorReceipt, result.consumerGroups),
            })),
          }
        : {}),
    });

    return NextResponse.json({
      ok: true,
      ehId: result.ehId,
      asaJobId: result.asaJobId,
      steps: result.steps,
      ...(result.partial ? { partial: true } : {}),
      ...(result.hint ? { hint: result.hint } : {}),
      ...(result.kustoHint ? { hint: result.kustoHint } : {}),
    });
  } catch (e: any) {
    if (e instanceof EventstreamConfigGateError) {
      return NextResponse.json(
        {
          ok: false,
          code: 'not_configured',
          error: 'Azure Event Hubs namespace is not configured for this deployment.',
          hint: `Set ${e.missing} (and LOOM_EVENTHUB_SUB / LOOM_EVENTHUB_RG, or LOOM_SUBSCRIPTION_ID / LOOM_DLZ_RG). Deployed by platform/fiab/bicep/modules/landing-zone/eventhubs.bicep. No Microsoft Fabric required.`,
        },
        { status: 503 },
      );
    }
    if (e instanceof EventstreamSinkDatabaseError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message, needsRepick: true }, { status: 409 });
    }
    if (e instanceof SaqlScopeError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: 400 });
    }
    if (e instanceof EventHubConsumerGroupCapError || e instanceof NameInUseError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: 409 });
    }
    // #5614 item 5: capacity could not be READ - not a "full" claim, distinct code.
    if (e instanceof EventHubsCapacityUnreadableError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
    }
    if (e instanceof EventHubsArmError && (e.status === 401 || e.status === 403)) {
      return NextResponse.json(
        {
          ok: false,
          code: 'forbidden',
          error: `Event Hubs ${e.status}: cannot manage the namespace.`,
          hint: 'Grant the Console UAMI (LOOM_UAMI_CLIENT_ID) "Azure Event Hubs Data Owner" + Contributor on the namespace so it can create hubs, consumer groups, and read SAS keys.',
        },
        { status: e.status },
      );
    }
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
