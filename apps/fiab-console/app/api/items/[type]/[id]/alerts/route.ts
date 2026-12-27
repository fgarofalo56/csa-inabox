/**
 * Query-result alerts for warehouse-style items (Databricks SQL warehouse +
 * Synapse warehouse) — BFF route.
 *
 *   GET    /api/items/[type]/[id]/alerts
 *          → lists the live alert rules for this deployment's cloud boundary.
 *   POST   /api/items/[type]/[id]/alerts
 *          body { name, sql, column, op, threshold, cron?, timezone?,
 *                 frequency?, window?, severity?, warehouseId?, actionGroupId? }
 *          On Azure Monitor `template` and `value` can take the place of `sql`,
 *          `op` and `threshold`: Loom writes the query (`lib/api/alert-templates`).
 *          → creates a real alert and returns { ok, alertId, backend }.
 *   PATCH  /api/items/[type]/[id]/alerts?alertId=…   body { same fields }
 *   DELETE /api/items/[type]/[id]/alerts?alertId=…   (Gov: alertId = rule name)
 *
 * Backend dispatch (Azure-native, NO Microsoft Fabric — see
 * .claude/rules/no-fabric-dependency.md). Split purely on the sovereign
 * boundary via isGovCloud():
 *   - Commercial / GCC → Databricks SQL Alerts. Each alert owns a saved query
 *     (POST /api/2.0/sql/queries) and evaluates an op/column/threshold condition
 *     on a schedule (POST /api/2.0/sql/alerts). Real Databricks REST, AAD MI.
 *   - GCC-High / IL5 / DoD → Azure Monitor scheduled-query alert rule
 *     (Microsoft.Insights/scheduledQueryRules) — Databricks is not IL5-authorized,
 *     so the Azure-native parity is a real ARM alert rule whose KQL runs against
 *     the Loom Log Analytics workspace. Created via the Console UAMI's
 *     "Monitoring Contributor" grant on LOOM_ALERT_RG.
 *
 * Neither path touches a Fabric / Power BI host. The receipt carries the
 * server-assigned alert id from the live response, satisfying the acceptance
 * gate ("receipt shows the created alert id from the live response").
 *
 * Access: listing needs read access to the item, everything else write access.
 * PATCH and DELETE change an alert that an item the caller can edit created here;
 * any other alert needs the Scale role or a tenant admin, whose PATCH also gives
 * an alert that no item records to this item.
 *
 * The query runs later as the Console identity. On Databricks it is one query of
 * tables the caller may read, else a tenant admin's; on Azure Monitor new query
 * text needs the Scale role, and a template does not.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { adoptUnowned, createForItem, deleteRecorded, denyUnlessOwnOrScale } from '@/lib/api/recorded-object-access';
import { denyNewQueryText, withReadableQueries } from '@/lib/api/alert-queries';
import { alertTemplates, templateQuery } from '@/lib/api/alert-templates';
import { admitDatabricksSql } from '@/lib/api/databricks-sql-access';
import { NameInUseError, objectRef, recordCreatedObject } from '@/lib/azure/created-objects';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { guardSynapseItemRequest, UNSAVED_ITEM_ID } from '../../../_lib/synapse-item-scope';
import { isGovCloud } from '@/lib/azure/cloud-endpoints';
import {
  databricksConfigGate,
  createDbxQuery,
  createDbxAlert,
  listDbxAlerts,
  updateDbxAlert,
  trashDbxAlert,
  type DbxAlertOp,
  type DbxAlertCondition,
  type DbxAlertSchedule,
} from '@/lib/azure/databricks-client';
import {
  assertDeploymentActionGroup,
  upsertScheduledQueryRule,
  listScheduledQueryRules,
  scheduledQueryRuleExists,
  deleteScheduledQueryRule,
  MonitorNotConfiguredError,
  MonitorError,
  type ScheduledQueryRuleInput,
} from '@/lib/azure/monitor-client';
import { monitorGate, type MonitorGateBodies } from '@/lib/azure/monitor-gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DBX_OPS: DbxAlertOp[] = [
  'GREATER_THAN', 'GREATER_THAN_OR_EQUAL', 'LESS_THAN', 'LESS_THAN_OR_EQUAL', 'EQUAL', 'NOT_EQUAL',
];

/** Map the unified Databricks-style op enum onto the Azure Monitor operator set. */
const MONITOR_OP: Record<string, string> = {
  GREATER_THAN: 'GreaterThan',
  GREATER_THAN_OR_EQUAL: 'GreaterThanOrEqual',
  LESS_THAN: 'LessThan',
  LESS_THAN_OR_EQUAL: 'LessThanOrEqual',
  EQUAL: 'Equal',
};

interface AlertBody {
  name?: string;
  /** Azure Monitor: a template of the item type, and its number. */
  template?: string;
  value?: number;
  sql?: string;
  column?: string;
  op?: string;
  threshold?: number;
  cron?: string;
  timezone?: string;
  frequency?: string;
  window?: string;
  severity?: number;
  warehouseId?: string;
  actionGroupId?: string;
}

/** Honest Azure infra-gate (never a Fabric gate) for Monitor errors → 503/403. */
const monitorGateBodies: MonitorGateBodies = {
  notConfigured: (missing) => ({ gated: true,
      error: `Azure Monitor not configured: set ${missing?.join(' / ') || 'LOOM_LOG_ANALYTICS_RESOURCE_ID / LOOM_ALERT_RG'}.`,
      gate: {
        reason: 'The Azure-native warehouse alert creates a scheduled-query alert rule on Azure Monitor.',
        remediation: `Set ${missing?.join(' / ') || 'LOOM_LOG_ANALYTICS_RESOURCE_ID + LOOM_ALERT_RG'} on the Console. No Microsoft Fabric required.`,
      },
    }),
  unauthorized: (status) => ({ error: `Azure Monitor ${status}: not authorized to create alert rules.`,
      gate: {
        reason: 'The Console UAMI needs rights on the alert resource group.',
        remediation: 'Grant the Console UAMI "Monitoring Contributor" on LOOM_ALERT_RG so it can create scheduledQueryRules.',
      },
    }),
};

/**
 * The 404 body for an item the caller cannot reach — naming BOTH causes and
 * asserting NEITHER.
 *
 * `authorizeItemWorkspace` denies both for "no such item" and for "exists, but
 * your workspace role is read-only", and this route cannot tell them apart
 * without a second read — which is the cross-tenant existence probe 404-not-403
 * exists to prevent. So the status stays 404 and the message states the
 * disjunction rather than picking a side (`deploy-integrity.md` R7).
 */
const ITEM_UNREACHABLE =
  'This item is not available to you. Either it does not exist, or your role in its ' +
  'workspace is read-only — creating, editing and deleting alert rules requires write ' +
  'access. Ask a workspace owner for a Contributor-or-higher role if you need them.';

/**
 * The unsaved-item honest gate, returned INSTEAD of Layer 1's 404 and before the
 * guard runs.
 *
 * REACHABLE FROM BOTH CALL SITES, checked rather than assumed. `WarehouseAlerts`
 * is mounted twice and its trigger is unconditional in both:
 *
 *   `databricks/sql-warehouse-editor.tsx:1943` — ribbon action `:920` is
 *     `onClick: () => setAlertsOpen(true)`; that editor has NO `isNew` guard
 *     anywhere in the file.
 *   `phase3/warehouse-editor.tsx:914`          — ribbon action `:454` is the
 *     same unconditional `setAlertsOpen(true)`, even though that editor DOES
 *     compute `isNew` (`:130`) and uses it to gate its Monitoring and Time-travel
 *     tabs (`:718`, `:723`). The Alerts dialog was simply never included.
 *
 * The dialog fetches the moment it opens (`useEffect(() => { if (open) void
 * refresh(); }`), and the panel paints a non-gated `!ok` as a RED "Could not load
 * alerts" banner — a red error state on a freshly created item, which
 * `ux-baseline.md` forbids, reached in two clicks from a create page. So the
 * route answers with its OWN gate shape (200 + `gated:true`, a warning
 * MessageBar) and a `code` the panel titles truthfully.
 *
 * EXACT-MATCH ONLY. Real ids are `crypto.randomUUID()`, so this downgrades
 * nothing; a prefix or substring test would let a real id skip ownership.
 */
function unsavedItemGate(): NextResponse {
  return NextResponse.json({
    ok: false,
    gated: true,
    code: 'unsaved_item',
    error:
      'Save this item first — alert rules are created and managed in the name of the ' +
      'saved item, and an unsaved item has no owner to check them against yet.',
    gate: {
      reason: 'Alert rules are authorized against the saved item they belong to.',
      remediation:
        'Save this item, then reopen Alerts. No Microsoft Fabric required.',
    },
  }, { status: 200 });
}

/** Authorized to proceed, or the response to return verbatim. */
type Authorized = { ok: true; item: WorkspaceItem } | { ok: false; res: NextResponse };

/**
 * LAYER 1 (ownership) for every verb. LAYER 0 (authentication) is the
 * `withSession` wrapper on the exports below — see the GET for why it is the
 * wrapper and not a line in here.
 *
 * `read` is passed ONLY by the GET; the three mutating verbs must stay
 * write-scoped, which is why this takes the flag rather than defaulting it.
 */
async function authorizeAlertsRequest(
  params: { type: string; id: string },
  opts: { read?: boolean } = {},
): Promise<Authorized> {
  const { type, id } = params;
  if (id === UNSAVED_ITEM_ID) return { ok: false, res: unsavedItemGate() };

  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: type,
    notFound: ITEM_UNREACHABLE,
    itemGrants: true,
    ...(opts.read ? { allowReadRoles: true } : {}),
  });
  if (guard.res) return { ok: false, res: guard.res };
  return { ok: true, item: guard.ctx.item };
}

/** 400 for a request Loom refused itself; a failed Azure Monitor call is 502. */
const monitorStatus = (e: unknown) => (e instanceof MonitorError && e.status === 400 ? 400 : 502);

/** The record of an alert: the rule name on Azure Monitor, the alert id on Databricks. */
const alertRef = (alertId: string) => objectRef(isGovCloud() ? 'alert' : 'dbx-alert', alertId);

const invalid = (error: string) => ({ res: NextResponse.json({ ok: false, error }, { status: 400 }) });

/** The Azure Monitor rule `name` that the request asks for, or the response that refuses it. */
async function monitorRule(session: SessionPayload, itemType: string, name: string, body: AlertBody): Promise<
  { rule: ScheduledQueryRuleInput } | { res: NextResponse }
> {
  if (body.actionGroupId) assertDeploymentActionGroup(String(body.actionGroupId));
  const rest = {
    name,
    severity: Number.isFinite(body.severity as number) ? Number(body.severity) : 3,
    evaluationFrequency: body.frequency || 'PT5M',
    windowSize: body.window || 'PT5M',
    actionGroupIds: body.actionGroupId ? [String(body.actionGroupId)] : undefined,
  };
  if (body.template) {
    const made = await templateQuery(itemType, String(body.template), body.value);
    // The query returns a row when the alert should fire.
    return 'error' in made ? invalid(made.error) : { rule: { ...rest, query: made.query, operator: 'GreaterThan', threshold: 0 } };
  }
  const query = String(body.sql || '').trim();
  const threshold = Number(body.threshold);
  const op = String(body.op || 'GREATER_THAN');
  const operator = MONITOR_OP[op];
  if (!query) return invalid('query (sql) required');
  if (!Number.isFinite(threshold)) return invalid('numeric threshold required');
  if (!operator) return invalid(`operator '${op}' is not supported by Azure Monitor scheduled query rules`);
  const denied = await denyNewQueryText(session, name, query);
  return denied ? { res: denied } : { rule: { ...rest, query, operator, threshold } };
}

/** Azure Monitor's rules for a rule name. */
const RULE_NAME_RE = /^[^*#&+:<>?@%{}\\/|]{0,259}[^*#&+:<>?@%{}\\/|.]$/;

// ============================================================
// GET — list alerts for the active cloud boundary
// ============================================================

/**
 * Every verb runs inside `withSession`, so a request without a session is refused
 * before the answer for an unsaved item, which does not read one.
 */
export const GET = withSession<{ type: string; id: string }>(async (_req: NextRequest, { session, params }) => {
  // READ-ONLY — shared read roles admitted.
  const auth = await authorizeAlertsRequest(params, { read: true });
  if (!auth.ok) return auth.res;

  if (isGovCloud()) {
    try {
      const rules = await withReadableQueries(session, await listScheduledQueryRules());
      const alerts = rules.map((r) => ({
        id: r.name,
        resourceId: r.id,
        name: r.displayName || r.name,
        state: r.enabled ? 'OK' : 'DISABLED',
        op: r.operator,
        threshold: r.threshold,
        query: r.query,
        schedule: r.evaluationFrequency,
        window: r.windowSize,
        severity: r.severity,
      }));
      return NextResponse.json({ ok: true, backend: 'azure-monitor', alerts, templates: alertTemplates(params.type) });
    } catch (e) {
      return monitorGate(e, monitorGateBodies) || NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: monitorStatus(e) });
    }
  }

  // Commercial / GCC → Databricks SQL alerts.
  const gate = databricksConfigGate();
  if (gate) {
    return NextResponse.json({
      ok: false,
      gated: true,
      error: `Databricks SQL warehouse is not configured. Set ${gate.missing} (admin-plane bicep wires the Databricks workspace hostname).`,
      gate: { reason: 'Databricks SQL alerts run against the deployed Databricks SQL warehouse.', remediation: `Set ${gate.missing} on the Console. No Microsoft Fabric required.` },
    }, { status: 200 });
  }
  try {
    const { alerts } = await listDbxAlerts({ page_size: 100 });
    return NextResponse.json({
      ok: true,
      backend: 'databricks',
      alerts: alerts.map((a) => ({
        id: a.id,
        name: a.display_name,
        state: a.state,
        op: a.condition?.op,
        column: a.condition?.operand?.column?.name,
        threshold: a.condition?.threshold?.value?.double_value,
        schedule: a.schedule?.quartz_cron_schedule?.quartz_cron_expression,
        owner: a.owner_user_name,
      })),
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: 502 });
  }
});

// ============================================================
// POST — create an alert (returns the live alert id in the receipt)
// ============================================================
export const POST = withSession<{ type: string; id: string }>(async (req: NextRequest, { session, params }) => {
  // CREATES a real alert rule — write-scoped, no allowReadRoles.
  const auth = await authorizeAlertsRequest(params);
  if (!auth.ok) return auth.res;

  const body = (await req.json().catch(() => ({}))) as AlertBody;
  const name = String(body.name || '').trim();
  const sql = String(body.sql || '').trim();
  const column = String(body.column || '').trim();
  const op = String(body.op || 'GREATER_THAN');
  const threshold = Number(body.threshold);
  if (!name) return NextResponse.json({ ok: false, error: 'name required' }, { status: 400 });

  // ── Government boundary → Azure Monitor scheduled-query alert rule ──
  if (isGovCloud()) {
    if (!RULE_NAME_RE.test(name)) {
      return NextResponse.json({ ok: false, error: 'An alert name cannot contain * # & + : < > ? @ % { } \\ / |' }, { status: 400 });
    }
    try {
      const asked = await monitorRule(session, params.type, name, body); if ('res' in asked) return asked.res;
      const ruleId = await createForItem(session, auth.item, alertRef(name), 'alert', name, () => scheduledQueryRuleExists(name), () => upsertScheduledQueryRule(asked.rule));
      return NextResponse.json({ ok: true, backend: 'azure-monitor', alertId: ruleId, name });
    } catch (e) {
      if (e instanceof NameInUseError) return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
      return monitorGate(e, monitorGateBodies) || NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: monitorStatus(e) });
    }
  }

  // ── Commercial / GCC → Databricks SQL alert (saved query + alert) ──
  if (!sql) return NextResponse.json({ ok: false, error: 'query (sql) required' }, { status: 400 });
  if (!Number.isFinite(threshold)) return NextResponse.json({ ok: false, error: 'numeric threshold required' }, { status: 400 });
  if (!column) return NextResponse.json({ ok: false, error: 'value column required for a Databricks alert condition' }, { status: 400 });
  if (!DBX_OPS.includes(op as DbxAlertOp)) {
    return NextResponse.json({ ok: false, error: `operator '${op}' is not a valid Databricks alert op` }, { status: 400 });
  }
  const warehouseId = String(body.warehouseId || '').trim();
  if (!warehouseId) return NextResponse.json({ ok: false, error: 'warehouseId required (the SQL warehouse the alert query runs on)' }, { status: 400 });
  const gate = databricksConfigGate();
  if (gate) {
    return NextResponse.json({
      ok: false, gated: true,
      error: `Databricks SQL warehouse is not configured. Set ${gate.missing}.`,
      gate: { reason: 'Databricks SQL alerts run against the deployed Databricks SQL warehouse.', remediation: `Set ${gate.missing} on the Console. No Microsoft Fabric required.` },
    }, { status: 200 });
  }

  const condition: DbxAlertCondition = {
    op: op as DbxAlertOp,
    operand: { column: { name: column } },
    threshold: { value: { double_value: threshold } },
  };
  const schedule: DbxAlertSchedule | undefined = body.cron
    ? { quartz_cron_schedule: { quartz_cron_expression: String(body.cron), timezone_id: String(body.timezone || 'UTC') } }
    : undefined;

  try {
    const admitted = await admitDatabricksSql(session, warehouseId, sql, { readOnly: true });
    if ('denied' in admitted) return admitted.denied;
    const query = await createDbxQuery(`${name} — alert query`, sql, warehouseId);
    if (!query?.id) throw new Error('Databricks did not return a query id');
    const alert = await createDbxAlert({ display_name: name, query_id: query.id, condition, schedule });
    await recordCreatedObject(auth.item, alertRef(alert.id));
    return NextResponse.json({ ok: true, backend: 'databricks', alertId: alert.id, queryId: query.id, name });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: 502 });
  }
});

/** What a save adds to its answer when another request held the record of the alert's owner. */
const ownerNote = (recorded: boolean) => (recorded ? {} : {
  ownerRecorded: false,
  message: 'The alert was saved, but Loom did not record which item owns it because another request was changing that. Save it again; it can take up to 10 minutes before that works.',
});

// ============================================================
// PATCH — update an existing alert
// ============================================================
export const PATCH = withSession<{ type: string; id: string }>(async (req: NextRequest, { session, params }) => {
  // MODIFIES a real alert rule — write-scoped, no allowReadRoles.
  const auth = await authorizeAlertsRequest(params);
  if (!auth.ok) return auth.res;
  const alertId = req.nextUrl.searchParams.get('alertId');
  if (!alertId) return NextResponse.json({ ok: false, error: 'alertId required' }, { status: 400 });
  const denied = await denyUnlessOwnOrScale(session, alertRef(alertId), 'alert', alertId); if (denied) return denied;

  const body = (await req.json().catch(() => ({}))) as AlertBody;
  const op = String(body.op || 'GREATER_THAN');
  const threshold = Number(body.threshold);

  // ── Government boundary → idempotent PUT re-drives the rule ──
  if (isGovCloud()) {
    const name = alertId;
    if (body.name && String(body.name).trim().toLowerCase() !== name.toLowerCase()) {
      return NextResponse.json({ ok: false, error: 'An Azure Monitor alert cannot be renamed. Create one with the new name and delete this one.' }, { status: 400 });
    }
    try {
      const asked = await monitorRule(session, params.type, name, body); if ('res' in asked) return asked.res;
      const ruleId = await upsertScheduledQueryRule(asked.rule);
      const recorded = await adoptUnowned(auth.item, alertRef(name));
      return NextResponse.json({ ok: true, backend: 'azure-monitor', alertId: ruleId, name, ...ownerNote(recorded) });
    } catch (e) {
      return monitorGate(e, monitorGateBodies) || NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: monitorStatus(e) });
    }
  }

  // ── Commercial / GCC → PATCH the Databricks alert ──
  const gate = databricksConfigGate();
  if (gate) return NextResponse.json({ ok: false, gated: true, error: `Set ${gate.missing}.` }, { status: 200 });
  const patch: { display_name?: string; condition?: DbxAlertCondition } = {};
  if (body.name) patch.display_name = String(body.name);
  if (body.column && DBX_OPS.includes(op as DbxAlertOp) && Number.isFinite(threshold)) {
    patch.condition = {
      op: op as DbxAlertOp,
      operand: { column: { name: String(body.column) } },
      threshold: { value: { double_value: threshold } },
    };
  }
  try {
    const alert = await updateDbxAlert(alertId, patch);
    const recorded = await adoptUnowned(auth.item, alertRef(alertId));
    return NextResponse.json({ ok: true, backend: 'databricks', alertId: alert.id, ...ownerNote(recorded) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: 502 });
  }
});

// ============================================================
// DELETE — remove / trash an alert
// ============================================================
export const DELETE = withSession<{ type: string; id: string }>(async (req: NextRequest, { session, params }) => {
  // DELETES a real alert rule — the durable, hardest-to-notice effect in this
  // file. Write-scoped, no allowReadRoles.
  const auth = await authorizeAlertsRequest(params);
  if (!auth.ok) return auth.res;
  const alertId = req.nextUrl.searchParams.get('alertId');
  if (!alertId) return NextResponse.json({ ok: false, error: 'alertId required' }, { status: 400 });
  const remove = (run: () => Promise<unknown>) => deleteRecorded(alertRef(alertId), 'alert', alertId, () => denyUnlessOwnOrScale(session, alertRef(alertId), 'alert', alertId), run);

  if (isGovCloud()) {
    try {
      // alertId is the rule name on the Gov path
      return await remove(() => deleteScheduledQueryRule(alertId)) ?? NextResponse.json({ ok: true, backend: 'azure-monitor', deleted: alertId });
    } catch (e) {
      return monitorGate(e, monitorGateBodies) || NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: monitorStatus(e) });
    }
  }

  const gate = databricksConfigGate();
  if (gate) return NextResponse.json({ ok: false, gated: true, error: `Set ${gate.missing}.` }, { status: 200 });
  try {
    return await remove(() => trashDbxAlert(alertId)) ?? NextResponse.json({ ok: true, backend: 'databricks', deleted: alertId });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error)?.message || String(e) }, { status: 502 });
  }
});
