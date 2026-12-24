/**
 * GET  /api/items/eventstream/[id]/dedicated-hub
 *   Where this eventstream's transport lives: `{ dedicated, mode, hub, bound }`
 *   (mode = shared | dedicated | legacy) plus the cost note the toggle shows.
 *
 * POST /api/items/eventstream/[id]/dedicated-hub   body: { dedicated: boolean }
 *   The "Dedicated Event Hub" opt-in (#5614, `.claude/rules/shared-by-default.md`).
 *   Off by default. The choice is written ONLY to the server-owned
 *   `state.provisioning` receipt by THIS route — the generic PATCH cannot set
 *   it (`provisioning` is a SERVER_DERIVED_SCOPE key) and the eventstream PUT
 *   writes only topology keys. Turning it on for an item bound to the shared
 *   workspace hub stands the item up on its own hub (real ARM calls) and
 *   removes its consumer groups from the shared hub. See
 *   `lib/azure/eventstream-dedicated-hub.ts` for every transition.
 *
 * Write-capable workspace roles only (Owner/Admin/Member), the same ladder as
 * the eventstream DELETE.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { loadKustoItemUnscoped, saveItemState, KustoError } from '@/lib/azure/kusto-client';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { EventHubsArmError, EventHubConsumerGroupCapError, deleteConsumerGroup } from '@/lib/azure/eventhubs-client';
import { eventHubsConfigForItem } from '@/lib/azure/eventhubs-allocator';
import {
  standUpEventstreamAzure,
  bundleContentToTopology,
  EventstreamConfigGateError,
  type EsTopology,
} from '@/lib/azure/eventstream-standup';
import { NameInUseError } from '@/lib/azure/created-objects';
import { setDedicatedEventHub, dedicatedHubStatus, type DedicatedHubItem } from '@/lib/azure/eventstream-dedicated-hub';
import { DEDICATED_EVENT_HUB_COST_NOTE } from '@/lib/gates/registry/azure-services';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The item's topology: designer-saved arrays first, else the bundle content. */
function topologyOf(state: Record<string, any>): EsTopology {
  const sources = Array.isArray(state.sources) && state.sources.length ? state.sources : state.source ? [state.source] : [];
  const sinks = Array.isArray(state.sinks) && state.sinks.length ? state.sinks : state.sink ? [state.sink] : [];
  const transforms = Array.isArray(state.transforms) ? state.transforms : [];
  if (sources.length || sinks.length || transforms.length) return { sources, sinks, transforms };
  return bundleContentToTopology(state.content);
}

async function loadAuthorized(session: any, id: string, write: boolean): Promise<{ item: DedicatedHubItem & { raw: any } } | { denied: NextResponse }> {
  const item = await loadKustoItemUnscoped(id, 'eventstream');
  if (!item || !item.workspaceId) return { denied: NextResponse.json({ ok: false, error: 'not found' }, { status: 404 }) };
  const denied = await authorizeItemWorkspace(session, {
    workspaceId: item.workspaceId,
    itemId: item.id,
    itemType: 'eventstream',
    allowReadRoles: !write,
    notFound: 'not found',
  });
  if (denied) return { denied };
  return {
    item: {
      id: item.id,
      displayName: item.displayName,
      workspaceId: item.workspaceId,
      state: (item.state || {}) as Record<string, unknown>,
      raw: item,
    },
  };
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    const r = await loadAuthorized(session, params.id, false);
    if ('denied' in r) return r.denied;
    return NextResponse.json({ ok: true, ...dedicatedHubStatus(r.item), costNote: DEDICATED_EVENT_HUB_COST_NOTE });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const limited = await enforceRateLimit(session, 'provision');
  if (limited) return limited;
  const body = await req.json().catch(() => ({}));
  if (typeof body?.dedicated !== 'boolean') {
    return NextResponse.json({ ok: false, error: 'Body must be { "dedicated": true | false }.' }, { status: 400 });
  }
  try {
    const r = await loadAuthorized(session, params.id, true);
    if ('denied' in r) return r.denied;
    const out = await setDedicatedEventHub(r.item, body.dedicated, {
      standUp: (item, state, steps) =>
        standUpEventstreamAzure(item.displayName, item.id, topologyOf(state as Record<string, any>), steps, {
          workspaceId: item.workspaceId,
          state,
        }),
      // #5614 item 5: the shared slice lives in the item's RECORDED namespace (a spill namespace for a spilled item).
      deleteConsumerGroup: (hub, name) => deleteConsumerGroup(hub, name, eventHubsConfigForItem(r.item.state)),
    });
    if (!out.ok) return NextResponse.json({ ok: false, code: out.code, error: out.error }, { status: out.status });
    if (out.patch) await saveItemState(r.item.raw, out.patch);
    const next = { ...r.item, state: { ...r.item.state, ...(out.patch || {}) } };
    return NextResponse.json({
      ok: true,
      changed: out.changed,
      ...dedicatedHubStatus(next),
      steps: out.steps,
      ...(out.warning ? { warning: out.warning } : {}),
    });
  } catch (e: any) {
    if (e instanceof EventstreamConfigGateError) {
      return NextResponse.json({ ok: false, code: 'not_configured', error: `Azure Event Hubs namespace is not configured (${e.missing}).` }, { status: 503 });
    }
    if (e instanceof EventHubConsumerGroupCapError || e instanceof NameInUseError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: 409 });
    }
    if (e instanceof EventHubsArmError && (e.status === 401 || e.status === 403)) {
      return NextResponse.json({
        ok: false,
        code: 'forbidden',
        error: `Event Hubs ${e.status}: the Console identity cannot create the dedicated hub. Grant the Console UAMI Contributor on the Event Hubs namespace.`,
      }, { status: e.status });
    }
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
