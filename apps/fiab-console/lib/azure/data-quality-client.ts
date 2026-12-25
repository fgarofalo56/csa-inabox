/**
 * Loom-native data-quality + data-health client (F19 / F20).
 *
 * Azure-native, NO Microsoft Fabric dependency. The data-observability surface
 * is powered entirely by:
 *   - Azure Data Explorer (ADX / Kusto) — health charts + DQ score, via
 *     `kusto-client.executeQuery` (real `POST /v1/rest/query`).
 *   - The Loom-native data-quality rule store (Cosmos `tenantSettings`, doc
 *     `dq-rules:<tenantId>`) — the same rules authored under
 *     Governance → Data quality (`/api/admin/data-quality-rules`).
 *
 * DQ score formula (grounded in Microsoft Learn — Purview "Review data quality
 * scores"): per enabled rule we run a KQL aggregate that yields a 0–100 pass
 * percentage; a rule passes when its percentage meets the rule threshold; the
 * composite score is the mean of the per-rule percentages. No mock data — every
 * number comes from a live ADX query against the product's dataset tables.
 *
 * Honest gate: when `LOOM_KUSTO_CLUSTER_URI` is unset {@link adxConfigGate}
 * returns `{ missing }` so the BFF surfaces a Fluent MessageBar (no fake
 * charts) instead of querying a phantom cluster.
 */

import { kqlEscapeDouble, kqlVerbatimDouble } from '@/lib/azure/kql-escape';
import { mapWithConcurrency } from '@/lib/util/concurrency';
import { contextlessDatabaseRefusal } from '@/lib/azure/kql-workspace-db';

/** The chosen ADX scoring target is refused (workspace/platform database, or none chosen). */
export class DqTargetRefusedError extends Error {
  readonly status = 409;
  constructor(message: string) { super(message); this.name = 'DqTargetRefusedError'; }
}
import { executeQuery, kustoConfigGate, getTableCslSchema, qName, KustoError } from './kusto-client';
import { tenantSettingsContainer } from './cosmos-client';
import {
  executeStatement as dbxExecuteStatement,
  databricksConfigGate,
  type DbxQueryParam,
} from './databricks-client';
import { resolveWarehouseIdOrThrow } from './databricks-sql-warehouse';
import {
  executeQuery as synapseExecuteQuery,
  serverlessTarget,
  dedicatedTarget,
  type SynapseTarget,
} from './synapse-sql-client';
import type { QualityExpectation, QualitySeverity } from '@/lib/dataproducts/contract';

/** Re-export of the ADX (Kusto) config gate under the observability vocabulary. */
export { kustoConfigGate as adxConfigGate };

// ------------------------------------------------------------------
// DQ rule shape — mirrors app/api/admin/data-quality-rules/route.ts so the
// observability score uses the SAME rules the operator authors in
// Governance → Data quality. We read the doc directly (no HTTP hop) so the
// server-side score computation stays in one transaction.
// ------------------------------------------------------------------
export interface DqRule {
  id: string;
  name: string;
  /** "table:<name>" or "column:<table>.<column>". */
  scope: string;
  check: 'not-null' | 'unique' | 'range' | 'regex' | 'freshness';
  /** % for not-null/unique/range/regex; days for freshness. */
  threshold: number;
  pattern?: string;
  min?: number;
  max?: number;
  enabled: boolean;
}

interface DqRulesDoc {
  id: string;
  tenantId: string;
  kind: 'dq-rules';
  items: DqRule[];
  updatedAt: string;
}

export interface DqRuleResult {
  ruleId: string;
  name: string;
  check: DqRule['check'];
  scope: string;
  /** 0–100 pass percentage from the live KQL aggregate (null when the rule could not run). */
  percentage: number | null;
  passed: boolean;
  detail: string;
}

export interface DqScoreResult {
  /** Composite 0–100 score (mean of per-rule percentages); null when no rule could be scored. */
  score: number | null;
  ruleCount: number;
  passingRules: number;
  breakdown: DqRuleResult[];
  computedAt: string;
}

export interface HealthChart {
  title: string;
  /** The exact KQL that was executed (shown in the UI for transparency). */
  kql: string;
  columns: string[];
  rows: unknown[][];
  /** `render`-operator visualization hint, when present. */
  visualization?: string;
  /** Set when this specific chart failed (the others still render). */
  error?: string;
}

/** Reference a KQL column safely as a bracketed identifier (`["col"]`). */
function colRef(name: string): string {
  return qName(name);
}

/** Parse a DQ rule scope into its table (+ optional column). */
export function parseScope(scope: string): { table: string; column?: string } {
  if (scope.startsWith('column:')) {
    const rest = scope.slice('column:'.length);
    const dot = rest.indexOf('.');
    if (dot < 0) return { table: rest };
    return { table: rest.slice(0, dot), column: rest.slice(dot + 1) };
  }
  if (scope.startsWith('table:')) return { table: scope.slice('table:'.length) };
  // Bare "table.column" or "table".
  const dot = scope.indexOf('.');
  return dot < 0 ? { table: scope } : { table: scope.slice(0, dot), column: scope.slice(dot + 1) };
}

/** Pull the first numeric cell out of a single-row KQL result. */
function firstNumber(cols: string[], rows: unknown[][], colName: string): number | null {
  if (!rows.length) return null;
  const idx = cols.indexOf(colName);
  const v = rows[0][idx >= 0 ? idx : 0];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Load the tenant's DQ rules (the same store as Governance → Data quality). */
async function loadRules(tenantId: string): Promise<DqRule[]> {
  const c = await tenantSettingsContainer();
  const docId = `dq-rules:${tenantId}`;
  try {
    const { resource } = await c.item(docId, tenantId).read<DqRulesDoc>();
    return resource?.items || [];
  } catch (e: any) {
    if (e?.code === 404) return [];
    throw e;
  }
}

/**
 * Run a single DQ rule's KQL aggregate and return a 0–100 pass percentage.
 * Returns null when the rule is malformed for its check type (no column where
 * one is required). Throws KustoError on a real backend error so the caller can
 * record an honest per-rule detail.
 */
async function scoreRule(database: string, rule: DqRule): Promise<{ percentage: number | null; detail: string }> {
  const { table, column } = parseScope(rule.scope);
  const T = qName(table);

  // Column-bound checks require a column scope.
  const needsColumn = rule.check !== 'freshness';
  if (needsColumn && !column) {
    return { percentage: null, detail: `${rule.check} rule needs a column scope (column:<table>.<col>)` };
  }
  const C = column ? colRef(column) : '';

  switch (rule.check) {
    case 'not-null': {
      const kql = `${T} | summarize total=count(), bad=countif(isnull(${C})) | project pct=iff(total==0, 100.0, todouble(total-bad)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% non-null` };
    }
    case 'unique': {
      const kql = `${T} | summarize total=count(), distinctCount=dcount(${C}) | project pct=iff(total==0, 100.0, todouble(distinctCount)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% distinct` };
    }
    case 'range': {
      if (typeof rule.min !== 'number' || typeof rule.max !== 'number') {
        return { percentage: null, detail: 'range rule needs numeric min + max' };
      }
      const kql = `${T} | summarize total=count(), inRange=countif(${C} >= ${rule.min} and ${C} <= ${rule.max}) | project pct=iff(total==0, 100.0, todouble(inRange)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% within [${rule.min}, ${rule.max}]` };
    }
    case 'regex': {
      if (!rule.pattern) return { percentage: null, detail: 'regex rule needs a pattern' };
      // @"…" is a VERBATIM literal — backslash is a plain char there, so the
      // old \" escape left the quote LIVE and a quote in the pattern broke out
      // into raw KQL. The only verbatim escape is doubling the quote.
      const pat = kqlVerbatimDouble(rule.pattern);
      const kql = `${T} | summarize total=count(), matching=countif(tostring(${C}) matches regex @"${pat}") | project pct=iff(total==0, 100.0, todouble(matching)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% match /${rule.pattern}/` };
    }
    case 'freshness': {
      const days = rule.threshold > 0 ? rule.threshold : 1;
      const kql = `${T} | summarize latest=max(ingestion_time()) | extend fresh=(latest >= ago(${days}d)), ageHours=datetime_diff('hour', now(), latest) | project pct=iff(fresh, 100.0, 0.0), ageHours`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      const age = firstNumber(r.columns, r.rows, 'ageHours');
      return {
        percentage: pct,
        detail: pct == null ? 'no ingestion timestamp' : pct >= 100 ? `fresh (${age ?? '?'}h old)` : `stale (${age ?? '?'}h old, limit ${days}d)`,
      };
    }
    default:
      return { percentage: null, detail: 'unknown check' };
  }
}

export interface DqScoreOptions {
  /**
   * How many rules execute CONCURRENTLY. Default 1 = strictly sequential (the
   * historical behaviour every existing caller keeps). Rules are still ISSUED in
   * scope order and the breakdown is always index-ordered (the shared
   * `mapWithConcurrency` preserves input order), so a caller that raises this
   * gets the same result faster, never a different one.
   */
  concurrency?: number;
}

/**
 * Compute the composite DQ score for a data product. `tableNames` are the
 * product's dataset table names (ADX tables); only rules scoped to one of these
 * tables are evaluated. Returns score=null + ruleCount=0 when no matching,
 * enabled rule exists (the UI then shows an honest "no rules" note rather than a
 * fabricated number).
 *
 * Cost note: this is ONE live ADX round-trip per applicable rule, each on the
 * Kusto client's 30 s budget — and with no `tableNames` it scores every enabled
 * rule in the tenant. Callers on a request path must be owner-gated + bounded
 * (`concurrency`), never a read any authenticated user can amplify (#3493).
 */
export async function computeDqScore(
  tenantId: string,
  database: string,
  tableNames: string[],
  opts: DqScoreOptions = {},
): Promise<DqScoreResult> {
  const computedAt = new Date().toISOString();
  const rules = await loadRules(tenantId);
  const wanted = new Set(tableNames.map((t) => t.toLowerCase()).filter(Boolean));
  const applicable = rules.filter((r) => {
    if (!r.enabled) return false;
    const { table } = parseScope(r.scope);
    // With no datasets we still score every enabled rule (the product may be
    // table-less in Cosmos but its rules target real ADX tables).
    return wanted.size === 0 ? true : wanted.has(table.toLowerCase());
  });

  if (applicable.length === 0) {
    return { score: null, ruleCount: 0, passingRules: 0, breakdown: [], computedAt };
  }

  // The shared bounded-fan-out primitive (lib/util/concurrency): index-preserving,
  // unit-tested, and it floors a NaN/0 limit to 1 lane. A hand-rolled loop that
  // skipped that floor would leave `breakdown` fully sparse and report
  // "ruleCount: n, passingRules: 0, score: null" for a run that executed NOTHING
  // — asserting a measurement that never happened (deploy-integrity R7).
  const breakdown = await mapWithConcurrency(applicable, opts.concurrency ?? 1, async (rule) => {
    try {
      const { percentage, detail } = await scoreRule(database, rule);
      const passed = percentage != null && percentage >= rule.threshold;
      return { ruleId: rule.id, name: rule.name, check: rule.check, scope: rule.scope, percentage, passed, detail };
    } catch (e: any) {
      const msg = e instanceof KustoError ? e.message : (e?.message || String(e));
      return { ruleId: rule.id, name: rule.name, check: rule.check, scope: rule.scope, percentage: null, passed: false, detail: `error: ${msg}` };
    }
  });

  const scored = breakdown.map((b) => b.percentage).filter((p): p is number => p != null);
  const score = scored.length ? Math.round((scored.reduce((a, b) => a + b, 0) / scored.length) * 10) / 10 : null;
  const passingRules = breakdown.filter((b) => b.passed).length;
  return { score, ruleCount: breakdown.length, passingRules, breakdown, computedAt };
}

// ==================================================================
// Data-contract quality-expectation ENFORCEMENT (C8).
//
// A data product's `state.contract.quality[]` (authored in the Contract tab —
// lib/dataproducts/contract.ts `QualityExpectation`) is a set of commitments the
// product makes: not-null / unique / primary-key / accepted-values / min / max /
// range / regex / freshness / row-count, each bound to a column (or the whole
// table) with an error|warning severity. These are DECLARED + persisted today;
// the function below EXECUTES them against the product's live ADX table using the
// SAME `executeQuery` KQL path as computeDqScore — so a contract is enforced, not
// just written down. Azure-native, no Fabric/Power BI dependency.
//
// KQL is built safely: identifiers via `qName`/`colRef` (bracket-quoted), string
// literals via `kqlLiteral` (double-quote + backslash escaped), numbers coerced
// with `Number()` and range-checked. No caller string is concatenated raw.
// ==================================================================

/** An expectation is met only when EVERY row satisfies it (100%, float-safe). */
const CONTRACT_PASS_THRESHOLD = 100 - 1e-9;

/** Quote an arbitrary value as a KQL double-quoted string literal. */
function kqlLiteral(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Validate a KQL timespan literal (e.g. `24h`, `7d`, `30m`), else null. */
function contractTimespan(v: string): string | null {
  const t = (v || '').trim().toLowerCase();
  return /^\d+[smhd]$/.test(t) ? t : null;
}

export interface ContractExpectationResult {
  expectationId: string;
  /** '' = table-level expectation, else the bound column. */
  column: string;
  /** The contract rule value (not_null / unique / primary_key / …). */
  rule: string;
  severity: QualitySeverity;
  /** 0–100 measured pass percentage from the live KQL, or null when it couldn't run. */
  percentage: number | null;
  /** True when the expectation is fully met (percentage ≥ 100). */
  pass: boolean;
  detail: string;
  /** The KQL executed (surfaced in the UI for transparency), when one ran. */
  kql?: string;
}

export interface ContractQualityRunResult {
  results: ContractExpectationResult[];
  /** Expectations fully met. */
  passed: number;
  /** error-severity expectations that ran and were NOT met (hard failures). */
  failed: number;
  /** warning-severity expectations that ran and were NOT met (soft failures). */
  warnings: number;
  /** Expectations that could not run (malformed / no timestamp / backend error). */
  errored: number;
  /** Expectations that produced a measured percentage. */
  evaluated: number;
  /** Severity-weighted mean of measured percentages (errors ×1, warnings ×0.5); null when none ran. */
  score: number | null;
  computedAt: string;
}

/**
 * Compile ONE contract quality expectation into a KQL aggregate over `table`
 * and run it via {@link executeQuery}, returning a 0–100 pass percentage. Reuses
 * the not-null / unique / range / regex / freshness builders from
 * {@link scoreRule}; adds accepted-values, min, max, row-count; maps primary_key
 * → not-null AND unique (the weaker of the two drives the percentage). Returns
 * `percentage: null` + an honest detail when the expectation is malformed for
 * its rule (e.g. a column-scoped rule with no column). Throws KustoError on a
 * real backend error so the caller records a per-expectation detail.
 */
async function scoreContractExpectation(
  database: string,
  table: string,
  exp: QualityExpectation,
): Promise<{ percentage: number | null; detail: string; kql?: string }> {
  const T = qName(table);
  const column = (exp.column || '').trim();
  const C = column ? colRef(column) : '';
  const value = (exp.value || '').trim();

  // Rules that operate on a single column require a column scope.
  const columnRules = new Set(['not_null', 'unique', 'primary_key', 'accepted_values', 'min', 'max', 'range', 'regex']);
  if (columnRules.has(exp.rule) && !column) {
    return { percentage: null, detail: `${exp.rule} expectation needs a column (it is bound table-level)` };
  }

  switch (exp.rule) {
    case 'not_null': {
      const kql = `${T} | summarize total=count(), bad=countif(isnull(${C})) | project pct=iff(total==0, 100.0, todouble(total-bad)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% non-null`, kql };
    }
    case 'unique': {
      const kql = `${T} | summarize total=count(), distinctCount=dcount(${C}) | project pct=iff(total==0, 100.0, todouble(distinctCount)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% distinct`, kql };
    }
    case 'primary_key': {
      // Primary key = not-null AND unique — BOTH must hold; the weaker % drives pass.
      const kql = `${T} | summarize total=count(), nn=countif(isnotnull(${C})), distinctCount=dcount(${C}) | project nnPct=iff(total==0, 100.0, todouble(nn)/total*100), uqPct=iff(total==0, 100.0, todouble(distinctCount)/total*100)`;
      const r = await executeQuery(database, kql);
      const nnPct = firstNumber(r.columns, r.rows, 'nnPct');
      const uqPct = firstNumber(r.columns, r.rows, 'uqPct');
      if (nnPct == null || uqPct == null) return { percentage: null, detail: 'no rows', kql };
      return { percentage: Math.min(nnPct, uqPct), detail: `${nnPct.toFixed(1)}% non-null · ${uqPct.toFixed(1)}% distinct`, kql };
    }
    case 'accepted_values': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean);
      if (!values.length) return { percentage: null, detail: 'accepted-values expectation needs a comma-separated list' };
      const list = values.map(kqlLiteral).join(', ');
      const kql = `${T} | summarize total=count(), good=countif(tostring(${C}) in (${list})) | project pct=iff(total==0, 100.0, todouble(good)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% in {${values.join(', ')}}`, kql };
    }
    case 'min':
    case 'max': {
      const n = Number(value);
      if (!Number.isFinite(n)) return { percentage: null, detail: `${exp.rule} expectation needs a numeric value` };
      const cmp = exp.rule === 'min' ? `${C} >= ${n}` : `${C} <= ${n}`;
      const kql = `${T} | summarize total=count(), good=countif(${cmp}) | project pct=iff(total==0, 100.0, todouble(good)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% ${exp.rule === 'min' ? '≥' : '≤'} ${n}`, kql };
    }
    case 'range': {
      const parts = value.split('..').map((v) => v.trim());
      const lo = Number(parts[0]);
      const hi = Number(parts[1]);
      if (parts.length !== 2 || !Number.isFinite(lo) || !Number.isFinite(hi)) {
        return { percentage: null, detail: 'range expectation needs a "min..max" numeric value' };
      }
      const kql = `${T} | summarize total=count(), good=countif(${C} >= ${lo} and ${C} <= ${hi}) | project pct=iff(total==0, 100.0, todouble(good)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% within [${lo}, ${hi}]`, kql };
    }
    case 'regex': {
      if (!value) return { percentage: null, detail: 'regex expectation needs a pattern value' };
      const kql = `${T} | summarize total=count(), good=countif(tostring(${C}) matches regex ${kqlLiteral(value)}) | project pct=iff(total==0, 100.0, todouble(good)/total*100)`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% match /${value}/`, kql };
    }
    case 'freshness': {
      // A column-scoped freshness uses that timestamp column; table-level uses ingestion_time().
      const ts = contractTimespan(value) || (value ? null : '1d');
      if (!ts) return { percentage: null, detail: 'freshness expectation needs a max-age like 24h or 7d' };
      const latestExpr = column ? `max(${C})` : 'max(ingestion_time())';
      const kql = `${T} | summarize latest=${latestExpr} | extend fresh=(latest >= ago(${ts})), ageHours=datetime_diff('hour', now(), latest) | project pct=iff(fresh, 100.0, 0.0), ageHours`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      const age = firstNumber(r.columns, r.rows, 'ageHours');
      return {
        percentage: pct,
        detail: pct == null ? 'no timestamp' : pct >= CONTRACT_PASS_THRESHOLD ? `fresh (${age ?? '?'}h old, limit ${ts})` : `stale (${age ?? '?'}h old, limit ${ts})`,
        kql,
      };
    }
    case 'row_count': {
      const minRows = Number(value);
      if (!Number.isFinite(minRows)) return { percentage: null, detail: 'row-count expectation needs a numeric minimum' };
      const floor = Math.floor(minRows);
      const kql = `${T} | summarize total=count() | project pct=iff(total >= ${floor}, 100.0, 0.0), total`;
      const r = await executeQuery(database, kql);
      const pct = firstNumber(r.columns, r.rows, 'pct');
      const total = firstNumber(r.columns, r.rows, 'total');
      return {
        percentage: pct,
        detail: pct == null ? 'no rows' : pct >= CONTRACT_PASS_THRESHOLD ? `${total ?? '?'} rows (≥ ${floor})` : `${total ?? 0} rows (< ${floor})`,
        kql,
      };
    }
    default:
      return { percentage: null, detail: `unknown expectation rule "${exp.rule}"` };
  }
}

/**
 * Execute a data product's declared contract quality expectations against its
 * bound ADX table and return the per-expectation results + a composite score.
 * Each expectation is scored with {@link scoreContractExpectation}; an
 * expectation passes only when 100% of rows satisfy it. Severity is respected:
 * a not-met error-severity expectation is a hard `failed`, a warning-severity
 * one a soft `warning`, and the composite score weights errors twice as heavily
 * as warnings. Real ADX every time — no mocks. The caller (BFF) persists the run
 * into the `dq-runs:<tenantId>` history.
 */
export async function runContractQuality(
  database: string,
  tableName: string,
  expectations: QualityExpectation[],
): Promise<ContractQualityRunResult> {
  const computedAt = new Date().toISOString();
  const results: ContractExpectationResult[] = [];

  for (const exp of expectations) {
    try {
      const { percentage, detail, kql } = await scoreContractExpectation(database, tableName, exp);
      const pass = percentage != null && percentage >= CONTRACT_PASS_THRESHOLD;
      results.push({ expectationId: exp.id, column: exp.column || '', rule: exp.rule, severity: exp.severity, percentage, pass, detail, kql });
    } catch (e: any) {
      const msg = e instanceof KustoError ? e.message : (e?.message || String(e));
      results.push({ expectationId: exp.id, column: exp.column || '', rule: exp.rule, severity: exp.severity, percentage: null, pass: false, detail: `error: ${msg}` });
    }
  }

  const evaluated = results.filter((r) => r.percentage != null);
  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass && r.percentage != null && r.severity === 'error').length;
  const warnings = results.filter((r) => !r.pass && r.percentage != null && r.severity === 'warning').length;
  const errored = results.filter((r) => r.percentage == null).length;

  // Severity-weighted composite: a failing warning dents the score, but a broken
  // error-severity commitment weighs twice as much.
  let weightSum = 0;
  let acc = 0;
  for (const r of evaluated) {
    const w = r.severity === 'error' ? 1 : 0.5;
    acc += (r.percentage as number) * w;
    weightSum += w;
  }
  const score = weightSum ? Math.round((acc / weightSum) * 10) / 10 : null;

  return { results, passed, failed, warnings, errored, evaluated: evaluated.length, score, computedAt };
}

/**
 * Run the data-health charts for a product against ADX. Always runs a
 * cluster-reachability probe (a live `print` query that confirms ADX
 * connectivity regardless of table existence — guarantees a real KQL response
 * in the receipt). When `tableName` is provided we add three table-scoped
 * charts: ingestion volume (7d timechart), a freshness/row-count summary, and a
 * null-rate-by-column breakdown (columns enumerated from `.show table cslschema`
 * — never free-constructed). A failing per-table chart records its honest error
 * without blocking the others.
 */
export async function runHealthCharts(database: string, tableName?: string): Promise<HealthChart[]> {
  const charts: HealthChart[] = [];

  // 1. Cluster reachability — always a live, valid KQL response.
  {
    // `database` is item state (`state.databaseName`, set from the editor's PUT
    // body) — a request-reachable value. Deleting the quote is not a complete
    // escape: a trailing `\` re-arms the closing quote (js/incomplete-sanitization).
    const kql = `print Status="reachable", Database="${kqlEscapeDouble(database)}", CheckedAt=now()`;
    try {
      const r = await executeQuery(database, kql);
      charts.push({ title: 'ADX cluster reachability', kql, columns: r.columns, rows: r.rows, visualization: r.visualization?.Visualization });
    } catch (e: any) {
      charts.push({ title: 'ADX cluster reachability', kql, columns: [], rows: [], error: e?.message || String(e) });
    }
  }

  if (!tableName) return charts;
  const T = qName(tableName);

  // 2. Ingestion volume over the last 7 days (timechart).
  {
    const kql = `${T} | where ingestion_time() > ago(7d) | summarize RowCount=count() by bin(ingestion_time(), 1d) | order by ingestion_time() asc | render timechart with (title="Ingestion volume (7d)")`;
    try {
      const r = await executeQuery(database, kql);
      charts.push({ title: 'Ingestion volume (7d)', kql, columns: r.columns, rows: r.rows, visualization: r.visualization?.Visualization || 'timechart' });
    } catch (e: any) {
      charts.push({ title: 'Ingestion volume (7d)', kql, columns: [], rows: [], error: e?.message || String(e) });
    }
  }

  // 3. Freshness + row-count summary (card).
  {
    const kql = `${T} | summarize TotalRows=count(), LatestIngestion=max(ingestion_time()) | extend FreshnessHours=datetime_diff('hour', now(), LatestIngestion)`;
    try {
      const r = await executeQuery(database, kql);
      charts.push({ title: 'Freshness & volume', kql, columns: r.columns, rows: r.rows, visualization: r.visualization?.Visualization });
    } catch (e: any) {
      charts.push({ title: 'Freshness & volume', kql, columns: [], rows: [], error: e?.message || String(e) });
    }
  }

  // 4. Null-rate by column (columns enumerated from the real schema).
  {
    let kql = '';
    try {
      const cslschema = await getTableCslSchema(database, tableName);
      const columns = cslschema
        .split(',')
        .map((seg) => seg.split(':')[0].trim().replace(/^\[?['"]?|['"]?\]?$/g, ''))
        .filter(Boolean)
        .slice(0, 15);
      if (columns.length === 0) {
        charts.push({ title: 'Null-rate by column', kql: `.show table ${tableName} cslschema`, columns: [], rows: [], error: 'table has no columns' });
      } else {
        const aggs = columns.map((c) => `${qName(`${c}_nullPct`)}=round(todouble(countif(isnull(${colRef(c)})))/Total*100, 2)`).join(', ');
        kql = `${T} | summarize Total=count(), ${aggs}`;
        const r = await executeQuery(database, kql);
        charts.push({ title: 'Null-rate by column (%)', kql, columns: r.columns, rows: r.rows, visualization: r.visualization?.Visualization });
      }
    } catch (e: any) {
      charts.push({ title: 'Null-rate by column (%)', kql: kql || `.show table ${tableName} cslschema`, columns: [], rows: [], error: e?.message || String(e) });
    }
  }

  return charts;
}

// ==================================================================
// Multi-backend rule execution (DQ run + results) — F19 extension.
//
// computeDqScore (above) scores the SAME Loom rules against ADX/Kusto. This
// section adds SQL-engine execution so the operator can RUN the rule set on
// the workspace's own engine and capture a run-history record:
//   - 'databricks' → SQL Statement Execution API (Spark SQL dialect)
//   - 'synapse'    → Synapse Serverless / dedicated SQL pool (T-SQL dialect)
//   - 'kusto'      → ADX (delegates to scoreRule above)
// Azure-native default in every case — no Fabric / Power BI dependency. Each
// backend has an honest config gate so the BFF surfaces a MessageBar (never a
// fabricated number) when the engine isn't wired.
// ==================================================================

export type DqRunBackend = 'kusto' | 'databricks' | 'synapse';

export interface DqRunOptions {
  backend: DqRunBackend;
  /** Kusto database OR Synapse SQL database (serverless 'master' default). */
  database?: string;
  /** Databricks SQL Warehouse id (defaults to the platform warehouse — env pin, else the Console-produced `loom-default`). */
  warehouseId?: string;
  /** Three-part-name catalog (Databricks Unity Catalog / Synapse). */
  catalog?: string;
  /** Schema namespace. */
  schema?: string;
  /** Synapse pool: 'serverless' (default) or 'dedicated'. */
  synapsePool?: 'serverless' | 'dedicated';
  /** Restrict to rules whose scope table is in this set (empty = all enabled). */
  tableNames?: string[];
}

export interface DqRunResult extends DqScoreResult {
  backend: DqRunBackend;
  /** Echoes the resolved target for the receipt (warehouse id / db / pool). */
  target: string;
}

/** Honest config gate for a chosen run backend (mirrors the per-client gates). */
export function dqRunConfigGate(backend: DqRunBackend): { missing: string } | null {
  if (backend === 'kusto') return kustoConfigGate();
  if (backend === 'databricks') {
    // Only the workspace can be missing: the SQL warehouse is produced by the
    // Console (#3744) and a failed resolution throws its classified cause.
    return databricksConfigGate();
  }
  if (backend === 'synapse') {
    if (!process.env.LOOM_SYNAPSE_WORKSPACE) return { missing: 'LOOM_SYNAPSE_WORKSPACE' };
    return null;
  }
  return { missing: 'unknown-backend' };
}

/** Validate + quote a SQL identifier segment (reject anything injectable). */
function safeIdent(seg: string): string {
  if (!/^[A-Za-z0-9_ $-]+$/.test(seg)) {
    throw new Error(`Unsafe SQL identifier: "${seg}"`);
  }
  return seg;
}

/** Backtick-quote a (possibly dotted) Spark SQL name. */
function quoteSpark(name: string): string {
  return name.split('.').map((s) => `\`${safeIdent(s)}\``).join('.');
}

/** Bracket-quote a (possibly dotted) T-SQL name. */
function quoteTsql(name: string): string {
  return name.split('.').map((s) => `[${safeIdent(s)}]`).join('.');
}

/** Build the fully-qualified table reference for a backend, honoring catalog/schema. */
function fqTable(backend: 'spark' | 'tsql', table: string, catalog?: string, schema?: string): string {
  const q = backend === 'spark' ? quoteSpark : quoteTsql;
  // Already three-part? leave it.
  if (table.includes('.')) return q(table);
  const parts: string[] = [];
  if (catalog) parts.push(catalog);
  if (schema) parts.push(schema);
  parts.push(table);
  return q(parts.join('.'));
}

/** First numeric column out of a SQL single-row result. */
function firstNumberSql(cols: string[], rows: unknown[][], colName: string): number | null {
  if (!rows.length) return null;
  const idx = cols.findIndex((c) => c.toLowerCase() === colName.toLowerCase());
  const v = rows[0][idx >= 0 ? idx : 0];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Score one rule on Databricks SQL (Spark dialect). Regex binds the pattern as a
 * named parameter (`:pat`) so it is never concatenated into the statement.
 */
async function scoreRuleDatabricks(
  rule: DqRule,
  warehouseId: string,
  catalog?: string,
  schema?: string,
): Promise<{ percentage: number | null; detail: string }> {
  const { table, column } = parseScope(rule.scope);
  if (rule.check !== 'freshness' && !column) {
    return { percentage: null, detail: `${rule.check} rule needs a column scope (column:<table>.<col>)` };
  }
  const T = fqTable('spark', table, catalog, schema);
  const C = column ? quoteSpark(column.includes('.') ? column.split('.').slice(1).join('.') : column) : '';
  const params: DbxQueryParam[] = [];
  let sql = '';
  switch (rule.check) {
    case 'not-null':
      sql = `SELECT (CAST(SUM(CASE WHEN ${C} IS NOT NULL THEN 1 ELSE 0 END) AS DOUBLE) / NULLIF(COUNT(*), 0)) * 100 AS pct FROM ${T}`;
      break;
    case 'unique':
      sql = `SELECT (CAST(COUNT(DISTINCT ${C}) AS DOUBLE) / NULLIF(COUNT(*), 0)) * 100 AS pct FROM ${T}`;
      break;
    case 'range':
      if (typeof rule.min !== 'number' || typeof rule.max !== 'number') {
        return { percentage: null, detail: 'range rule needs numeric min + max' };
      }
      sql = `SELECT (CAST(SUM(CASE WHEN ${C} BETWEEN ${rule.min} AND ${rule.max} THEN 1 ELSE 0 END) AS DOUBLE) / NULLIF(COUNT(*), 0)) * 100 AS pct FROM ${T}`;
      break;
    case 'regex':
      if (!rule.pattern) return { percentage: null, detail: 'regex rule needs a pattern' };
      params.push({ name: 'pat', value: rule.pattern, type: 'STRING' });
      sql = `SELECT (CAST(SUM(CASE WHEN CAST(${C} AS STRING) RLIKE :pat THEN 1 ELSE 0 END) AS DOUBLE) / NULLIF(COUNT(*), 0)) * 100 AS pct FROM ${T}`;
      break;
    case 'freshness': {
      if (!column) return { percentage: null, detail: 'freshness rule needs a timestamp column scope' };
      const days = rule.threshold > 0 ? Math.floor(rule.threshold) : 1;
      sql = `SELECT CASE WHEN MAX(${C}) >= current_timestamp() - INTERVAL ${days} DAYS THEN 100.0 ELSE 0.0 END AS pct FROM ${T}`;
      break;
    }
    default:
      return { percentage: null, detail: 'unknown check' };
  }
  const r = await dbxExecuteStatement(warehouseId, sql, catalog, schema, params.length ? params : undefined);
  const pct = firstNumberSql(r.columns, r.rows, 'pct');
  return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% (Databricks SQL)` };
}

/**
 * Score one rule on Synapse SQL (T-SQL dialect). T-SQL has no native regex, so
 * a regex check returns an honest null + detail (use Databricks or Kusto for
 * regex). not-null / unique / range / freshness run as ANSI/T-SQL aggregates.
 */
async function scoreRuleSynapse(
  rule: DqRule,
  target: SynapseTarget,
  catalog?: string,
  schema?: string,
): Promise<{ percentage: number | null; detail: string }> {
  const { table, column } = parseScope(rule.scope);
  if (rule.check !== 'freshness' && !column) {
    return { percentage: null, detail: `${rule.check} rule needs a column scope (column:<table>.<col>)` };
  }
  const T = fqTable('tsql', table, catalog, schema);
  const C = column ? quoteTsql(column.includes('.') ? column.split('.').slice(1).join('.') : column) : '';
  let sql = '';
  switch (rule.check) {
    case 'not-null':
      sql = `SELECT (CAST(SUM(CASE WHEN ${C} IS NOT NULL THEN 1 ELSE 0 END) AS FLOAT) / NULLIF(COUNT(*), 0)) * 100 AS pct FROM ${T}`;
      break;
    case 'unique':
      sql = `SELECT (CAST(COUNT(DISTINCT ${C}) AS FLOAT) / NULLIF(COUNT(*), 0)) * 100 AS pct FROM ${T}`;
      break;
    case 'range':
      if (typeof rule.min !== 'number' || typeof rule.max !== 'number') {
        return { percentage: null, detail: 'range rule needs numeric min + max' };
      }
      sql = `SELECT (CAST(SUM(CASE WHEN ${C} BETWEEN ${rule.min} AND ${rule.max} THEN 1 ELSE 0 END) AS FLOAT) / NULLIF(COUNT(*), 0)) * 100 AS pct FROM ${T}`;
      break;
    case 'regex':
      return { percentage: null, detail: 'regex unsupported on Synapse T-SQL backend — run on Databricks or Kusto' };
    case 'freshness': {
      if (!column) return { percentage: null, detail: 'freshness rule needs a timestamp column scope' };
      const days = rule.threshold > 0 ? Math.floor(rule.threshold) : 1;
      sql = `SELECT CASE WHEN MAX(${C}) >= DATEADD(DAY, -${days}, SYSUTCDATETIME()) THEN CAST(100.0 AS FLOAT) ELSE CAST(0.0 AS FLOAT) END AS pct FROM ${T}`;
      break;
    }
    default:
      return { percentage: null, detail: 'unknown check' };
  }
  const r = await synapseExecuteQuery(target, sql);
  const pct = firstNumberSql(r.columns, r.rows, 'pct');
  return { percentage: pct, detail: pct == null ? 'no rows' : `${pct.toFixed(1)}% (Synapse SQL)` };
}

/** The enabled rules, or those on the named tables: load them once, check them, then run the same ones. */
export async function applicableRules(tenantId: string, tableNames?: string[]): Promise<DqRule[]> {
  const wanted = new Set((tableNames || []).map((t) => t.toLowerCase()).filter(Boolean));
  return (await loadRules(tenantId)).filter((r) => r.enabled && (wanted.size === 0 || wanted.has(parseScope(r.scope).table.toLowerCase())));
}

/** The tables, as the rules name them, that {@link runDqRules} reads. */
export function dqRuleTables(rules: readonly DqRule[]): string[] {
  return [...new Set(rules.map((r) => parseScope(r.scope).table))];
}

/**
 * Run these DQ rules against a chosen engine and return the per-rule
 * breakdown + composite score. The result is identical in shape to
 * {@link computeDqScore} so the Results UI renders one component for every
 * backend. The caller (BFF) persists this into the `dq-runs:<tenantId>` history.
 */
export async function runDqRules(rules: readonly DqRule[], opts: DqRunOptions): Promise<DqRunResult> {
  const computedAt = new Date().toISOString();

  let target = '';
  let scorer: (rule: DqRule) => Promise<{ percentage: number | null; detail: string }>;

  if (opts.backend === 'databricks') {
    const warehouseId = await resolveWarehouseIdOrThrow(opts.warehouseId);
    target = `databricks:${warehouseId}`;
    scorer = (rule) => scoreRuleDatabricks(rule, warehouseId, opts.catalog, opts.schema);
  } else if (opts.backend === 'synapse') {
    const tgt = opts.synapsePool === 'dedicated' ? dedicatedTarget() : serverlessTarget(opts.database || 'master');
    target = `synapse:${opts.synapsePool || 'serverless'}:${tgt.database}`;
    scorer = (rule) => scoreRuleSynapse(rule, tgt, opts.catalog, opts.schema);
  } else {
    // #5614g: tenant-level rules carry no workspace, so the ADX target must be a database the
    // caller named that is not a workspace or the shared platform database.
    const db = (opts.database || '').trim();
    const refusal = db
      ? contextlessDatabaseRefusal(db)
      : 'Choose the ADX database to score against: no workspace or platform default database is used implicitly.';
    if (refusal) throw new DqTargetRefusedError(refusal);
    target = `kusto:${db}`;
    scorer = (rule) => scoreRule(db, rule);
  }

  const breakdown: DqRuleResult[] = [];
  for (const rule of rules) {
    try {
      const { percentage, detail } = await scorer(rule);
      const passed = percentage != null && percentage >= rule.threshold;
      breakdown.push({ ruleId: rule.id, name: rule.name, check: rule.check, scope: rule.scope, percentage, passed, detail });
    } catch (e: any) {
      const msg = e instanceof KustoError ? e.message : (e?.message || String(e));
      breakdown.push({ ruleId: rule.id, name: rule.name, check: rule.check, scope: rule.scope, percentage: null, passed: false, detail: `error: ${msg}` });
    }
  }

  const scored = breakdown.map((b) => b.percentage).filter((p): p is number => p != null);
  const score = scored.length ? Math.round((scored.reduce((a, b) => a + b, 0) / scored.length) * 10) / 10 : null;
  const passingRules = breakdown.filter((b) => b.passed).length;
  return { score, ruleCount: breakdown.length, passingRules, breakdown, computedAt, backend: opts.backend, target };
}
