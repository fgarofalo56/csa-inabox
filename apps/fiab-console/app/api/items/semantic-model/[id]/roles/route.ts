/**
 * RLS + OLS role authoring for a semantic model — Azure-NATIVE by DEFAULT.
 *
 *   GET  /api/items/semantic-model/[id]/roles?workspaceId=…&catalog=…
 *        → { ok:true, backend, native, roles, deployed? }
 *        | { ok:false, gate } (501 — ONLY when no native SQL endpoint exists)
 *
 *   PUT  /api/items/semantic-model/[id]/roles
 *        body { roles: SecRole[] }
 *        → native: persist roles to item.state.model.securityRoles (SOURCE OF
 *          TRUTH) then compile + deploy a real Synapse SECURITY POLICY + inline
 *          TVF (or a Databricks UC ROW FILTER + COLUMN MASK).
 *        → xmla : createOrReplace the model's role set via XMLA TMSL (opt-in).
 *
 *   POST /api/items/semantic-model/[id]/roles?action=test
 *        body { roleName, effectiveUserName, daxQuery? }
 *        → native: impersonate the UPN and return the FILTERED rows (the receipt).
 *        → xmla : test-as-role DAX probe (EffectiveUserName + Roles).
 *
 * ── NO-FABRIC-DEPENDENCY (.claude/rules/no-fabric-dependency.md) ──────────────
 * The Security tab used to hard-gate on an Analysis-Services / Power BI XMLA
 * engine (`aasConfigGate()` → 501) — so on the canonical Loom-native
 * warehouse/lakehouse semantic model it was DEAD by default. That was a
 * no-Fabric VIOLATION. Fixed here: the DEFAULT backend is the Azure-native SQL
 * engine —
 *   • Synapse dedicated SQL pool → CREATE SECURITY POLICY + inline schemabinding
 *     TVF keyed on the calling principal (RLS) + column/table DENY (OLS / CLS).
 *   • Databricks Unity Catalog   → CREATE FUNCTION + SET ROW FILTER + SET MASK.
 * AAS / Power BI XMLA is an OPT-IN alternative (`LOOM_SEMANTIC_RLS_BACKEND=xmla`,
 * or `auto` when ONLY an AAS/PBI engine is present). The honest config-gate is
 * returned ONLY when there is NO native SQL endpoint at all, and it names the
 * Azure env vars (LOOM_SYNAPSE_DEDICATED_POOL / LOOM_DATABRICKS_HOSTNAME)
 * — never a Fabric / Power BI workspace as the default.
 *
 * The `SemanticModelSecurityTab` editor needs NO change: it already renders the
 * roles grid + per-role DAX filter + OLS matrix + test-as-role, and only shows a
 * gate when GET returns `{gate}`. The native branch returns `{roles, backend,
 * native:true}` so the existing UI lights up unchanged.
 *
 * ── QUERY-PATH CONSUMER CONTRACT (Synapse) ───────────────────────────────────
 * The compiled FILTER PREDICATE compares the row's key column to
 *   COALESCE(CAST(SESSION_CONTEXT(N'loom_user') AS sysname), USER_NAME())
 * with an `OR IS_MEMBER('db_owner') = 1` admin bypass. The Loom service identity
 * is db_owner, so to enforce RLS for the *signed-in* user the `/query` route MUST
 * run `EXEC sp_set_session_context N'loom_user', N'<signed-in UPN>'` on the
 * connection before each user query. (This route's test-as-role inlines the test
 * UPN directly so the receipt is faithful even though the service is db_owner.)
 *
 * Per no-vaporware.md: a real SECURITY POLICY / ROW FILTER is deployed via the
 * shared AAD-token SQL pool; the Cosmos write is the source of truth and survives
 * a deploy failure (surfaced honestly in `steps`).
 *
 * NOTE: the DAX→SQL compiler now lives in the shared `@/lib/azure/rls-compiler`
 * module (imported below); this route consumes `compileSynapse`/`compileDatabricks`
 * + the DAX→predicate helpers from there. It emits the SAME DDL shapes the Synapse
 * permissions client proves out (createRlsPolicy) and runs each batch through
 * `executeQuery` / `executeStatement`.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  getRoles,
  setRoles,
  testAsRole,
  aasConfigGate,
  validateRlsDax,
  AasError,
  type AasRole,
  type AasRoleTablePermission,
} from '@/lib/azure/aas-roles';
import { dedicatedTarget, executeQuery as synapseExecute, type QueryResult } from '@/lib/azure/synapse-sql-client';
import { listRlsPolicies, sqlBracket, sqlString } from '@/lib/azure/synapse-permissions-client';
import { executeStatement, databricksConfigGate } from '@/lib/azure/databricks-client';
import {
  resolveWarehouseIdOrThrow,
  withResolvedWarehouse,
  WarehouseResolutionError,
  warehouseErrorBody,
  warehouseErrorStatus,
} from '@/lib/azure/databricks-sql-warehouse';
import { loadOwnedItem, updateOwnedItem } from '../../../_lib/item-crud';
import { cosmosIdFromLoomId } from '../../../_lib/pbi-content-fallback';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  compileSynapse,
  compileDatabricks,
  daxFilterToTSqlInline,
  daxFilterToDatabricksSql,
  splitSchemaTable,
  bq,
  RowFilterError,
  rowFilterProblem,
  DEFAULT_IDENTITY_TSQL,
  type RlsEngine,
  type SecurityRoleDef,
  type MetaPerm,
} from '@/lib/azure/rls-compiler';
import { withSession } from '@/lib/api/route-toolkit';
import { denyTables } from '@/lib/api/databricks-access';
import { denyPoolSql, mayRunPoolSql } from '@/lib/api/shared-pool-access';
import { denyUnlessTenantAdmin } from '@/lib/api/scale-role';
import type { SessionPayload } from '@/lib/auth/session';
import { isGovCloud } from '@/lib/azure/cloud-boundary';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'semantic-model';
const NAME_RE = /^[\w\-\s.]{1,128}$/;

function catalogFrom(req: NextRequest, id: string): string {
  return req.nextUrl.searchParams.get('catalog') || id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Persisted native role shape (SOURCE OF TRUTH for the compiler). The SHARED
// CONTRACT — `MetaPerm`, `SecurityColumnPermission`, `SecurityTablePermission`,
// `SecurityRoleDef`, `RlsEngine` — now lives in `@/lib/azure/rls-compiler` and is
// imported above. Roles are persisted Azure-native onto the owned Cosmos item under
// `item.state.model.securityRoles` — NO Fabric / Power BI / AAS workspace required.
// ─────────────────────────────────────────────────────────────────────────────

type RlsBackendKind = 'synapse' | 'databricks' | 'xmla' | 'none';

/**
 * Resolve the RLS/OLS backend. `LOOM_SEMANTIC_RLS_BACKEND` ∈
 * auto|synapse|databricks|xmla (default `auto`):
 *   auto → synapse  if LOOM_SYNAPSE_DEDICATED_POOL (+ LOOM_SYNAPSE_WORKSPACE)
 *        → databricks if LOOM_DATABRICKS_SQL_WAREHOUSE_ID or a bound workspace (#3744),
 *                     and NOT in Azure Government (no Unity Catalog there)
 *        → xmla      if an AAS / Power BI XMLA engine is configured (opt-in)
 *        → none      (honest Azure-native gate)
 * The DEFAULT path NEVER resolves to the AAS/Fabric gate — only when there is no
 * native SQL endpoint at all.
 */
function resolveRlsBackend(): RlsBackendKind {
  const pref = (process.env.LOOM_SEMANTIC_RLS_BACKEND || 'auto').trim().toLowerCase();
  const hasSynapse = !!process.env.LOOM_SYNAPSE_DEDICATED_POOL && !!process.env.LOOM_SYNAPSE_WORKSPACE;
  // A bound Databricks workspace IS a Databricks SQL endpoint: the warehouse is
  // the env pin or the one the Console produces (#3744). Whether that warehouse
  // can actually be produced is answered when a statement runs, with the
  // classified cause — not guessed here.
  const hasDbx = !!process.env.LOOM_DATABRICKS_SQL_WAREHOUSE_ID || !databricksConfigGate();
  const hasXmla = aasConfigGate() === null;
  if (pref === 'synapse') return hasSynapse ? 'synapse' : 'none';
  if (pref === 'databricks') return hasDbx ? 'databricks' : 'none';
  if (pref === 'xmla') return hasXmla ? 'xmla' : 'none';
  // auto — Azure-native SQL endpoints win; XMLA is the last-resort opt-in.
  // The Databricks RLS deploy is a Unity Catalog ROW FILTER, and Unity Catalog
  // is not available in Azure Government — so `auto` never infers Databricks
  // there (an explicit LOOM_SEMANTIC_RLS_BACKEND=databricks is still honoured).
  if (hasSynapse) return 'synapse';
  if (hasDbx && !isGovCloud()) return 'databricks';
  if (hasXmla) return 'xmla';
  return 'none';
}

/** The honest Azure-native config gate (NEVER names Fabric/AAS as the default). */
function nativeGate(): { missing: string; detail: string } {
  return {
    missing: 'LOOM_SYNAPSE_DEDICATED_POOL',
    detail:
      'No Azure-native SQL endpoint is configured for row-/object-level security. ' +
      'Set LOOM_SYNAPSE_DEDICATED_POOL (with LOOM_SYNAPSE_WORKSPACE) to enforce ' +
      'RLS/OLS via a Synapse dedicated SQL pool SECURITY POLICY + inline TVF, or ' +
      'set LOOM_DATABRICKS_HOSTNAME (the Console then produces the SQL warehouse) to enforce it via a Unity Catalog ROW ' +
      'FILTER + COLUMN MASK. No Fabric / Power BI workspace is required. ' +
      '(Azure Analysis Services / Power BI XMLA is an OPT-IN alternative — set ' +
      'LOOM_SEMANTIC_RLS_BACKEND=xmla with LOOM_AAS_SERVER or ' +
      'LOOM_POWERBI_XMLA_ENDPOINT.)',
  };
}

function dbxCatalog(): string {
  return process.env.LOOM_DATABRICKS_CATALOG || process.env.LOOM_DATABRICKS_DEFAULT_CATALOG || 'main';
}
function dbxSchema(): string {
  return process.env.LOOM_DATABRICKS_SCHEMA || process.env.LOOM_DATABRICKS_DEFAULT_SCHEMA || 'default';
}

// ─────────────────────────────────────────────────────────────────────────────
// Editor (AasRole) ⇆ persisted (SecurityRoleDef) translation
//
// The editor speaks the AasRole shape (`tablePermissions[].name`,
// `members:[{memberName}]`, `modelPermission:'read'`). We persist + compile the
// contract's SecurityRoleDef (`table`, `members:string[]`). GET maps back so the
// UI lights up unchanged.
// ─────────────────────────────────────────────────────────────────────────────

function toSecurityRoleDef(r: AasRole): SecurityRoleDef {
  return {
    name: r.name,
    members: (r.members || []).map((m) => (m?.memberName || '').trim()).filter(Boolean),
    tablePermissions: (r.tablePermissions || []).map((tp) => ({
      table: tp.name,
      filterExpression: tp.filterExpression?.trim() || undefined,
      metadataPermission: tp.metadataPermission === 'none' ? 'none' : 'read',
      columnPermissions: (tp.columnPermissions || []).map((c) => ({
        name: c.name,
        metadataPermission: c.metadataPermission === 'none' ? 'none' : 'read',
      })),
    })),
    updatedAt: new Date().toISOString(),
  };
}

function toEditorRole(r: SecurityRoleDef): AasRole {
  return {
    name: r.name,
    modelPermission: 'read',
    members: (r.members || []).map((memberName) => ({ memberName })),
    tablePermissions: (r.tablePermissions || []).map<AasRoleTablePermission>((tp) => ({
      name: tp.table,
      filterExpression: tp.filterExpression || undefined,
      metadataPermission: tp.metadataPermission === 'none' ? 'none' : 'read',
      columnPermissions: (tp.columnPermissions || []).map((c) => ({
        name: c.name,
        metadataPermission: c.metadataPermission === 'none' ? 'none' : 'read',
      })),
    })),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Owned-item read / write of `item.state.model.securityRoles`
//
// We touch item-crud directly (rather than model-store.readModelState, which
// projects only relationships+measures and would drop securityRoles on read).
// The rest of `state` — including `state.model.relationships` / `.measures` — is
// preserved.
//
// #2649 — THE `loom:` BUNDLE-TEMPLATE ID. A bundle-installed model is listed
// under the SYNTHETIC id `loom:<cosmosItemId>` (`_lib/pbi-content-fallback.ts`),
// and the editor threads whatever the list route handed it straight into every
// sub-route. `loadOwnedItem` queries Cosmos `WHERE c.id = @id`, so the prefixed
// form matches NOTHING and the Azure-native branch 404'd on an item that is
// sitting right there — the last failure in the live click-walk:
//
//   404 GET /api/items/semantic-model/loom%3A9ebf823c-…/roles?workspaceId=…
//
// `cosmosIdFromLoomId` resolves it to the real Cosmos id (and is the IDENTITY
// for any other id, so a live Power BI dataset id still passes through
// untouched). Same treatment the sibling Loom-native sub-route `../synonyms`
// already applies to the same `[id]` segment.
//
// This is a SERVE, not a skip: unlike `/refreshes` — Power BI-only history a
// template genuinely cannot have — RLS/OLS roles ARE a Loom-native concept.
// They live in `item.state.model.securityRoles` on exactly this Cosmos item and
// compile to a Synapse SECURITY POLICY / Databricks ROW FILTER, so skipping
// would leave the Security tab dead for every bundle-installed model.
// ─────────────────────────────────────────────────────────────────────────────

async function readSecurityRoles(
  id: string,
  tenantId: string,
): Promise<{ item: WorkspaceItem | null; roles: SecurityRoleDef[] }> {
  const item = await loadOwnedItem(cosmosIdFromLoomId(id), ITEM_TYPE, tenantId);
  if (!item) return { item: null, roles: [] };
  const model = (item.state as Record<string, unknown> | undefined)?.model as
    | { securityRoles?: unknown }
    | undefined;
  const roles = Array.isArray(model?.securityRoles) ? (model!.securityRoles as SecurityRoleDef[]) : [];
  return { item, roles };
}

async function writeSecurityRoles(
  item: WorkspaceItem,
  tenantId: string,
  roles: SecurityRoleDef[],
): Promise<boolean> {
  const prevState = (item.state as Record<string, unknown>) || {};
  const prevModel = (prevState.model as Record<string, unknown>) || {};
  const nextState = { ...prevState, model: { ...prevModel, securityRoles: roles } };
  const updated = await updateOwnedItem(item.id, ITEM_TYPE, tenantId, { state: nextState });
  return !!updated;
}

// ═════════════════════════════════════════════════════════════════════════════
// RLS compiler MOVED to @/lib/azure/rls-compiler (imported above) — was inlined
// here. Same DAX→T-SQL/Databricks predicate + SECURITY POLICY/TVF/ROW FILTER/MASK
// DDL; byte-for-byte identical output. The route executes each emitted step below.
// ═════════════════════════════════════════════════════════════════════════════

/** Map a column-array QueryResult into row objects keyed by column name. */
function rowsToObjects(qr: { columns: string[]; rows: unknown[][] }): Array<Record<string, unknown>> {
  return (qr.rows || []).map((row) => {
    const o: Record<string, unknown> = {};
    (qr.columns || []).forEach((c, i) => {
      o[c] = row[i];
    });
    return o;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Validation (shared by native + xmla). Produces AasRole[]; the native branch
// then maps to SecurityRoleDef.
// ─────────────────────────────────────────────────────────────────────────────

function validateRoles(roles: unknown): { error: string } | { roles: AasRole[] } {
  if (!Array.isArray(roles)) return { error: 'roles must be an array' };
  const out: AasRole[] = [];
  const seen = new Set<string>();
  for (const r of roles as any[]) {
    const name = (r?.name || '').trim();
    if (!NAME_RE.test(name)) return { error: `Invalid role name: "${name}"` };
    if (seen.has(name.toLowerCase())) return { error: `Duplicate role name: "${name}"` };
    seen.add(name.toLowerCase());
    if (r.modelPermission && r.modelPermission !== 'read') {
      return { error: `Role "${name}": only modelPermission "read" is supported.` };
    }
    const tablePermissions: AasRoleTablePermission[] = [];
    for (const tp of (r.tablePermissions || []) as any[]) {
      const tname = (tp?.name || '').trim();
      if (!tname) continue;
      if (tp.filterExpression && tp.filterExpression.trim()) {
        const v = validateRlsDax(tp.filterExpression);
        if (!v.ok) return { error: `Role "${name}" table "${tname}": ${v.error}` };
      }
      const mp = tp.metadataPermission;
      if (mp && mp !== 'read' && mp !== 'none') {
        return { error: `Role "${name}" table "${tname}": metadataPermission must be read|none` };
      }
      const columnPermissions = ((tp.columnPermissions || []) as any[])
        .filter((c) => (c?.name || '').trim())
        .map((c) => {
          const cmp = c.metadataPermission;
          return {
            name: String(c.name).trim(),
            metadataPermission: (cmp === 'none' ? 'none' : 'read') as MetaPerm,
          };
        });
      tablePermissions.push({
        name: tname,
        filterExpression: tp.filterExpression?.trim() || undefined,
        metadataPermission: mp === 'none' ? 'none' : 'read',
        columnPermissions: columnPermissions.length ? columnPermissions : undefined,
      });
    }
    const members = ((r.members || []) as any[])
      .filter((m) => (m?.memberName || '').trim())
      .map((m) => ({ memberName: String(m.memberName).trim() }));
    out.push({ name, modelPermission: 'read', description: r.description?.trim() || undefined, tablePermissions, members });
  }
  return { roles: out };
}

/** The saved filters that Loom does not translate, each with its reason. */
const refusedFilters = (roles: SecurityRoleDef[]): Array<{ role: string; table: string; error: string }> =>
  roles.flatMap((r) => (r.tablePermissions || []).flatMap((tp) => {
    const error = tp.filterExpression?.trim() ? rowFilterProblem(tp.filterExpression) : null;
    return error ? [{ role: r.name, table: tp.table, error }] : [];
  }));

/** XMLA works with Loom's own identity on a database the caller names, so it is for tenant admins. */
function denyXmla(session: SessionPayload) {
  return denyUnlessTenantAdmin(
    session,
    'This deployment keeps semantic model roles in Analysis Services or Power BI, where only a tenant admin can change or test them from Loom.',
    'Ask a tenant admin to do this.',
  );
}

/** A refusal, or null when `session` may use each Databricks table a role names (lib/api/databricks-access). */
const denyRoleTables = (session: SessionPayload, tables: readonly string[], mode: 'read' | 'write') =>
  denyTables(session, tables.map((t) => [dbxCatalog(), dbxSchema(), splitSchemaTable(t).table.replace(/`/g, '')].join('.')), mode);

// ═════════════════════════════════════════════════════════════════════════════
// GET
// ═════════════════════════════════════════════════════════════════════════════

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const id = params.id;
  const backend = resolveRlsBackend();

  if (backend === 'none') {
    return NextResponse.json({ ok: false, gate: nativeGate() }, { status: 501 });
  }

  // ── opt-in XMLA (Azure Analysis Services / Power BI) ──────────────────────────
  if (backend === 'xmla') {
    const gate = aasConfigGate();
    if (gate) return NextResponse.json({ ok: false, gate }, { status: 501 });
    try {
      const roles = await getRoles(catalogFrom(req, id));
      return NextResponse.json({ ok: true, backend: 'xmla', native: false, roles });
    } catch (e: any) {
      const status = e instanceof AasError ? e.status : 502;
      return NextResponse.json({ ok: false, error: e?.message || String(e), status }, { status });
    }
  }

  // ── Azure-native (DEFAULT) ────────────────────────────────────────────────────
  const { item, roles } = await readSecurityRoles(id, session.claims.oid);
  if (!item) return NextResponse.json({ ok: false, error: 'Semantic model not found or not owned by you.' }, { status: 404 });

  let deployed: unknown = undefined;
  if (backend === 'synapse' && (await mayRunPoolSql(session))) {
    try {
      deployed = await listRlsPolicies(dedicatedTarget());
    } catch {
      /* best-effort — deployed list is informational, never blocks the tab. */
    }
  }
  const refused = refusedFilters(roles);
  return NextResponse.json({
    ok: true,
    backend,
    native: true,
    roles: roles.map(toEditorRole),
    ...(refused.length ? { refusedFilters: refused } : {}),
    ...(deployed !== undefined ? { deployed } : {}),
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PUT — persist (source of truth) then compile + deploy real DDL
// ═════════════════════════════════════════════════════════════════════════════

export const PUT = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const id = params.id;
  const backend = resolveRlsBackend();

  if (backend === 'none') {
    return NextResponse.json({ ok: false, gate: nativeGate() }, { status: 501 });
  }

  const body = (await req.json().catch(() => ({}))) as { roles?: unknown };
  const v = validateRoles(body.roles);
  if ('error' in v) return NextResponse.json({ ok: false, error: v.error }, { status: 400 });

  // ── opt-in XMLA (verbatim legacy behaviour) ──────────────────────────────────
  if (backend === 'xmla') {
    const gate = aasConfigGate();
    if (gate) return NextResponse.json({ ok: false, gate }, { status: 501 });
    const denied = denyXmla(session);
    if (denied) return denied;
    try {
      await setRoles(catalogFrom(req, id), v.roles);
      return NextResponse.json({ ok: true, backend: 'xmla', native: false, roleCount: v.roles.length });
    } catch (e: any) {
      const status = e instanceof AasError ? e.status : 502;
      return NextResponse.json({ ok: false, error: e?.message || String(e), status }, { status });
    }
  }

  // ── Azure-native: persist FIRST (survives a deploy failure), then deploy ──────
  const defs = v.roles.map(toSecurityRoleDef);
  // A role with a filter that is refused is not saved, and the deployed policy stays.
  const refused = refusedFilters(defs)[0];
  if (refused) {
    return NextResponse.json(
      { ok: false, code: 'row_filter_refused', error: `Role "${refused.role}" table "${refused.table}": ${refused.error} Nothing was saved.` },
      { status: 400 },
    );
  }
  const { item } = await readSecurityRoles(id, session.claims.oid);
  if (!item) return NextResponse.json({ ok: false, error: 'Semantic model not found or not owned by you.' }, { status: 404 });
  const persisted = await writeSecurityRoles(item, session.claims.oid, defs);
  if (!persisted) {
    return NextResponse.json({ ok: false, error: 'Failed to persist roles to the model.' }, { status: 500 });
  }

  // Compile + execute each DDL batch sequentially against the native engine.
  const engine: RlsEngine = backend === 'databricks' ? 'databricks' : 'synapse';
  const artifact =
    engine === 'databricks' ? compileDatabricks(defs, dbxCatalog(), dbxSchema()) : compileSynapse(defs, DEFAULT_IDENTITY_TSQL);

  const counts = { policies: 0, functions: 0, masks: 0, denies: 0 };
  const steps: string[] = [];
  const statements: string[] = [];
  let deployOk = true;

  const denied = engine === 'synapse'
    ? await denyPoolSql(session)
    : await denyRoleTables(session, defs.flatMap((d) => d.tablePermissions.map((tp) => tp.table)), 'write');
  // Roles ARE persisted above; only the deploy is refused.
  if (denied) return NextResponse.json({ ...(await denied.json()), persisted: true }, { status: denied.status });
  if (engine === 'databricks') {
    try {
      // Resolved up front for the classified response; each DDL step then runs
      // through withResolvedWarehouse (a deleted warehouse is re-resolved once, #4776).
      await resolveWarehouseIdOrThrow();
    } catch (e) {
      if (e instanceof WarehouseResolutionError) {
        // Roles ARE persisted above; only the deploy could not run.
        return NextResponse.json({ ...warehouseErrorBody(e), persisted: true }, { status: warehouseErrorStatus(e) });
      }
      throw e;
    }
  }
  for (const step of artifact.steps) {
    statements.push(step.sql);
    const head = step.sql.split('\n')[0].slice(0, 120);
    try {
      if (engine === 'synapse') {
        await synapseExecute(dedicatedTarget(), step.sql);
      } else {
        await withResolvedWarehouse((id) => executeStatement(id, step.sql, dbxCatalog(), dbxSchema()));
      }
      if (step.kind === 'policy' || step.kind === 'rowfilter') counts.policies++;
      else if (step.kind === 'function') counts.functions++;
      else if (step.kind === 'mask') counts.masks++;
      else if (step.kind === 'deny') counts.denies++;
      steps.push(`ok: ${step.kind} — ${head}`);
    } catch (e: any) {
      deployOk = false;
      steps.push(`FAILED: ${step.kind} — ${head} — ${e?.message || String(e)}`);
    }
  }

  return NextResponse.json({
    ok: true,
    backend,
    native: true,
    persisted: true,
    roleCount: defs.length,
    deployOk,
    deployed: counts,
    statements,
    steps,
    warnings: artifact.warnings,
    summary: artifact.summary,
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// POST ?action=test — impersonate a UPN and return the FILTERED rows (receipt)
// ═════════════════════════════════════════════════════════════════════════════

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const action = req.nextUrl.searchParams.get('action');
  if (action !== 'test') {
    return NextResponse.json({ ok: false, error: 'unsupported action (use ?action=test)' }, { status: 400 });
  }
  const id = params.id;
  const backend = resolveRlsBackend();

  if (backend === 'none') {
    return NextResponse.json({ ok: false, gate: nativeGate() }, { status: 501 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    roleName?: string;
    effectiveUserName?: string;
    daxQuery?: string;
  };
  const roleName = (body.roleName || '').trim();
  const effectiveUserName = (body.effectiveUserName || '').trim();
  if (!roleName) return NextResponse.json({ ok: false, error: 'roleName is required' }, { status: 400 });
  if (!effectiveUserName) {
    return NextResponse.json(
      { ok: false, error: 'effectiveUserName (a real Entra UPN to impersonate) is required' },
      { status: 400 },
    );
  }

  // ── opt-in XMLA test-as-role (verbatim legacy behaviour) ──────────────────────
  if (backend === 'xmla') {
    const gate = aasConfigGate();
    if (gate) return NextResponse.json({ ok: false, gate }, { status: 501 });
    const daxQuery = (body.daxQuery || '').trim();
    if (!daxQuery) return NextResponse.json({ ok: false, error: 'daxQuery is required' }, { status: 400 });
    const denied = denyXmla(session);
    if (denied) return denied;
    try {
      const rows = await testAsRole(catalogFrom(req, id), daxQuery, { effectiveUserName, roles: roleName });
      return NextResponse.json({ ok: true, backend: 'xmla', native: false, rows, rowCount: rows.length });
    } catch (e: any) {
      const status = e instanceof AasError ? e.status : 502;
      return NextResponse.json({ ok: false, error: e?.message || String(e), status }, { status });
    }
  }

  // ── Azure-native test-as-role ─────────────────────────────────────────────────
  const { item, roles } = await readSecurityRoles(id, session.claims.oid);
  if (!item) return NextResponse.json({ ok: false, error: 'Semantic model not found or not owned by you.' }, { status: 404 });
  const role = roles.find((r) => r.name.toLowerCase() === roleName.toLowerCase());
  if (!role) {
    return NextResponse.json(
      { ok: false, error: `Role "${roleName}" is not saved on this model. Save roles before testing.` },
      { status: 400 },
    );
  }
  const filtered = (role.tablePermissions || []).find((tp) => tp.filterExpression && tp.filterExpression.trim());
  if (!filtered || !filtered.filterExpression) {
    return NextResponse.json({
      ok: true,
      backend,
      native: true,
      rows: [],
      rowCount: 0,
      note: `Role "${roleName}" has no row-level filter; all rows are visible to its members.`,
    });
  }
  const { schema, table } = splitSchemaTable(filtered.table);
  const denied = backend === 'synapse' ? await denyPoolSql(session) : await denyRoleTables(session, [filtered.table], 'read');
  if (denied) return denied;

  try {
    if (backend === 'synapse') {
      const tr = daxFilterToTSqlInline(filtered.filterExpression, effectiveUserName);
      const tableFq = `${sqlBracket(schema)}.${sqlBracket(table)}`;
      // Set the documented session-context token (parity with the /query path),
      // then return the rows the FILTER PREDICATE would expose to this UPN. The
      // predicate is inlined with the test identity so the receipt is faithful
      // even though the service identity is db_owner (which would otherwise
      // bypass the policy via IS_MEMBER('db_owner')).
      const batch =
        `EXEC sp_set_session_context @key = N'loom_user', @value = ${sqlString(effectiveUserName)};\n` +
        `SELECT TOP 100 * FROM ${tableFq} AS t WHERE (${tr.sql});`;
      const qr: QueryResult = await synapseExecute(dedicatedTarget(), batch);
      const objs = rowsToObjects(qr);
      return NextResponse.json({
        ok: true,
        backend,
        native: true,
        impersonated: effectiveUserName,
        table: `${schema}.${table}`,
        rows: objs,
        rowCount: objs.length,
        ...(tr.warnings.length ? { warnings: tr.warnings } : {}),
      });
    }
    // databricks
    // The test UPN stands for the current user, as a literal, for a faithful receipt.
    const tr = daxFilterToDatabricksSql(filtered.filterExpression, effectiveUserName);
    const tableFq = `${bq(dbxCatalog())}.${bq(dbxSchema())}.${bq(table)}`;
    const stmt = `SELECT * FROM ${tableFq} WHERE (${tr.sql}) LIMIT 100;`;
    const qr = await withResolvedWarehouse((id) => executeStatement(id, stmt, dbxCatalog(), dbxSchema()));
    const objs = rowsToObjects(qr);
    return NextResponse.json({
      ok: true,
      backend,
      native: true,
      impersonated: effectiveUserName,
      table: `${dbxCatalog()}.${dbxSchema()}.${table}`,
      rows: objs,
      rowCount: objs.length,
      ...(tr.warnings.length ? { warnings: tr.warnings } : {}),
    });
  } catch (e: any) {
    if (e instanceof WarehouseResolutionError) {
      return NextResponse.json(warehouseErrorBody(e), { status: warehouseErrorStatus(e) });
    }
    if (e instanceof RowFilterError) return NextResponse.json({ ok: false, code: 'row_filter_refused', error: e.message }, { status: 400 });
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
