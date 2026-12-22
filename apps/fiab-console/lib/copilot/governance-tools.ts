/**
 * governance-tools - Copilot READ tools over the governance enrollment bindings
 * (governance-autopilot W7a): `governance_status`, `governance_coverage`,
 * `governance_scan_results`. They answer "what is enrolled, scanned, classified".
 *
 * READ ONLY. Nothing here writes a binding, calls Purview, or triggers a scan.
 *
 * SCOPE IS DERIVED, NEVER SUPPLIED. A count or list whose scope the caller picks
 * is an oracle, so:
 *  - the tenant partition key is the Entra `tid` of the ambient SESSION
 *    (`ambientAccessOptsFor`), never a tool argument; no tid -> refused (fail closed);
 *  - default `scope:'mine'` shows only what lives in workspaces the caller can
 *    access. A binding doc lists item ids across EVERY workspace of the tenant
 *    (types.ts `SessionTenantKey`), so each row is re-projected to the visible
 *    workspaces, and a source shared with a workspace the caller cannot see has
 *    its asset counts withheld (they would otherwise leak the other workspace);
 *  - `workspaceId` is an argument but is only ever INTERSECTED with what the
 *    caller can already access (a point read through the full resolver). An id
 *    the caller cannot access answers exactly like one that does not exist;
 *  - `scope:'tenant'` is tenant admins only (same `admin.workspaces` check as
 *    `governance_inventory`) and every tenant-scope call, including a refusal,
 *    writes one audit event carrying the caller oid.
 *
 * RATE LIMIT: 10 calls per minute per caller across the three tools (token
 * bucket, burst 10); the 11th inside the window is refused with `rate_limited`.
 * LOOM_RATE_LIMIT=off disables it, as for every route.
 *
 * W1's `inventory.ts` keeps its authorization helpers private and is not ours
 * to edit, so the tenant-scope check below mirrors it using the same exported
 * primitives (`checkCapability`, `ambientAccessOptsFor`).
 */

import type { LoomToolRegistry, ToolContext } from '@/lib/azure/copilot-orchestrator';
import type { SessionPayload } from '@/lib/auth/session';
import { checkCapability } from '@/lib/auth/feature-gate';
import {
  ambientAccessOptsFor,
  listAccessibleWorkspaces,
  resolveWorkspaceAccessByOid,
} from '@/lib/auth/workspace-access';
import { checkRate } from '@/lib/azure/rate-limiter';
import { emitAuditEvent } from '@/lib/admin/audit-stream';
import { defaultBindingStore, type BindingDocStore } from '@/lib/governance/enrollment/binding-store';
import type { BindingScan, GovernanceBinding } from '@/lib/governance/enrollment/types';
import { InvalidCursorError, clampPageSize, pagingHint, paginate } from '@/lib/governance/inventory-envelope';
import { listToolParameters } from '@/lib/governance/inventory-tool';

export const GOVERNANCE_STATUS_TOOL = 'governance_status';
export const GOVERNANCE_COVERAGE_TOOL = 'governance_coverage';
export const GOVERNANCE_SCAN_RESULTS_TOOL = 'governance_scan_results';

/** 10 calls in the window; the 11th is refused. */
export const RATE_BURST = 10;
export const RATE_WINDOW_SEC = 60;
const RATE_CLASS = 'copilot-governance-read';

type Scope = 'mine' | 'tenant';

interface Refusal {
  ok: false;
  error: string;
  remediation?: string;
  code?: string;
  retryAfter?: number;
}

interface ToolArgs {
  scope?: unknown;
  workspaceId?: unknown;
  cursor?: unknown;
  pageSize?: unknown;
  drift?: unknown;
  scanState?: unknown;
}

export interface GovernanceToolDeps {
  /** Test seam; production resolves the real `governance-bindings` container. */
  store?: BindingDocStore;
}

const str = (v: unknown): string | undefined => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
};

const MINE_NOTE =
  'Scope is the workspaces you can access. A source shared with a workspace you cannot access is listed with only ' +
  'your workspaces, and its asset counts are withheld. A tenant admin can pass scope:"tenant".';
const TENANT_NOTE = 'Scope is every binding in your Entra tenant.';

// ---------------------------------------------------------------- audit ----

function audit(
  ctx: ToolContext,
  tool: string,
  tid: string | undefined,
  outcome: 'success' | 'failure' | 'denied',
  detail: Record<string, unknown>,
  targetId: string,
): void {
  try {
    const claims = ctx.session.claims;
    emitAuditEvent(
      {
        actorOid: ctx.userOid,
        actorUpn: claims.upn || claims.email || ctx.userOid,
        action: `copilot.${tool}.tenant`,
        targetType: 'governance-binding',
        targetId,
        outcome,
        detail,
        tenantId: tid || '',
      },
      { webhook: false },
    );
  } catch (e) {
    // An audit failure must not turn a completed read into an error.
    console.warn('[governance-tools] audit emit failed:', (e as Error)?.message ?? e);
  }
}

// ------------------------------------------------------------ scope/authz --

async function authorizeTenantScope(ctx: ToolContext): Promise<{ ok: true } | Refusal> {
  const ambient = await ambientAccessOptsFor(ctx.userOid);
  const cap = await checkCapability(ctx.session as unknown as SessionPayload, 'admin.workspaces', 'Admin');
  if (!cap.allow && ambient.tenantAdmin !== true) {
    return {
      ok: false,
      code: 'admin_only',
      error:
        'forbidden - scope:"tenant" reads governance state for every workspace in the tenant and is available to ' +
        'tenant admins only. Nothing was read.',
      remediation: 'Omit scope (or pass scope:"mine") to see your workspaces, or ask a tenant admin to run this.',
    };
  }
  return { ok: true };
}

interface Visible {
  scope: Scope;
  tenantKey: string;
  /** null = the whole tenant (admin, no workspaceId); otherwise the allowed workspace ids. */
  workspaceIds: Set<string> | null;
  note: string;
}

async function resolveVisible(
  ctx: ToolContext,
  scope: Scope,
  workspaceId: string | undefined,
  tid: string,
): Promise<Visible> {
  const oid = ctx.userOid;
  const opts = await ambientAccessOptsFor(oid);
  if (workspaceId) {
    // One point read through the full resolver (owner, ACL, group, tid boundary).
    const access = await resolveWorkspaceAccessByOid(oid, workspaceId, scope === 'tenant' ? { ...opts, tenantAdmin: true } : opts);
    return {
      scope,
      tenantKey: tid,
      workspaceIds: new Set(access ? [access.workspace.id] : []),
      note: access ? (scope === 'tenant' ? TENANT_NOTE : MINE_NOTE) : 'No accessible workspace has that id (it does not exist, or you hold no role on it).',
    };
  }
  if (scope === 'tenant') return { scope, tenantKey: tid, workspaceIds: null, note: TENANT_NOTE };
  const list = await listAccessibleWorkspaces(oid, opts);
  return { scope, tenantKey: tid, workspaceIds: new Set(list.map((w) => w.id)), note: MINE_NOTE };
}

// -------------------------------------------------------------- projection --

interface ProjectedBinding {
  id: string;
  backingResourceId: string;
  backingKind: GovernanceBinding['backingKind'];
  workspaceIds: string[];
  /** Items that live in the visible workspaces only. */
  itemCount: number;
  /** True when the source is also used by a workspace the caller cannot see. */
  sharedBeyondScope: boolean;
  /** null = not measured, OR withheld (see fieldsWithheld). */
  registered: boolean | null;
  /** null only when withheld (see fieldsWithheld). */
  drift: GovernanceBinding['drift'] | null;
  /** Whole-binding fields hidden because the source spans a workspace the caller cannot see. */
  fieldsWithheld: string[];
  scans: BindingScan[];
  error?: { class: string; remediation: string; detail?: string };
}

function project(b: GovernanceBinding, v: Visible): ProjectedBinding | null {
  const all = new Set<string>([...b.workspaceIds, ...b.scanScopes.map((s) => s.workspaceId)]);
  const seen = v.workspaceIds === null ? [...all] : [...all].filter((w) => v.workspaceIds!.has(w));
  if (seen.length === 0) return null; // not in the caller's scope: not even its existence is shown
  const seenSet = new Set(seen);
  const itemIds = new Set<string>();
  for (const s of b.scanScopes) if (seenSet.has(s.workspaceId)) for (const id of s.itemIds) itemIds.add(id);
  const shared = seen.length < all.size;
  const withhold = shared && v.scope !== 'tenant';
  return {
    id: b.id,
    backingResourceId: b.backingResourceId,
    backingKind: b.backingKind,
    workspaceIds: seen.sort(),
    itemCount: itemIds.size,
    sharedBeyondScope: shared,
    // registered / drift / error describe the WHOLE binding and can reflect an out-of-scope
    // workspace, so a non-admin sees them only when every workspace on the source is theirs.
    registered: withhold ? null : b.observed.sourceExists,
    drift: withhold ? null : b.drift,
    fieldsWithheld: withhold ? ['registered', 'drift', 'error'] : [],
    scans: b.scans.map((s) => ({
      ...s,
      // Asset counts span every workspace on the source: withhold them when part of it is out of scope.
      lastRun: s.lastRun && shared ? { ...s.lastRun, discoveredAssets: undefined, classifiedAssets: undefined } : s.lastRun,
    })),
    ...(b.error && !withhold
      ? { error: { class: b.error.class, remediation: b.error.remediation, ...(v.scope === 'tenant' ? { detail: b.error.detail } : {}) } }
      : {}),
  };
}

// ------------------------------------------------------------- plumbing ----

async function run(
  ctx: ToolContext,
  tool: string,
  args: ToolArgs,
  deps: GovernanceToolDeps,
  build: (bindings: ProjectedBinding[], v: Visible) => { envelope: Record<string, unknown>; total: number; returned: number },
): Promise<unknown> {
  const rate = checkRate(ctx.userOid, RATE_CLASS, { ratePerSec: RATE_BURST / RATE_WINDOW_SEC, burst: RATE_BURST });
  if (!rate.ok) {
    return {
      ok: false,
      code: 'rate_limited',
      error: `Governance read tools allow ${RATE_BURST} calls per ${RATE_WINDOW_SEC}s; this call was not run.`,
      remediation: `Wait ${rate.retryAfter}s and retry, or answer from the pages already fetched.`,
      retryAfter: rate.retryAfter,
    } satisfies Refusal;
  }

  const rawScope = str(args.scope)?.toLowerCase();
  if (rawScope !== undefined && rawScope !== 'mine' && rawScope !== 'tenant') {
    return { ok: false, error: `scope must be "mine" or "tenant" (got ${JSON.stringify(rawScope)}).` };
  }
  const scope: Scope = rawScope === 'tenant' ? 'tenant' : 'mine';
  const workspaceId = str(args.workspaceId);
  const target = workspaceId ?? 'tenant';

  if (scope === 'tenant') {
    const auth = await authorizeTenantScope(ctx);
    if (!auth.ok) {
      const sessionTid = (ctx.session.claims as { tid?: string }).tid;
      audit(ctx, tool, sessionTid, 'denied', { scope, code: auth.code, workspaceId: workspaceId ?? null }, target);
      return auth;
    }
  }

  const tid = (await ambientAccessOptsFor(ctx.userOid)).callerTid;
  if (!tid) {
    if (scope === 'tenant') audit(ctx, tool, undefined, 'denied', { scope, code: 'tenant_unconfirmed' }, target);
    return {
      ok: false,
      code: 'tenant_unconfirmed',
      error:
        'This session carries no Entra tenant (tid) claim, so governance state cannot be limited to your tenant and ' +
        'Loom will not read it unscoped. Nothing was read.',
      remediation: 'Sign out and sign in again to mint a session that carries tid, then retry.',
    } satisfies Refusal;
  }

  try {
    const v = await resolveVisible(ctx, scope, workspaceId, tid);
    const store = deps.store ?? (await defaultBindingStore());
    const all = await store.listByTenant(v.tenantKey);
    const projected = all.map((b) => project(b, v)).filter((b): b is ProjectedBinding => b !== null);
    const built = build(projected, v);
    if (scope === 'tenant') {
      audit(ctx, tool, tid, 'success', { scope, workspaceId: workspaceId ?? null, total: built.total, returned: built.returned }, target);
    }
    return built.envelope;
  } catch (e) {
    if (scope === 'tenant') audit(ctx, tool, tid, 'failure', { scope, error: (e as Error)?.message ?? String(e) }, target);
    if (e instanceof InvalidCursorError) return { ok: false, error: e.message };
    // R7: say what happened, not a cause that was not established.
    return {
      ok: false,
      error: `Loom could not read governance state: ${(e as Error)?.message ?? String(e)}. Nothing was returned and this is NOT "nothing enrolled".`,
      remediation: 'Retry; if it persists, check /admin/readiness for the Cosmos DB (data plane) gate.',
    } satisfies Refusal;
  }
}

function pageOf<T>(rows: T[], keyOf: (r: T) => string, args: ToolArgs, tool: string) {
  const p = paginate(rows, keyOf, { cursor: str(args.cursor), pageSize: clampPageSize(args.pageSize) });
  return { p, hint: pagingHint(p, tool) };
}

const DRIFTS = ['none', 'missing-source', 'missing-scan', 'renamed', 'rbac', 'paused', 'scope', 'ruleset'] as const;
const SCAN_STATES = ['planned', 'created', 'running', 'scanned', 'failed'] as const;

const tick = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };

// ----------------------------------------------------------------- tools ---

export async function governanceStatusTool(ctx: ToolContext, args: ToolArgs, deps: GovernanceToolDeps = {}): Promise<unknown> {
  return run(ctx, GOVERNANCE_STATUS_TOOL, args, deps, (bs, v) => {
    const byDrift: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    const byScanState: Record<string, number> = {};
    let registered = 0;
    let unobserved = 0;
    let withheld = 0;
    let withScan = 0;
    let items = 0;
    for (const b of bs) {
      tick(byDrift, b.drift ?? 'withheld');
      tick(byKind, b.backingKind);
      if (b.fieldsWithheld.length) withheld += 1;
      else if (b.registered === true) registered += 1;
      else if (b.registered === null) unobserved += 1;
      if (b.scans.length) withScan += 1;
      for (const s of b.scans) tick(byScanState, s.state);
      items += b.itemCount;
    }
    return {
      total: bs.length,
      returned: bs.length,
      envelope: {
        ok: true,
        scope: v.scope,
        bindings: { total: bs.length, registered, notObserved: unobserved, withheld, withScan, withError: bs.filter((b) => b.error).length },
        itemsEnrolled: items,
        byDrift,
        byBackingKind: byKind,
        byScanState,
        scopeNote: v.note,
        hint: 'registered counts bindings whose source Purview reports as present; notObserved means Loom has not read Purview for them yet (not false). Use governance_coverage for rows and governance_scan_results for scan runs.',
      },
    };
  });
}

export async function governanceCoverageTool(ctx: ToolContext, args: ToolArgs, deps: GovernanceToolDeps = {}): Promise<unknown> {
  const drift = str(args.drift)?.toLowerCase();
  if (drift && !(DRIFTS as readonly string[]).includes(drift)) {
    return { ok: false, error: `drift must be one of ${DRIFTS.join(', ')} (got ${JSON.stringify(drift)}).` };
  }
  return run(ctx, GOVERNANCE_COVERAGE_TOOL, args, deps, (bs, v) => {
    const rows = bs
      .filter((b) => !drift || b.drift === drift)
      .map((b) => ({
        bindingId: b.id,
        backingResourceId: b.backingResourceId,
        backingKind: b.backingKind,
        workspaceIds: b.workspaceIds,
        itemCount: b.itemCount,
        sharedBeyondScope: b.sharedBeyondScope,
        registered: b.registered,
        scanned: b.scans.length === 0 ? false : b.scans.some((s) => s.state === 'scanned'),
        scanCount: b.scans.length,
        drift: b.drift,
        ...(b.fieldsWithheld.length ? { fieldsWithheld: b.fieldsWithheld } : {}),
        ...(b.error ? { error: b.error } : {}),
      }));
    const { p, hint } = pageOf(rows, (r) => r.bindingId, args, GOVERNANCE_COVERAGE_TOOL);
    return {
      total: p.total,
      returned: p.returned,
      envelope: {
        ok: true,
        scope: v.scope,
        bindings: p.rows,
        total: p.total,
        returned: p.returned,
        truncated: p.truncated,
        nextCursor: p.nextCursor,
        ...(hint ? { hint } : {}),
        scopeNote: v.note,
      },
    };
  });
}

export async function governanceScanResultsTool(ctx: ToolContext, args: ToolArgs, deps: GovernanceToolDeps = {}): Promise<unknown> {
  const state = str(args.scanState)?.toLowerCase();
  if (state && !(SCAN_STATES as readonly string[]).includes(state)) {
    return { ok: false, error: `scanState must be one of ${SCAN_STATES.join(', ')} (got ${JSON.stringify(state)}).` };
  }
  return run(ctx, GOVERNANCE_SCAN_RESULTS_TOOL, args, deps, (bs, v) => {
    const rows = bs.flatMap((b) =>
      b.scans
        .filter((s) => !state || s.state === state)
        .map((s) => ({
          key: `${b.id}|${s.scanName}`,
          bindingId: b.id,
          backingResourceId: b.backingResourceId,
          scanName: s.scanName,
          state: s.state,
          rulesetName: s.rulesetName ?? null,
          lastRun: s.lastRun ?? null,
          countsWithheld: b.sharedBeyondScope,
        })),
    );
    const { p, hint } = pageOf(rows, (r) => r.key, args, GOVERNANCE_SCAN_RESULTS_TOOL);
    return {
      total: p.total,
      returned: p.returned,
      envelope: {
        ok: true,
        scope: v.scope,
        scans: p.rows,
        total: p.total,
        returned: p.returned,
        truncated: p.truncated,
        nextCursor: p.nextCursor,
        ...(hint ? { hint } : {}),
        scopeNote: v.note,
      },
    };
  });
}

// ----------------------------------------------------------- registration --

export function registerGovernanceReadTools(r: LoomToolRegistry): void {
  r.register({
    name: GOVERNANCE_STATUS_TOOL,
    service: 'Loom',
    description:
      'Read-only governance summary for the workspaces you can access: how many sources are enrolled (bindings), how ' +
      'many Purview reports as registered, how many have scans, items enrolled, and counts by drift, backing kind and ' +
      'scan state. registered=null / notObserved means not yet measured, never false. A tenant admin may pass ' +
      'scope:"tenant" for the whole tenant (audited). Limited to 10 calls per minute.',
    whenToUse: 'Ask “what is enrolled in governance?”, “how healthy is Purview registration / scanning?”',
    parameters: governanceToolParameters({}, false),
    handler: async (a, ctx) => governanceStatusTool(ctx, a ?? {}),
  });
  r.register({
    name: GOVERNANCE_COVERAGE_TOOL,
    service: 'Loom',
    description:
      'Paginated read-only coverage: one row per enrolled source with its backing resource, your workspaces on it, item ' +
      'count, registered (Purview source present), scanned (a scan completed), and drift. Returns an envelope ' +
      '{bindings, total, returned, truncated, nextCursor}. If truncated is true MORE ROWS EXIST: call again with ' +
      'cursor=nextCursor and never report totals from a partial page. Optional drift filter. tenant scope is admin-only (audited).',
    whenToUse: 'Ask “which sources are enrolled / not scanned / drifted?”',
    parameters: governanceToolParameters({ drift: { type: 'string', enum: [...DRIFTS] } }),
    handler: async (a, ctx) => governanceCoverageTool(ctx, a ?? {}),
  });
  r.register({
    name: GOVERNANCE_SCAN_RESULTS_TOOL,
    service: 'Loom',
    description:
      'Paginated read-only scan results: one row per scan with its state (planned, created, running, scanned, failed), ' +
      'ruleset and last run (status, times, discoveredAssets, classifiedAssets). countsWithheld:true means the source is ' +
      'shared with a workspace outside your access, so asset counts are hidden. Envelope {scans, total, returned, ' +
      'truncated, nextCursor}: follow nextCursor until truncated is false. tenant scope is admin-only (audited).',
    whenToUse: 'Ask “what did the last scans find / classify?”, “which scans failed?”',
    parameters: governanceToolParameters({ scanState: { type: 'string', enum: [...SCAN_STATES] } }),
    handler: async (a, ctx) => governanceScanResultsTool(ctx, a ?? {}),
  });
}

function governanceToolParameters(extra: Record<string, unknown>, paged = true) {
  const base = listToolParameters(extra) as { properties: Record<string, unknown> } & Record<string, unknown>;
  if (paged) return base;
  const { cursor: _c, pageSize: _p, ...rest } = base.properties;
  return { ...base, properties: rest };
}
