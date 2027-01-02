/**
 * M1 — migration assessment engine + the SHARED READINESS-REPORT SHAPE.
 *
 * This is the inbound-migration on-ramp's core: given an ENUMERATED INVENTORY
 * of a source estate (Snowflake / Databricks Unity Catalog / Microsoft Fabric /
 * Power BI — enumerated by the `apps/loom-migrate` ACA reader), it produces a
 * MIGRATION-READINESS REPORT — a per-object mapping to a Loom item type with a
 * `1:1` / `needs-review` effort flag and a human reason.
 *
 * The exported {@link ReadinessReport} / {@link AssessedObject} / {@link
 * EnumeratedInventory} shapes are the SHARED SUBSTRATE the sibling migration
 * items consume: M2 (copy-in / object migration) reads the same per-object
 * mapping to know what to create, and M3 (code translation) reads it to know
 * which objects carry translatable source (views, procedures, notebooks). Keep
 * this module PURE (zero server-only / React imports) and its exports stable.
 *
 * NO-VAPORWARE: this file NEVER invents inventory. It maps only what the reader
 * actually enumerated; an object kind with no confident Loom target resolves to
 * `needs-review` with a reason — never a fabricated 1:1.
 *
 * VERDICTS: beside `effort`, every object gets a three-way
 * {@link MigrationVerdict} read from its DEFINITION (`meta.ddl`, optional text
 * the reader may attach). No definition means "definition not read" and
 * `needs-review`, never `auto-convertible`. Only Snowflake definitions are read,
 * and only SQL inside the subset in `snowflake-subset.ts` converts.
 *
 * The Loom item-type slugs the mapping targets are drawn from the catalog
 * item-type vocabulary (`lib/catalog/item-types/*` — e.g. `lakehouse`,
 * `warehouse`, `semantic-model`, `report`, `notebook`, `data-pipeline`,
 * `kql-database`, `eventhouse`, `eventstream`, `mirrored-database`, `dataflow`,
 * `paginated-report`, `dashboard`, `ml-model`). Kept as string literals here so
 * the engine stays free of the (React/icon-bearing) catalog import graph.
 */

import { CONDITION_MESSAGES } from './snowflake-subset';
import {
  transpileSql,
  type CannotMatchRef, type MigrationVerdict, type SqlCondition, type SqlConstructFlag,
} from './sql-transpile';

export type { CannotMatchRef, MigrationVerdict, SqlCondition, SqlConditionCode } from './sql-transpile';

/** The `SourceObject.meta` key holding the object's definition text. */
export const DEFINITION_META_KEY = 'ddl';
/** The `meta` key holding why the reader has no definition text. */
export const DEFINITION_MISSING_META_KEY = 'ddlMissing';

/** The four inbound-migration source estates M1 assesses. A Fabric / Power BI
 * estate is ONLY ever a migration SOURCE here — Loom itself has no Fabric
 * dependency (.claude/rules/no-fabric-dependency.md). */
export type MigrationSourceType = 'snowflake' | 'databricks-uc' | 'fabric' | 'powerbi';

/** Canonical, connector-normalized source-object kind. Each connector in the
 * reader maps its own raw kind onto exactly one of these before assessment, so
 * the mapping table below is source-agnostic. `unknown` is the honest catch-all
 * for a kind the reader surfaced but the engine has no confident target for. */
export type SourceObjectKind =
  | 'lakehouse'
  | 'warehouse'
  | 'relational-table'
  | 'sql-view'
  | 'semantic-model'
  | 'report'
  | 'paginated-report'
  | 'dashboard'
  | 'notebook'
  | 'data-pipeline'
  | 'dataflow'
  | 'kql-database'
  | 'eventhouse'
  | 'eventstream'
  | 'mirrored-database'
  | 'ml-model'
  | 'stored-routine'
  | 'streaming-object'
  | 'unknown';

/** One object the reader enumerated from the source estate. */
export interface SourceObject {
  /** Canonical kind (the connector already normalized its raw type to this). */
  kind: SourceObjectKind;
  /** Object name (table / report / notebook / …). */
  name: string;
  /** Containing schema, when the source has one (Snowflake / UC). */
  schema?: string;
  /** Containing database / catalog / workspace, when the source has one. */
  database?: string;
  /** The connector's OWN raw type label, preserved verbatim for the review. */
  rawType?: string;
  /** Opaque per-object metadata the connector chose to pass through. */
  meta?: Record<string, unknown>;
}

/** The reader's enumeration output — the assessment engine's sole input. */
export interface EnumeratedInventory {
  sourceType: MigrationSourceType;
  /** Human label of the enumerated estate (workspace / account / catalog). */
  sourceLabel?: string;
  objects: SourceObject[];
  /** What the reader did not read, in its words. */
  notes?: string[];
}

/** Migration effort flag for one object. `1:1` = a direct Loom item exists and
 * the move is mechanical; `needs-review` = a human must review (data copy, SQL
 * dialect rewrite, or no direct target). */
export type MigrationEffort = '1:1' | 'needs-review';

/** One assessed object — the per-object row of the readiness report. */
export interface AssessedObject {
  sourceType: MigrationSourceType;
  sourceKind: SourceObjectKind;
  name: string;
  schema?: string;
  database?: string;
  rawType?: string;
  /** The Loom item-type slug this maps to, or the literal `needs-review` when
   * there is no confident 1:1 target. */
  loomItemType: string | 'needs-review';
  effort: MigrationEffort;
  reason: string;
  verdict: MigrationVerdict;
  /** Why the verdict; starts with "definition not read" when it was not. */
  verdictReasons: string[];
  /** Constructs found in the definition (empty when it was not read). */
  constructs: SqlConstructFlag[];
  /** The section 6 rows behind a `cannot-match` verdict. */
  cannotMatch: CannotMatchRef[];
  definitionRead: boolean;
  /** What may differ on Synapse for THIS object, one entry per code. Set only on an
   * `auto-convertible` object; never an empty list, because a view always carries
   * `attached-policies`. Show each `message` beside the verdict. */
  conditions?: SqlCondition[];
}

/** The migration-readiness report — the SHARED SUBSTRATE (M2/M3 consume this). */
export interface ReadinessReport {
  sourceType: MigrationSourceType;
  sourceLabel?: string;
  /** ISO-8601 time the report was produced. */
  generatedAt: string;
  totals: { objects: number; oneToOne: number; needsReview: number };
  /** Objects per verdict. Separate from `totals`, which counts by `effort`. */
  verdictTotals: Record<MigrationVerdict, number>;
  /** Count of assessed objects grouped by resolved Loom item type (the
   * `needs-review` bucket is keyed by the literal `needs-review`). */
  byLoomItemType: Record<string, number>;
  objects: AssessedObject[];
  /** What the reader did not read. Set only when there is something to say. */
  notes?: string[];
}

interface MappingRule {
  loomItemType: string | 'needs-review';
  effort: MigrationEffort;
  reason: string;
}

/**
 * Source-agnostic mapping from a canonical source kind to its Loom target +
 * effort. This table is the heart of the on-ramp: it encodes the Azure-native
 * landing target for each source object class per no-fabric-dependency (a
 * Fabric Lakehouse lands on ADLS+Delta, a Power BI dataset lands on the
 * Loom-native semantic layer, an Eventhouse lands on ADX, etc.).
 */
const MAPPING: Record<SourceObjectKind, MappingRule> = {
  lakehouse: {
    loomItemType: 'lakehouse', effort: '1:1',
    reason: 'Lake table store → Loom lakehouse (ADLS Gen2 + Delta). Same open format; a metadata + data copy lands it 1:1.',
  },
  warehouse: {
    loomItemType: 'warehouse', effort: 'needs-review',
    reason: 'Relational warehouse → Loom warehouse (Synapse dedicated SQL). SQL dialect differences and a bulk data copy need review.',
  },
  'relational-table': {
    loomItemType: 'lakehouse', effort: 'needs-review',
    reason: 'Source table → Loom lakehouse Delta table. A data copy / CDC pass is required; column-type mapping needs review.',
  },
  'sql-view': {
    loomItemType: 'warehouse', effort: 'needs-review',
    reason: 'Source view → Loom warehouse view. The view SQL must be re-expressed in the target dialect (M3 code-translation input).',
  },
  'semantic-model': {
    loomItemType: 'semantic-model', effort: '1:1',
    reason: 'Tabular / semantic model → Loom-native semantic model (tabular layer over the warehouse/lakehouse). No Power BI workspace required.',
  },
  report: {
    loomItemType: 'report', effort: '1:1',
    reason: 'Report → Loom report (native renderer over the semantic layer). No Power BI workspace required.',
  },
  'paginated-report': {
    loomItemType: 'paginated-report', effort: '1:1',
    reason: 'Paginated (RDL) report → Loom paginated-report.',
  },
  dashboard: {
    loomItemType: 'dashboard', effort: 'needs-review',
    reason: 'Dashboard → Loom dashboard. Pinned-tile layout is rebuilt from the underlying reports; not a byte-for-byte copy.',
  },
  notebook: {
    loomItemType: 'notebook', effort: '1:1',
    reason: 'Notebook → Loom notebook (Synapse/Databricks Spark). Cell source is carried over (M3 may adjust engine-specific calls).',
  },
  'data-pipeline': {
    loomItemType: 'data-pipeline', effort: '1:1',
    reason: 'Pipeline → Loom data-pipeline (Synapse pipeline / ADF). Activity graph maps across.',
  },
  dataflow: {
    loomItemType: 'dataflow', effort: '1:1',
    reason: 'Dataflow → Loom dataflow (mapping data flow over Synapse/Spark).',
  },
  'kql-database': {
    loomItemType: 'kql-database', effort: '1:1',
    reason: 'KQL database → Loom kql-database (Azure Data Explorer). KQL and schema carry over directly.',
  },
  eventhouse: {
    loomItemType: 'eventhouse', effort: '1:1',
    reason: 'Eventhouse → Loom eventhouse (ADX cluster).',
  },
  eventstream: {
    loomItemType: 'eventstream', effort: '1:1',
    reason: 'Eventstream → Loom eventstream (Azure Event Hubs + Stream Analytics).',
  },
  'mirrored-database': {
    loomItemType: 'mirrored-database', effort: '1:1',
    reason: 'Mirrored database → Loom mirrored-database (ADF CDC / Synapse Link copy → Bronze Delta).',
  },
  'ml-model': {
    loomItemType: 'ml-model', effort: 'needs-review',
    reason: 'Registered ML model → Loom ml-model. Model artifact + serving endpoint recreation need review.',
  },
  'stored-routine': {
    loomItemType: 'needs-review', effort: 'needs-review',
    reason: 'Stored procedure / UDF has no 1:1 Loom item — re-implement as a user-data-function or notebook (M3 code-translation input).',
  },
  'streaming-object': {
    loomItemType: 'needs-review', effort: 'needs-review',
    reason: 'Streaming object (task / stream) → a Loom eventstream or pipeline; requires manual redesign.',
  },
  unknown: {
    loomItemType: 'needs-review', effort: 'needs-review',
    reason: 'No direct Loom item-type mapping for this source object; manual review required.',
  },
};

type VerdictFields = Pick<AssessedObject, 'verdict' | 'verdictReasons' | 'constructs' | 'cannotMatch' | 'definitionRead' | 'conditions'>;

function unread(why: string): VerdictFields {
  return { verdict: 'needs-review', verdictReasons: [why], constructs: [], cannotMatch: [], definitionRead: false };
}

function judge(obj: SourceObject, sourceType: MigrationSourceType): VerdictFields {
  const ddl = obj.meta?.[DEFINITION_META_KEY];
  if (typeof ddl !== 'string' || !ddl.trim()) {
    const why = obj.meta?.[DEFINITION_MISSING_META_KEY];
    return unread(typeof why === 'string' && why ? `Loom could not read the definition. ${why}` : 'definition not read');
  }
  if (sourceType !== 'snowflake') return unread('definition not read: verdicts read Snowflake definitions only.');

  const r = transpileSql(ddl, 'snowflake');
  if (r.statements.length === 0) return unread('definition not read: it holds no statement.');

  const constructs = r.statements.flatMap((s) => s.flags);
  const cannotMatch = constructs.flatMap((f) => (f.cannotMatch ? [f.cannotMatch] : []));
  const reasons = [...new Set(constructs.filter((f) => !f.supported).map((f) => f.reason))];
  let verdict = r.verdict;
  // Only a view's text is the whole object. A table's rows or a routine's
  // behaviour do not move by converting SQL.
  if (verdict === 'auto-convertible' && obj.kind !== 'sql-view') {
    verdict = 'needs-review';
    reasons.push(`The definition parses, but a ${obj.kind} is more than its SQL text.`);
  }
  // Snowflake's VIEW_DEFINITION need not repeat SECURE or MATERIALIZED, so the
  // listing's own flags decide.
  const more = obj.meta?.secure === true
    ? 'This is a secure view. Who can read it and see its definition must be set up again by hand.'
    : /materialized/i.test(obj.rawType || '')
      ? 'This is a materialized view. Its stored results and refresh do not move by converting SQL.'
      : '';
  if (more) {
    if (verdict === 'auto-convertible') verdict = 'needs-review';
    reasons.push(more);
  }
  if (verdict === 'auto-convertible') reasons.push('The view definition converts to Loom SQL.');
  return {
    verdict, verdictReasons: reasons, constructs, cannotMatch, definitionRead: true,
    // A policy attached with ALTER is not in the text, so every view that
    // converts says so.
    ...(verdict === 'auto-convertible'
      ? {
          conditions: [
            ...(r.conditions ?? []),
            { code: 'attached-policies' as const, message: CONDITION_MESSAGES['attached-policies'] },
          ],
        }
      : {}),
  };
}

/**
 * Assess ONE enumerated object → its per-object readiness row. An unrecognized
 * kind falls through to the `unknown` rule (→ needs-review with a reason),
 * never a fabricated 1:1.
 */
export function assessObject(obj: SourceObject, sourceType: MigrationSourceType): AssessedObject {
  const rule = MAPPING[obj.kind] ?? MAPPING.unknown;
  return {
    sourceType,
    sourceKind: obj.kind,
    name: obj.name,
    schema: obj.schema,
    database: obj.database,
    rawType: obj.rawType,
    loomItemType: rule.loomItemType,
    effort: rule.effort,
    reason: rule.reason,
    ...judge(obj, sourceType),
  };
}

/**
 * Assess a full enumerated inventory → the migration-readiness report. Pure:
 * same inventory in → same report out (modulo `generatedAt`, which the caller
 * may override for a deterministic test).
 */
export function assessInventory(
  inventory: EnumeratedInventory,
  now: string = new Date().toISOString(),
): ReadinessReport {
  const objects = inventory.objects.map((o) => assessObject(o, inventory.sourceType));
  const byLoomItemType: Record<string, number> = {};
  let oneToOne = 0;
  let needsReview = 0;
  const verdictTotals: Record<MigrationVerdict, number> = { 'auto-convertible': 0, 'needs-review': 0, 'cannot-match': 0 };
  for (const a of objects) {
    verdictTotals[a.verdict] += 1;
    byLoomItemType[a.loomItemType] = (byLoomItemType[a.loomItemType] ?? 0) + 1;
    if (a.effort === '1:1') oneToOne += 1;
    else needsReview += 1;
  }
  return {
    sourceType: inventory.sourceType,
    sourceLabel: inventory.sourceLabel,
    generatedAt: now,
    totals: { objects: objects.length, oneToOne, needsReview },
    verdictTotals,
    byLoomItemType,
    objects,
    ...(inventory.notes?.length ? { notes: inventory.notes } : {}),
  };
}

/** Human labels for the source-type dropdown / report header (surface reuse). */
export const MIGRATION_SOURCE_LABELS: Record<MigrationSourceType, string> = {
  snowflake: 'Snowflake',
  'databricks-uc': 'Databricks Unity Catalog',
  fabric: 'Microsoft Fabric workspace',
  powerbi: 'Power BI workspace',
};

/** Fluent Badge intent for an effort flag (surface reuse — pure, no imports). */
export function effortBadgeColor(effort: MigrationEffort): 'success' | 'warning' {
  return effort === '1:1' ? 'success' : 'warning';
}
