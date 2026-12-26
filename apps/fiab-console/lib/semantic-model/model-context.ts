/**
 * lib/semantic-model/model-context.ts
 *
 * The Loom semantic model's SOURCE-OF-TRUTH model context (tables + base
 * relationships) and the canvas ⇄ TMSL mapping, extracted verbatim from
 * app/api/items/semantic-model/[id]/model/route.ts (rel-T64) — behaviour-
 * preserving. Consumed by the model route's GET/POST/PUT/DELETE handlers for the
 * relationship-diagram + drill-hierarchy canvas (concern A). The DEFAULT backend
 * is the Loom-native tabular layer (Cosmos), rendering the full surface with NO
 * Fabric/Power BI workspace bound (no-fabric-dependency.md); opt-in XMLA/Fabric
 * writes are honestly gated.
 */

import {
  listDatasetTables, listDatasetRelationships, getDataset, PowerBiError,
  type PbiTable, type PbiRelationship,
} from '@/lib/azure/powerbi-client';
import {
  isLoomContentId, cosmosIdFromLoomId, readContentBackedItem, semanticModelDetailFromContent,
} from '@/app/api/items/_lib/pbi-content-fallback';
import {
  type SmModelState, type SmStoredRelationship,
} from '@/app/api/items/_lib/semantic-model-store';
import {
  buildModelBimTmsl, buildCreateOrReplaceRelationshipTmsl, buildDeleteRelationshipTmsl,
  buildAlterTableHierarchyTmsl, executeAasXmla, updateFabricSemanticModelTmsl,
  aasConfig, fabricWriteEnabled,
  type TmslRelationship, type TmslTable, type TmslCardinality,
} from '@/lib/azure/aas-client';

// ── Canvas-facing shapes (kept in sync with model-view-canvas.tsx) ──────────

export type Cardinality = 'one-to-many' | 'many-to-one' | 'one-to-one' | 'many-to-many';
export type CrossFilter = 'single' | 'both';

export interface ModelColumn { name: string; type?: string; isPk?: boolean }
export interface ModelTable { id: string; schema: string; name: string; columns: ModelColumn[] }
export interface ModelRelationship {
  id: string; name: string;
  fromTable: string; fromColumn: string; toTable: string; toColumn: string;
  cardinality: Cardinality; crossFilter: CrossFilter; active: boolean;
  source: 'cosmos';
  /** false for source-derived (read-only) base relationships. */
  editable: boolean;
  /** Wave-3 RI switch — assume referential integrity (TMSL relyOnReferentialIntegrity). */
  assumeReferentialIntegrity?: boolean;
}

// ── Mapping helpers (canvas ⇄ TMSL) ─────────────────────────────────────────

function cardinalityToTmsl(c: Cardinality): { from: TmslCardinality; to: TmslCardinality } {
  switch (c) {
    case 'one-to-many': return { from: 'one', to: 'many' };
    case 'many-to-one': return { from: 'many', to: 'one' };
    case 'one-to-one': return { from: 'one', to: 'one' };
    case 'many-to-many': return { from: 'many', to: 'many' };
  }
}

export function relToTmsl(r: ModelRelationship | SmStoredRelationship): TmslRelationship {
  const ends = cardinalityToTmsl(r.cardinality);
  return {
    name: r.name,
    fromTable: r.fromTable, fromColumn: r.fromColumn,
    toTable: r.toTable, toColumn: r.toColumn,
    fromCardinality: ends.from, toCardinality: ends.to,
    crossFilteringBehavior: r.crossFilter === 'both' ? 'bothDirections' : 'oneDirection',
    isActive: r.active,
    // Wave-3 RI — emitted as `relyOnReferentialIntegrity` only when truthy (the
    // builder drops it otherwise, keeping pre-Wave-3 output byte-identical).
    relyOnReferentialIntegrity:
      (r as { assumeReferentialIntegrity?: boolean }).assumeReferentialIntegrity || undefined,
  };
}

/** Map a stored Cosmos relationship to the canvas shape. */
export function storedToCanvas(r: SmStoredRelationship): ModelRelationship {
  return {
    id: r.id, name: r.name,
    fromTable: r.fromTable, fromColumn: r.fromColumn, toTable: r.toTable, toColumn: r.toColumn,
    cardinality: r.cardinality, crossFilter: r.crossFilter, active: r.active,
    source: 'cosmos', editable: true,
    // Wave-3 RI flag round-trips from the store (normalizeSmRelationship preserves it).
    assumeReferentialIntegrity: (r as { assumeReferentialIntegrity?: boolean }).assumeReferentialIntegrity,
  };
}

/** Best-effort TMSL dataType from a loose source type string. */
function toTmslDataType(raw: unknown): string {
  const s = String(raw ?? 'string').trim().toLowerCase();
  if (/(int|bigint|smallint|tinyint|long|whole)/.test(s)) return 'int64';
  if (/(double|float|real)/.test(s)) return 'double';
  if (/(decimal|numeric|money|currency)/.test(s)) return 'decimal';
  if (/(bool|bit)/.test(s)) return 'boolean';
  if (/(date|time)/.test(s)) return 'dateTime';
  return 'string';
}

// ── Source-of-truth model context (tables + base relationships) ─────────────

export interface ModelContext {
  modelName: string;
  tables: ModelTable[];
  baseRels: ModelRelationship[];
  /** true when a live Power BI dataset id (not a Loom content id). */
  liveDataset: boolean;
  /** read error surfaced as a notice (compute/permission), never fatal. */
  notice?: string;
  /** Loom-native measures (Cosmos content), flattened with their home table.
   *  Populated on the Loom-content default path so the Model-view surface can
   *  render measures with NO Power BI dataset selected; empty on the live-PBI
   *  path (there measures are read per-table via the dataset detail route). */
  measures?: Array<{ name: string; expression?: string; table: string }>;
}

function pbiTablesToModel(tables: PbiTable[]): ModelTable[] {
  return (tables || []).map((t) => ({
    id: t.name, schema: '', name: t.name,
    columns: (t.columns || []).map((c) => ({ name: c.name, type: c.dataType })),
  }));
}

function pbiRelToCanvas(rels: PbiRelationship[]): ModelRelationship[] {
  return (rels || [])
    .filter((r) => r.fromTable && r.fromColumn && r.toTable && r.toColumn)
    .map((r, i) => ({
      id: `base:${r.name || i}`,
      name: (r.name || `rel${i}`).replace(/[^A-Za-z0-9_]/g, '_'),
      fromTable: r.fromTable!, fromColumn: r.fromColumn!, toTable: r.toTable!, toColumn: r.toColumn!,
      // PBI REST does not return per-end cardinality; default M:1 (the common case).
      cardinality: 'many-to-one' as Cardinality,
      crossFilter: /both/i.test(r.crossFilteringBehavior || '') ? 'both' as CrossFilter : 'single' as CrossFilter,
      active: true, source: 'cosmos' as const, editable: false,
    }));
}

/**
 * Build the model context from a Cosmos-backed item's `state.content`.
 *
 * Three outcomes, deliberately not two:
 *   • a context      — the item resolved and carries a semantic model;
 *   • `null`         — no such owned item, or it has no model content. The
 *                      caller may legitimately try Power BI next;
 *   • `{ readFailed }` — the Cosmos read THREW. The caller must NOT treat that
 *                      as "no Loom item here" (#3549/#3551): doing so sends a
 *                      Loom-native model to the live Power BI branch, which with
 *                      no workspace bound renders "Select a Power BI workspace"
 *                      over an item that has nothing to do with Power BI — a
 *                      Fabric-flavoured gate on the Azure-native default path
 *                      (no-fabric-dependency.md), produced by reporting an
 *                      UNKNOWN as a NEGATIVE.
 */
async function contextFromContentItem(
  cosmosItemId: string,
  tenantId: string,
): Promise<ModelContext | { readFailed: string } | { parentUnresolved: string } | null> {
  const res = await readContentBackedItem(cosmosItemId, 'semantic-model', tenantId);
  if (res.outcome === 'read-failed') return { readFailed: res.error };
  // #3801 — the item EXISTS; its parent workspace does not resolve for this
  // caller. That is not "no Loom item here", and it must not fall through to
  // the Power BI branch: this model needs no Power BI workspace at all.
  if (res.outcome === 'parent-unresolved') return { parentUnresolved: res.workspaceId };
  if (res.outcome === 'not-found') return null;
  const item = res.item;
  const built = semanticModelDetailFromContent(item);
  if (!built) return null;
  const tables: ModelTable[] = (built.tables || []).map((t: any) => ({
    id: t.name, schema: '', name: t.name,
    columns: (t.columns || []).map((c: any) => ({ name: c.name, type: c.dataType })),
  }));
  const baseRels: ModelRelationship[] = (built.relationships || [])
    .filter((r: any) => r.fromTable && r.fromColumn && r.toTable && r.toColumn)
    .map((r: any, i: number) => ({
      id: `base:${r.name || i}`,
      name: String(r.name || `rel${i}`).replace(/[^A-Za-z0-9_]/g, '_'),
      fromTable: r.fromTable, fromColumn: r.fromColumn, toTable: r.toTable, toColumn: r.toColumn,
      cardinality: 'many-to-one' as Cardinality,
      crossFilter: /both/i.test(r.crossFilteringBehavior || '') ? 'both' as CrossFilter : 'single' as CrossFilter,
      active: true, source: 'cosmos' as const, editable: false,
    }));
  const measures = (built.tables || []).flatMap((t: any) =>
    (t.measures || [])
      .filter((m: any) => m && m.name)
      .map((m: any) => ({ name: String(m.name), expression: m.expression, table: t.name })));
  return { modelName: item.displayName || 'Semantic model', tables, baseRels, liveDataset: false, measures };
}

export async function loadModelContext(id: string, workspaceId: string | null, tenantId: string): Promise<ModelContext> {
  // Loom content-backed model (default, no Fabric/Power BI required).
  //
  // #3549/#3551 — WHY THIS IS NOT GATED ON `isLoomContentId(id)`.
  // `loom:<cosmosItemId>` is a LIST-ROUTE vocabulary: a list route mints it so
  // the editor can auto-pick a bundle item that has no live Power BI object yet
  // (see _lib/loom-content-id.ts). But the semantic-model editor is normally
  // opened from the workspace item list, which threads the item's BARE Cosmos
  // id — and `LoomNativeModelView` then calls
  // `/api/items/semantic-model/<bare id>/model` with no `?workspaceId=` at all.
  //
  // Gating the content read on the prefix therefore sent every bundle-installed
  // model down the live-Power-BI branch below, which has no dataset for that id
  // and returns ZERO tables. Live on 2026-08-18: "Real-Time Analytics Semantic
  // Model" showed the install banner "2 tables · 4 measures" over a body reading
  // "This Loom-native tabular model has no tables yet", with every storage
  // action disabled. The content was never missing — the install stamps it onto
  // `state.content` (app/api/apps/[id]/install/route.ts) and the provisioner
  // counts it to report `created`. It was never READ.
  //
  // Resolving by the bare id is safe and cannot capture a Power BI dataset:
  // `readContentBackedItem` matches on `c.itemType = 'semantic-model'` AND
  // verifies parent-workspace ownership, and a PBI dataset GUID is not a Loom
  // item id. When nothing resolves we fall through to the live path unchanged.
  const contentCtx = await contextFromContentItem(cosmosIdFromLoomId(id), tenantId);
  if (contentCtx && 'readFailed' in contentCtx) {
    // R7 — say what we could not establish, and do NOT fall through to Power BI
    // and blame a missing workspace for a Cosmos failure.
    return {
      modelName: 'Semantic model',
      tables: [], baseRels: [], measures: [],
      liveDataset: false,
      notice:
        'Could not read this model\'s definition from Loom storage, so its tables and measures are not shown. '
        + `This is a storage read failure, not an empty model: ${contentCtx.readFailed}. Retry in a moment; if it `
        + 'persists, check the Console managed identity\'s Cosmos data-plane role. (No Power BI / Fabric workspace '
        + 'is required for this model.)',
    };
  }
  if (contentCtx && 'parentUnresolved' in contentCtx) {
    // #3801 — R7: say exactly what could not be resolved and what it is NOT.
    // The old behaviour collapsed this onto "no Loom item", fell through to the
    // Power BI branch and told the operator to select a Power BI workspace for
    // a model whose definition lives in Loom storage and needs no Power BI.
    // 24 of 32 content-bearing semantic models on the live Commercial estate
    // were in this state, all of them created by a purged automation principal.
    return {
      modelName: 'Semantic model',
      tables: [], baseRels: [], measures: [],
      liveDataset: false,
      notice:
        'This model\'s definition is in Loom storage, but its parent workspace '
        + `(${contentCtx.parentUnresolved}) could not be resolved for your account — it is owned by another `
        + 'principal or has been deleted. Its tables and measures are not shown for that reason. '
        + 'No Power BI workspace is required for this model; move it to a workspace you can read, or ask a '
        + 'tenant admin to reassign the parent workspace.',
    };
  }
  if (contentCtx) return contentCtx;
  if (isLoomContentId(id)) {
    // A `loom:` id that resolved no content is still Loom-native by construction
    // — never fall through to Power BI for it (no-fabric-dependency.md).
    return { modelName: 'Semantic model', tables: [], baseRels: [], liveDataset: false, measures: [] };
  }

  // Live Power BI / Fabric dataset (opt-in). Read tables + relationships; any
  // failure (permission / not configured) degrades to an honest notice — the
  // canvas still renders from the persisted Cosmos overrides.
  if (!workspaceId) {
    return { modelName: 'Semantic model', tables: [], baseRels: [], liveDataset: true,
      notice: 'Select a Power BI workspace to load live tables, or use a Loom-native semantic model (no Power BI required).' };
  }
  try {
    const problems = new Set<string>();
    const orElse = <T,>(empty: T) => (e: any): T => { problems.add(e?.message || String(e)); return empty; };
    const [dataset, tables, rels] = await Promise.all([
      getDataset(workspaceId, id).catch(orElse(null)),
      listDatasetTables(workspaceId, id).catch(orElse([] as PbiTable[])),
      listDatasetRelationships(workspaceId, id).catch(orElse([] as PbiRelationship[])),
    ]);
    return {
      modelName: dataset?.name || id,
      tables: pbiTablesToModel(tables),
      baseRels: pbiRelToCanvas(rels),
      liveDataset: true,
      ...(problems.size ? { notice: `Loom could not read all of this model from Power BI: ${[...problems].join(' ')}` } : {}),
    };
  } catch (e: any) {
    const msg = e instanceof PowerBiError ? `Power BI ${e.status}: ${e.message}` : (e?.message || String(e));
    return { modelName: id, tables: [], baseRels: [], liveDataset: true, notice: msg };
  }
}

export function columnIndexOf(tables: ModelTable[]): Set<string> {
  const idx = new Set<string>();
  for (const t of tables) for (const c of t.columns) idx.add(`${t.name} ${c.name}`);
  return idx;
}

/** Merge base (source-derived) + persisted relationships, persisted wins on key. */
export function mergeRelationships(base: ModelRelationship[], persisted: SmStoredRelationship[]): ModelRelationship[] {
  const key = (r: { fromTable: string; fromColumn: string; toTable: string; toColumn: string }) =>
    `${r.fromTable}|${r.fromColumn}|${r.toTable}|${r.toColumn}`;
  const persistedKeys = new Set(persisted.map(key));
  const out: ModelRelationship[] = base.filter((b) => !persistedKeys.has(key(b)));
  for (const p of persisted) out.push(storedToCanvas(p));
  return out;
}

/** Build the TMSL tables (with hierarchies attached) for the model.bim preview. */
function tmslTables(tables: ModelTable[]): TmslTable[] {
  return tables.map((t) => ({
    name: t.name,
    columns: t.columns.map((c) => ({ name: c.name, dataType: toTmslDataType(c.type) })),
  }));
}

export function buildPreview(
  ctx: ModelContext, merged: ModelRelationship[], state: SmModelState,
  dateTables: Array<{ table: string; dateColumn: string }> = [],
): string {
  return buildModelBimTmsl(
    ctx.modelName,
    tmslTables(ctx.tables),
    merged.map(relToTmsl),
    state.hierarchies.map((h) => ({ name: h.name, table: h.table, levels: h.levels })),
    dateTables,
  );
}

/**
 * Run the opt-in backend write for a relationship change (createOrReplace /
 * delete / full-model overwrite). Never throws; returns the backend outcome.
 */
export async function writeBackendRelationship(
  ctx: ModelContext, workspaceId: string | null, datasetId: string,
  op: { kind: 'upsert'; rel: ModelRelationship } | { kind: 'delete'; name: string },
  merged: ModelRelationship[], state: SmModelState,
): Promise<{ target: string; ok: boolean; error?: string } | null> {
  if (aasConfig().available) {
    const tmsl = op.kind === 'upsert'
      ? buildCreateOrReplaceRelationshipTmsl(ctx.modelName, relToTmsl(op.rel))
      : buildDeleteRelationshipTmsl(ctx.modelName, op.name);
    const r = await executeAasXmla(tmsl, ctx.modelName);
    return { target: 'aas-xmla', ...r };
  }
  if (fabricWriteEnabled() && workspaceId && ctx.liveDataset) {
    const r = await updateFabricSemanticModelTmsl(workspaceId, datasetId, buildPreview(ctx, merged, state));
    return { target: 'fabric', ...r };
  }
  return null;
}

export async function writeBackendHierarchy(
  ctx: ModelContext, workspaceId: string | null, datasetId: string,
  hierarchy: { name: string; table: string; levels: { ordinal: number; name: string; column: string }[] } | null,
  merged: ModelRelationship[], state: SmModelState,
): Promise<{ target: string; ok: boolean; error?: string } | null> {
  if (aasConfig().available && hierarchy) {
    const r = await executeAasXmla(
      buildAlterTableHierarchyTmsl(ctx.modelName, hierarchy.table, { name: hierarchy.name, levels: hierarchy.levels }),
      ctx.modelName,
    );
    return { target: 'aas-xmla', ...r };
  }
  if (fabricWriteEnabled() && workspaceId && ctx.liveDataset) {
    const r = await updateFabricSemanticModelTmsl(workspaceId, datasetId, buildPreview(ctx, merged, state));
    return { target: 'fabric', ...r };
  }
  return null;
}

export function backendAvailability(liveDataset: boolean, workspaceId: string | null) {
  return {
    xmlaAvailable: aasConfig().available,
    fabricAvailable: fabricWriteEnabled() && !!workspaceId && liveDataset,
  };
}
