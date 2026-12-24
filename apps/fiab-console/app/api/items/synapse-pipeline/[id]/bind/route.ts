/**
 * Resource-binding endpoint for a Synapse pipeline Loom item.
 *
 *   GET  /api/items/synapse-pipeline/[id]/bind
 *        → { ok, bound: string|null, pipelines: [{name}] }
 *          Returns the current binding (state.pipelineName) plus the list of
 *          REAL pipelines in the workspace so the editor can render its picker.
 *
 *   POST /api/items/synapse-pipeline/[id]/bind
 *        body: { pipelineName }                 → bind to an EXISTING pipeline
 *        body: { create: true, pipelineName }   → CREATE a new empty pipeline
 *                                                  via the real upsert REST, then bind
 *
 * `[id]` is the Loom Cosmos item GUID. Binding is persisted to the item's
 * `state.pipelineName`. Real Synapse dev REST via synapse-dev-client; real
 * Cosmos write via persistBinding. No mocks.
 *
 * #2942 / auto-bind-by-default: the GET AUTO-BINDS before answering, so the
 * editor opens on its canvas instead of a "Bind to an existing pipeline" form.
 * See the ADF sibling's header for the full rationale. `?autoBind=0` opts a
 * single request out for the explicit re-bind flow.
 */

import { NextRequest, NextResponse } from 'next/server';
import { listPipelines, upsertPipeline } from '@/lib/azure/synapse-dev-client';
import {
  loadPipelineItem, persistBinding, bindingErrorResponse, ItemNotFoundError,
  pipelineDefinitionFromContent,
} from '@/lib/azure/pipeline-binding';
import { autoBindOnOpen, autoBindWireStatus } from '@/lib/azure/auto-bind';
import { withSession } from '@/lib/api/route-toolkit';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { assignUnownedPipeline, denySynapseObject, saveSynapseObjectFor } from '@/lib/api/synapse-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'synapse-pipeline';
// An interactively-created pipeline tile aliases to 'data-pipeline' at persist
// time (catalog aliasOf), while bundle-installed items may carry 'synapse-pipeline'.
// Accept BOTH so every persisted form of a Synapse pipeline resolves.
const ACCEPTED_TYPES = [ITEM_TYPE, 'data-pipeline'];
const NAME_RE = /^[A-Za-z0-9_-]{1,140}$/;

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  try {
    const item = await loadPipelineItem(id, ACCEPTED_TYPES, session.claims.oid);
    if (!item) throw new ItemNotFoundError(ITEM_TYPE, id);

    // AUTO-BIND before answering — see the header. Idempotent; a bound item
    // takes the probe path and writes nothing.
    const autoBindRequested = req.nextUrl.searchParams.get('autoBind') !== '0';
    let autoBind: ReturnType<typeof autoBindWireStatus> | undefined;
    if (autoBindRequested) {
      const res = await autoBindOnOpen(item, ITEM_TYPE);
      autoBind = autoBindWireStatus(res.outcome);
    }

    const bound = typeof item.state?.pipelineName === 'string' ? (item.state.pipelineName as string) : null;
    let pipelines: Array<{ name: string }> = [];
    let listError: string | undefined;
    try {
      pipelines = (await listPipelines()).map((p) => ({ name: p.name }));
    } catch (e: any) {
      listError = e?.message || String(e);
    }
    // Preview graph for bundle-installed items: surface the rich activity graph
    // stamped into state.content so the editor can render the FULLY BUILT-OUT
    // canvas. Null when no pipeline content.
    //
    // #3549 — kept when the seed did NOT land, so a real-but-empty pipeline is
    // never presented as complete. See the ADF twin for the full reasoning.
    const seedIncomplete = autoBind?.status === 'bound' && !!autoBind.seedError;
    const preview = bound && !seedIncomplete ? null : pipelineDefinitionFromContent(item.state?.content);
    // G2 — resolves to `svc-synapse`, whose role ("Synapse Administrator (UAMI)
    // on the workspace") is the remediation. Inline literal: see the ADF twin.
    const seedGate = seedIncomplete ? { code: 'synapse_pipeline_seed_incomplete' } : undefined;
    return NextResponse.json({ ok: true, bound, pipelines, listError, preview, autoBind, ...(seedGate ?? {}) });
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
  try {
    const target = await loadPipelineItem(id, ACCEPTED_TYPES, session.claims.oid);
    if (!target) throw new ItemNotFoundError(ITEM_TYPE, id);
    if (create) {
      const properties = { activities: [] };
      const r = await saveSynapseObjectFor(session, target, 'pipeline', pipelineName, properties,
        () => upsertPipeline(pipelineName, { name: pipelineName, properties }));
      if ('denied' in r) return r.denied;
    } else {
      const denied = await denySynapseObject(session, 'pipeline', pipelineName);
      if (denied) return denied;
      // A tenant admin who binds a pipeline no item owns gives it to this item.
      if (isTenantAdmin(session)) await assignUnownedPipeline(target, pipelineName);
    }
    const item = await persistBinding(id, ACCEPTED_TYPES, session.claims.oid, { pipelineName });
    return NextResponse.json({ ok: true, bound: pipelineName, created: create, item });
  } catch (e) {
    const { status, body: errBody } = bindingErrorResponse(e);
    return NextResponse.json(errBody, { status });
  }
});
