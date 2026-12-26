/**
 * /api/items/semantic-model/[id]/model — the unified "Model view" surface for a
 * Loom semantic model. It serves several complementary editor surfaces over ONE
 * route (the BFF dispatches on request shape). This route is a THIN DISPATCHER
 * (rel-T64): the session + workspace guard and the shape-based dispatch live
 * here; every concern's implementation lives in a reusable lib/semantic-model/
 * module:
 *
 *  A) Relationship diagram + drill hierarchies (the model.bim canvas):
 *       GET                       → tables + relationships + hierarchies + tmslPreview
 *       POST  {relationship}      → create a relationship  (Cosmos; opt-in XMLA/Fabric)
 *       POST  {hierarchy}         → create a drill hierarchy
 *       PUT   {relId, active}     → toggle a relationship active / inactive
 *       DELETE ?relId= | ?hierarchyId=  → remove a relationship / hierarchy
 *     → lib/semantic-model/model-context.ts
 *
 *  B) Calculation groups + field parameters (the Advanced tab):
 *       POST  {calculationGroups?, fieldParameters?}  → save them
 *     → lib/semantic-model/calc-objects.ts
 *
 *  C) Automatic aggregations — POST {action:'aggregation', ...}
 *     → lib/semantic-model/aggregations.ts
 *
 *  • Plan-metrics writeback (audit-T13) — POST {planMetrics}
 *     → lib/semantic-model/plan-metrics.ts
 *  • Wave-3 modeling objects — POST {whatIfParameter|calculatedTable|dateTableMark|measure}
 *     → lib/semantic-model/modeling-objects.ts
 *  • XMLA writes — PUT {measureName,...} + PATCH {op:'alter-column'|...}
 *     → lib/semantic-model/xmla-writes.ts
 *
 * NO-FABRIC-DEPENDENCY (.claude/rules/no-fabric-dependency.md): the DEFAULT
 * backend is the Loom-native tabular layer — relationships, hierarchies, calc
 * groups, field parameters, and Wave-3 modeling objects are persisted in Cosmos
 * and the full surface renders with NO Fabric/Power BI workspace and NO Analysis
 * Services server bound. Opt-in write backends (AAS XMLA / Fabric REST / Power BI)
 * are each honestly gated, never on the default path; a backend write that fails
 * is surfaced but never drops the Cosmos write (the source of truth).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { withQueryCache } from '@/lib/azure/query-cache';
import { type ModelWriteRequest } from '@/lib/azure/powerbi-client';
import {
  readSmModelState, writeSmModelState,
  normalizeSmRelationship, normalizeSmHierarchy,
  upsertSmRelationship, removeSmRelationship,
  upsertSmHierarchy, removeSmHierarchy,
} from '../../../_lib/semantic-model-store';
import {
  loadModelContext, columnIndexOf, mergeRelationships, buildPreview,
  storedToCanvas, backendAvailability, writeBackendRelationship, writeBackendHierarchy,
} from '@/lib/semantic-model/model-context';
import { backendName, loadCalcObjects, handleCalcPost } from '@/lib/semantic-model/calc-objects';
import { handleAggregationPost, type AggregationRequest } from '@/lib/semantic-model/aggregations';
import { handlePlanMetricsPost, type PlanMetricsBody } from '@/lib/semantic-model/plan-metrics';
import {
  readLoomModelState,
  handleWhatIfPost, handleCalculatedTablePost, handleDateTableMarkPost, handleMeasurePost,
} from '@/lib/semantic-model/modeling-objects';
import { handleMeasurePut, handleColumnPatch } from '@/lib/semantic-model/xmla-writes';
import { withSession } from '@/lib/api/route-toolkit';
import { denyUnlessTenantAdmin } from '@/lib/api/scale-role';
import { denyPowerBiItem } from '@/app/api/items/_lib/power-bi-item-access';
import { getDataset } from '@/lib/azure/powerbi-client';
import { getPbiWorkspaceMapping } from '@/lib/azure/powerbi-workspace-mapping';
import type { SessionPayload } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * #2941 — the workspace guard. `?workspaceId=` is OPTIONAL on the wire, so the
 * guard resolves the workspace from the ITEM when the param is absent rather
 * than skipping authorization; `SM_NOT_FOUND` keeps the existing 404 wording so
 * the editor's error handling and the not-403 (no existence leak) shape are
 * unchanged.
 */
const SM_ITEM_TYPE = 'semantic-model' as const;
const SM_NOT_FOUND = 'semantic model not found';

/**
 * The model is a Loom item that the caller can open (read) or edit (write), or,
 * with a Power BI workspace, a dataset that the caller's own account can open. An
 * id that names neither is refused, whatever workspace the request names.
 */
async function denyModel(session: SessionPayload, id: string, workspaceId: string | null, mode: 'read' | 'write') {
  return await authorizeItemWorkspace(session, {
    workspaceId: null, itemId: id, itemType: SM_ITEM_TYPE, notFound: SM_NOT_FOUND,
    powerBiId: !!workspaceId,
    ...(mode === 'read' ? { allowReadRoles: true } : {}),
  }) ?? await denyPowerBiItem(session, {
    id, itemType: SM_ITEM_TYPE, label: 'semantic model',
    // The editor names the Loom workspace; Power BI needs the one it is mapped to.
    open: workspaceId ? async () => getDataset((await getPbiWorkspaceMapping(workspaceId, { callerTid: session.claims.tid }))?.pbiWorkspaceId || workspaceId, id) : undefined,
  }, mode);
}

/** These writes go to the live model only, with Loom's identity, so nothing is left to save for others. */
const denyLiveModel = (session: SessionPayload) => denyUnlessTenantAdmin(
  session,
  'This change goes straight to the live model on Analysis Services, which Loom writes with its own identity, so only a tenant admin can make it here.',
  'Ask a tenant admin to make it, or save the measure or table in the model\'s Loom definition.',
);

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  if (!id || id === 'new') {
    return NextResponse.json({
      ok: true, tables: [], measures: [], relationships: [], hierarchies: [], tmslPreview: '',
      xmlaAvailable: false, fabricAvailable: false,
      calculationGroups: [], fieldParameters: [], backend: backendName(),
      whatIfParameters: [], calculatedTables: [], dateTables: [],
    });
  }
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  // READ surface → `allowReadRoles` (any workspace role may look at the model).
  // The guard is UNSKIPPABLE: with no `?workspaceId=` it resolves the workspace
  // from the item itself. See authorizeItemWorkspace (#2941).
  {
    const denied = await denyModel(session, id, workspaceId, 'read');
    if (denied) return denied;
  }
  const tenantId = session.claims.oid;

  // Expensive Fields-pane read (Cosmos/PBI tables + relationships + calc objects)
  // wrapped in withQueryCache — passthrough unless LOOM_QUERY_CACHE=on (identical
  // when off); oid-prefixed key so no cross-tenant bleed.
  const { mctx, state, modelState, calc } = await withQueryCache(
    tenantId,
    `sm:model:${id}:${workspaceId || ''}`,
    30_000,
    async () => {
      const mctx = await loadModelContext(id, workspaceId, tenantId);
      const state = await readSmModelState(id, tenantId);
      const modelState = await readLoomModelState(id, tenantId);
      const calc = await loadCalcObjects(req, id, tenantId);
      return { mctx, state, modelState, calc };
    },
  );
  const merged = mergeRelationships(mctx.baseRels, state.relationships);
  const tmslPreview = buildPreview(mctx, merged, state, modelState.state.dateTables || []);

  return NextResponse.json({
    ok: true,
    modelName: mctx.modelName,
    tables: mctx.tables,
    // Loom-native measures (Cosmos content) flattened with home table — lets the
    // editor's Model-view surface render measures with NO Power BI dataset bound.
    measures: mctx.measures ?? [],
    relationships: merged,
    hierarchies: state.hierarchies,
    tmslPreview,
    calculationGroups: calc.calculationGroups,
    fieldParameters: calc.fieldParameters,
    backend: calc.backend,
    // Wave-3 modeling objects (from state.model — Azure-native, no Fabric/AAS).
    whatIfParameters: modelState.state.whatIfParameters || [],
    calculatedTables: modelState.state.calculatedTables || [],
    dateTables: modelState.state.dateTables || [],
    ...(mctx.notice || calc.notice ? { notice: [mctx.notice, calc.notice].filter(Boolean).join(' ') } : {}),
    ...backendAvailability(mctx.liveDataset, workspaceId),
  });
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  // WRITE surface → intentionally NO `allowReadRoles`: a read-only Viewer must
  // not be able to author relationships/hierarchies/measures just because the
  // GET above admits them (#2941).
  {
    const denied = await denyModel(session, id, workspaceId, 'write');
    if (denied) return denied;
  }
  const tenantId = session.claims.oid;
  const body = await req.json().catch(() => ({}));

  // audit-T13 — the Plan editor's "Push plan metrics" posts { planMetrics: {...} }.
  if ((body as any)?.planMetrics && typeof (body as any).planMetrics === 'object') {
    return handlePlanMetricsPost(id, tenantId, (body as PlanMetricsBody).planMetrics);
  }

  // Dispatch: the Advanced tab posts calc groups / field parameters; the canvas
  // posts a relationship or a hierarchy. Each is a distinct backend path.
  if (Array.isArray((body as any)?.calculationGroups) || Array.isArray((body as any)?.fieldParameters)) {
    return handleCalcPost(req, id, tenantId, body as ModelWriteRequest);
  }

  // The Aggregations tab posts {action:'aggregation', altMaps, ...} — a distinct
  // XMLA `alternateOf` write surface (PR #974).
  if ((body as any)?.action === 'aggregation' || Array.isArray((body as any)?.altMaps)) {
    return handleAggregationPost(req, id, workspaceId, body as AggregationRequest);
  }

  // Wave-3 modeling objects (Modeling tab). Each persists Azure-native onto
  // state.model (no Fabric/AAS workspace required) BEFORE the relationship /
  // hierarchy canvas paths below.
  if ((body as any)?.whatIfParameter && typeof (body as any).whatIfParameter === 'object') {
    return handleWhatIfPost(id, tenantId, (body as any).whatIfParameter);
  }
  if ((body as any)?.calculatedTable && typeof (body as any).calculatedTable === 'object') {
    return handleCalculatedTablePost(id, tenantId, (body as any).calculatedTable);
  }
  const dateMarkBody = (body as any)?.dateTableMark || (body as any)?.markAsDateTable;
  if (dateMarkBody && typeof dateMarkBody === 'object') {
    return handleDateTableMarkPost(id, tenantId, dateMarkBody);
  }

  // QuickMeasureDialog "Create measure" posts { measure } (also via ?kind=measure).
  // Must dispatch BEFORE the relationship/hierarchy canvas paths below — otherwise
  // the body falls through to the relationship-create path and
  // normalizeSmRelationship({}) throws 'fromTable, fromColumn, toTable and
  // toColumn are all required' → 400 (every measure save errored before this).
  if (((body as any)?.measure && typeof (body as any).measure === 'object')
    || req.nextUrl.searchParams.get('kind') === 'measure') {
    return handleMeasurePost(id, tenantId, (body as any)?.measure);
  }

  const mctx = await loadModelContext(id, workspaceId, tenantId);
  const colIndex = columnIndexOf(mctx.tables);
  let state = await readSmModelState(id, tenantId);

  // Hierarchy create.
  if (body?.hierarchy) {
    let hierarchy;
    try { hierarchy = normalizeSmHierarchy(body.hierarchy, undefined, colIndex); }
    catch (e: any) { return NextResponse.json({ ok: false, error: e?.message || 'invalid hierarchy' }, { status: 400 }); }
    state = upsertSmHierarchy(state, hierarchy);
    await writeSmModelState(id, tenantId, state);
    const merged = mergeRelationships(mctx.baseRels, state.relationships);
    const backend = await writeBackendHierarchy(mctx, workspaceId, id, { name: hierarchy.name, table: hierarchy.table, levels: hierarchy.levels }, merged, state);
    return NextResponse.json({ ok: true, hierarchy, hierarchies: state.hierarchies, tmslPreview: buildPreview(mctx, merged, state), ...(backend ? { backend } : {}), ...backendAvailability(mctx.liveDataset, workspaceId) });
  }

  // Relationship create.
  let rel;
  try { rel = normalizeSmRelationship(body?.relationship, undefined, colIndex); }
  catch (e: any) { return NextResponse.json({ ok: false, error: e?.message || 'invalid relationship' }, { status: 400 }); }
  state = upsertSmRelationship(state, rel);
  await writeSmModelState(id, tenantId, state);
  const merged = mergeRelationships(mctx.baseRels, state.relationships);
  const backend = await writeBackendRelationship(mctx, workspaceId, id, { kind: 'upsert', rel: storedToCanvas(rel) }, merged, state);
  return NextResponse.json({ ok: true, relationship: rel, relationships: merged, tmslPreview: buildPreview(mctx, merged, state), ...(backend ? { backend } : {}), ...backendAvailability(mctx.liveDataset, workspaceId) });
});

export const PUT = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  // WRITE surface → write-scoped (no `allowReadRoles`), unskippable (#2941).
  {
    const denied = await denyModel(session, id, workspaceId, 'write');
    if (denied) return denied;
  }
  const tenantId = session.claims.oid;
  const body = await req.json().catch(() => ({}));

  // PR #980 — Monaco DAX editor's "Save to model (XMLA)" dispatches PUT with a
  // {tableName, measureName, expression, formatString?, displayFolder?} body
  // (no relId). Persist the single measure via TMSL createOrReplace through
  // the AAS XMLA endpoint, then evaluate so the response confirms it computes.
  if (typeof body?.measureName === 'string' && !body?.relId) {
    return denyLiveModel(session) ?? handleMeasurePut(body);
  }

  const relId = String(body?.relId || '').trim();
  if (!relId) return NextResponse.json({ ok: false, error: 'relId is required' }, { status: 400 });

  let state = await readSmModelState(id, tenantId);
  const existing = state.relationships.find((r) => r.id === relId);
  if (!existing) return NextResponse.json({ ok: false, error: 'relationship not found (only authored relationships can be toggled)' }, { status: 404 });

  const updated = normalizeSmRelationship({ ...existing, active: body?.active === undefined ? !existing.active : !!body.active }, existing);
  state = upsertSmRelationship(state, updated);
  await writeSmModelState(id, tenantId, state);

  const mctx = await loadModelContext(id, workspaceId, tenantId);
  const merged = mergeRelationships(mctx.baseRels, state.relationships);
  const backend = await writeBackendRelationship(mctx, workspaceId, id, { kind: 'upsert', rel: storedToCanvas(updated) }, merged, state);
  return NextResponse.json({ ok: true, relationship: updated, relationships: merged, tmslPreview: buildPreview(mctx, merged, state), ...(backend ? { backend } : {}), ...backendAvailability(mctx.liveDataset, workspaceId) });
});

export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  // WRITE surface → write-scoped (no `allowReadRoles`), unskippable (#2941).
  {
    const denied = await denyModel(session, id, workspaceId, 'write');
    if (denied) return denied;
  }
  const tenantId = session.claims.oid;
  const relId = req.nextUrl.searchParams.get('relId');
  const hierarchyId = req.nextUrl.searchParams.get('hierarchyId');
  if (!relId && !hierarchyId) return NextResponse.json({ ok: false, error: 'relId or hierarchyId is required' }, { status: 400 });

  let state = await readSmModelState(id, tenantId);
  const mctx = await loadModelContext(id, workspaceId, tenantId);

  if (hierarchyId) {
    state = removeSmHierarchy(state, hierarchyId);
    await writeSmModelState(id, tenantId, state);
    const merged = mergeRelationships(mctx.baseRels, state.relationships);
    return NextResponse.json({ ok: true, hierarchies: state.hierarchies, tmslPreview: buildPreview(mctx, merged, state), ...backendAvailability(mctx.liveDataset, workspaceId) });
  }

  const removed = state.relationships.find((r) => r.id === relId);
  state = removeSmRelationship(state, relId!);
  await writeSmModelState(id, tenantId, state);
  const merged = mergeRelationships(mctx.baseRels, state.relationships);
  const backend = removed ? await writeBackendRelationship(mctx, workspaceId, id, { kind: 'delete', name: removed.name }, merged, state) : null;
  return NextResponse.json({ ok: true, relationships: merged, tmslPreview: buildPreview(mctx, merged, state), ...(backend ? { backend } : {}), ...backendAvailability(mctx.liveDataset, workspaceId) });
});

export const PATCH = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  // C22 (#3122) — this handler ran NO authorization at all. GET/POST/PUT/DELETE
  // above each run `authorizeItemWorkspace`; PATCH did not, and the route-guard
  // checker could not see it because the signal test was applied to the FILE, so
  // its four guarded siblings covered it. `handleColumnPatch` executes XMLA TMSL
  // writes (`alter-column`, `add-calculated-column`, `add-calculated-table`)
  // against the deployment's shared AAS database, which meant a read-only Viewer
  // could author exactly the model changes POST/PUT/DELETE deliberately refuse
  // them. WRITE surface → no `allowReadRoles`, matching PUT.
  {
    const denied = await denyModel(session, id, workspaceId, 'write');
    if (denied) return denied;
  }
  return denyLiveModel(session) ?? handleColumnPatch(req);
});
