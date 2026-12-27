/**
 * Resource-binding endpoint for an ADF pipeline Loom item.
 *
 *   GET  /api/items/adf-pipeline/[id]/bind
 *        → { ok, bound: string|null, pipelines: [{name}], autoBind }
 *          AUTO-BINDS the item first (see below), then returns the resulting
 *          binding plus the list of REAL pipelines in the factory so the editor
 *          can still offer an explicit re-bind to a different factory.
 *
 *   POST /api/items/adf-pipeline/[id]/bind
 *        body: { pipelineName }                 → bind to an EXISTING pipeline
 *        body: { create: true, pipelineName }   → CREATE a new empty pipeline
 *                                                  via the real upsert REST, then bind
 *
 * `[id]` is the Loom Cosmos item GUID. Binding is persisted to the item's
 * `state.pipelineName`. Real ARM REST via adf-client; real Cosmos write via
 * persistBinding. No mocks.
 *
 * ---------------------------------------------------------------------------
 * #2942 / auto-bind-by-default — WHY THE GET NOW PROVISIONS
 * ---------------------------------------------------------------------------
 * This GET used to answer `bound: null` for any item nobody had hand-bound, and
 * the editor rendered a *"Bind to an existing pipeline"* form IN PLACE OF ITS
 * CANVAS. Live, that form was a dead end: the dropdown read "No pipelines
 * found" and **Bind** was disabled, so there was no path from that screen to a
 * working canvas and the entire authoring ribbon was inert behind it.
 *
 * `.claude/rules/auto-bind-by-default.md` makes that a defect rather than an
 * honest gate: "The editor NEVER opens on a 'bind me first' form" and "Creating
 * a Loom item PROVISIONS AND BINDS its backing resource." So the GET now calls
 * `autoBindOnOpen`, which creates-or-attaches the ADF pipeline named after the
 * item and persists the binding. The response shape is UNCHANGED apart from the
 * additive `autoBind` field, so an older client still works.
 *
 * `?autoBind=0` opts a single request out — used by the editor's explicit
 * "re-bind to a different factory" flow, which must be able to see the raw
 * unbound state and the candidate list without the platform re-binding
 * underneath it.
 */

import { NextRequest, NextResponse } from 'next/server';
import { saveAdfObject } from '@/lib/api/adf-definition-access';
import { listPipelines, upsertPipeline } from '@/lib/azure/adf-client';
import { factoryOverrideFromSearchParams, isConnectedFactory, withFactoryOverride } from '@/lib/azure/adf-factory-context';
import {
  loadPipelineItem, persistBinding, bindingErrorResponse, ItemNotFoundError,
  pipelineDefinitionFromContent,
} from '@/lib/azure/pipeline-binding';
import { autoBindOnOpen, autoBindWireStatus } from '@/lib/azure/auto-bind';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'adf-pipeline';
// An interactively-created pipeline tile aliases to 'data-pipeline' at persist
// time (catalog aliasOf), while bundle-installed items may carry 'adf-pipeline'.
// Accept BOTH so every persisted form of an ADF pipeline resolves.
const ACCEPTED_TYPES = [ITEM_TYPE, 'data-pipeline'];
const NAME_RE = /^[A-Za-z0-9_-]{1,140}$/;

/** Selecting a factory the item is not connected to is a tenant-admin action. */
const CONNECT_FACTORY_ADMIN_ONLY = {
  reason: 'Connecting an item to a Data Factory other than the one this deployment uses is restricted to tenant admins.',
};

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  // The editor appends the SELECTED factory's coords (factorySubscriptionId /
  // factoryResourceGroup / factoryName) when a factory is picked; the pipeline
  // list then comes from THAT factory instead of the env default (fixing the
  // "No pipelines found" divergence from the Factory Resources tree). Absent →
  // env-default factory (unchanged).
  const override = factoryOverrideFromSearchParams(req.nextUrl.searchParams);
  try {
    const item = await loadPipelineItem(id, ACCEPTED_TYPES, session.claims.oid);
    if (!item) throw new ItemNotFoundError(ITEM_TYPE, id);
    const connected = isConnectedFactory(override, item.state);
    if (!connected) {
      const denied = requireTenantAdmin(session, CONNECT_FACTORY_ADMIN_ONLY);
      if (denied) return denied;
    }

    // AUTO-BIND (auto-bind-by-default). Create-or-attach the ADF pipeline named
    // after this item and persist the binding, so the editor's very first read
    // already has a canvas to open. Idempotent: an item that is already bound to
    // a live pipeline takes the probe path and writes nothing.
    //
    // `?autoBind=0` is the explicit re-bind escape hatch — the power-user flow
    // that wants to SEE the unbound state and pick a different factory.
    // A read never connects the item to another factory: that is the POST.
    const autoBindRequested = connected && req.nextUrl.searchParams.get('autoBind') !== '0';
    let autoBind: ReturnType<typeof autoBindWireStatus> | undefined;
    if (autoBindRequested) {
      // Run inside the SELECTED factory override so a user who has picked a
      // factory in the editor gets the pipeline created in THAT factory rather
      // than the env default.
      const res = await withFactoryOverride(override, () => autoBindOnOpen(item, ITEM_TYPE));
      autoBind = autoBindWireStatus(res.outcome);
    }

    const bound = typeof item.state?.pipelineName === 'string' ? (item.state.pipelineName as string) : null;
    // Best-effort: list real pipelines for the picker. If the factory env vars
    // aren't set, surface the message instead of failing the whole response.
    let pipelines: Array<{ name: string }> = [];
    let listError: string | undefined;
    try {
      pipelines = (await withFactoryOverride(override, () => listPipelines())).map((p) => ({ name: p.name }));
    } catch (e: any) {
      listError = e?.message || String(e);
    }
    // Preview graph for bundle-installed items: surface the rich activity graph
    // stamped into state.content so the editor can render the FULLY BUILT-OUT
    // canvas. Null when no pipeline content.
    //
    // #3549 — WHY THIS IS NOT SIMPLY `bound ? null : …`. Suppressing the
    // preview the moment an item is bound is correct only when the BOUND OBJECT
    // actually holds the content. When auto-bind created the pipeline but could
    // not author the graph into it (`seedError` — an RBAC refusal, or a
    // Databricks linked service this estate cannot satisfy), the live pipeline
    // is real and EMPTY, and suppressing the preview here is what made that
    // state indistinguishable from a healthy one. So we keep the preview
    // whenever the seed did not land, and the editor can render the authored
    // graph instead of presenting an empty pipeline as complete.
    const seedIncomplete = autoBind?.status === 'bound' && !!autoBind.seedError;
    const preview = bound && !seedIncomplete ? null : pipelineDefinitionFromContent(item.state?.content);
    // G2 — a machine-readable gate code so /admin/gates and the Copilot gate
    // tool can resolve this state. It maps to `svc-adf`, whose declared role
    // ("Data Factory Contributor (UAMI) on the factory") is exactly the
    // remediation for a refused pipeline-definition write. Written as an inline
    // literal because lib/gates/__tests__/route-gate-codes.test.ts reads this
    // file's SOURCE for the emitted-code shape — a value hidden behind a
    // variable would sail past that guard.
    const seedGate = seedIncomplete ? { code: 'adf_pipeline_seed_incomplete' } : undefined;
    // Surface the SELECTED factory the item was bound against (persisted at bind
    // time) so the editor rehydrates its factory picker + Factory Resources tree
    // on reload — keeping the tree, the bind list, and the bound item all on the
    // same factory. Null when bound to the env-default factory (no coords saved).
    const st = (item.state || {}) as Record<string, unknown>;
    const bf = {
      name: typeof st.factory === 'string' && st.factory ? st.factory : undefined,
      subscriptionId: typeof st.factorySubscriptionId === 'string' && st.factorySubscriptionId ? st.factorySubscriptionId : undefined,
      resourceGroup: typeof st.factoryResourceGroup === 'string' && st.factoryResourceGroup ? st.factoryResourceGroup : undefined,
    };
    const boundFactory = bf.name || bf.subscriptionId || bf.resourceGroup ? bf : null;
    return NextResponse.json({ ok: true, bound, pipelines, listError, preview, boundFactory, autoBind, ...(seedGate ?? {}) });
  } catch (e) {
    const { status, body } = bindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const body = await req.json().catch(() => ({}));
  const pipelineName = typeof body?.pipelineName === 'string' ? body.pipelineName.trim() : '';
  const create = body?.create === true;
  if (!pipelineName) {
    return NextResponse.json({ ok: false, error: 'pipelineName is required' }, { status: 400 });
  }
  if (!NAME_RE.test(pipelineName)) {
    return NextResponse.json({ ok: false, error: 'pipelineName must be 1-140 chars: letters, digits, _ or -' }, { status: 400 });
  }
  // The SELECTED factory (query params) is where Create-&-bind provisions the
  // new pipeline, and its coords are persisted onto the item so every later
  // run/save/validate targets the same factory the item was bound against.
  const override = factoryOverrideFromSearchParams(req.nextUrl.searchParams);
  try {
    // Edit access to the item first, then the factory: nothing is created for a
    // request that will not be able to bind.
    const target = await loadPipelineItem(id, ACCEPTED_TYPES, session.claims.oid);
    if (!target) throw new ItemNotFoundError(ITEM_TYPE, id);
    if (!isConnectedFactory(override, target.state)) {
      const denied = requireTenantAdmin(session, CONNECT_FACTORY_ADMIN_ONLY);
      if (denied) return denied;
    }
    if (create) {
      // Create a new empty pipeline in the SELECTED (or env-default) factory via
      // the real upsert REST, then bind the Loom item to it.
      const properties = { activities: [] };
      const r = await withFactoryOverride(override, () => saveAdfObject(session, target, 'pipeline', pipelineName, properties,
        () => upsertPipeline(pipelineName, { name: pipelineName, properties })));
      if ('denied' in r) return r.denied;
    }
    const item = await persistBinding(id, ACCEPTED_TYPES, session.claims.oid, {
      pipelineName,
      factory: override?.factoryName ?? '',
      factorySubscriptionId: override?.subscriptionId ?? '',
      factoryResourceGroup: override?.resourceGroup ?? '',
    }, { connectFactory: true });
    return NextResponse.json({ ok: true, bound: pipelineName, created: create, item });
  } catch (e) {
    const { status, body: errBody } = bindingErrorResponse(e);
    return NextResponse.json(errBody, { status });
  }
});
