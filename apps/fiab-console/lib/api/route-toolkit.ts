/**
 * WS-D1 — route-handler toolkit: higher-order wrappers that factor out the
 * session / owner / gate / error boilerplate every BFF route hand-rolls today.
 *
 * The idioms these capture (grounded in the real routes, not invented):
 *   - `const s = getSession(); if (!s) return 401`                → withSession
 *   - `… ; const item = await loadOwnedItem(id, type, s.claims.oid);
 *      if (!item) return 404`                                     → withWorkspaceOwner
 *   - `const g = xConfigGate(); if (g) return 503 not_configured` → withBackendGate
 *   - `… ; const gate = requireTenantAdmin(s); if (gate) return gate` → withTenantAdmin
 *   - `… ; const denied = await denyIfNoDlzAccess(s, pane);
 *      if (denied) return denied`                                  → withDlzAccess
 *   - `… ; const gate = await enforceCapability(s, cap, role);
 *      if (gate) return gate`                                      → withCapability
 *
 * They COMPOSE with — never replace — the response helpers in ./respond
 * (`apiOk` / `apiError` / `apiUnauthorized` / `apiNotFound` / `apiServerError` /
 * `apiHonestError`) and the gate envelope in ./gate-envelope. The wrapped
 * handler receives an augmented context carrying the already-resolved
 * `session` (and, for owner routes, the already-loaded `item`) so the body is
 * pure work — no repeated auth plumbing.
 *
 * Authorization is REAL (no-vaporware / no weakening): `withSession` runs the
 * exact cookie `getSession()`; `withWorkspaceOwner` runs the exact
 * `loadOwnedItem` owner/workspace-ACL check (write-scoped by default, read-role
 * opt-in) that the checker recognizes as a guard signal; `withBackendGate` runs
 * the registry `gateStatus` env-presence check. Adopting a wrapper leaves a
 * route's auth + responses byte-compatible.
 *
 * Server-only: imports the Cosmos-backed item-crud helpers — never import into a
 * client component.
 */
import type { NextRequest, NextResponse } from 'next/server';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { requireTenantAdmin, enforceCapability, type FeatureRole, type TenantAdminRefusal } from '@/lib/auth/feature-gate';
import { denyIfNoDlzAccess, type DlzPane } from '@/lib/auth/dlz-gate';
import { resolveApprovalAuthority, approvalAuthorityDenied } from '@/lib/access/approval-authority';
import { apiUnauthorized, apiNotFound, apiServerError } from './respond';
import { runWithUatRunTag, parseUatRunTag, UAT_RUN_HEADER } from '@/lib/azure/spark-run-marker';
import { recordHumanActivity } from '@/lib/estate/estate-activity';
import { backendGateResponse, type GateEnvelopeOpts } from './gate-envelope';

/** Next.js route context — `params` is a Promise in the app router. */
export interface RouteContext<P> {
  params: Promise<P>;
}

/** A raw Next.js route handler (what gets exported as GET/POST/…). */
export type RouteHandler<P> = (
  req: NextRequest,
  ctx: RouteContext<P>,
) => Promise<Response> | Response;

/** Context handed to a session-scoped handler — session + resolved params. */
export interface SessionContext<P> {
  session: SessionPayload;
  /** The awaited route params ({} for a no-param route). */
  params: P;
}

/** Context handed to an owner-scoped handler — adds the loaded, owned item. */
export interface OwnerContext<P> extends SessionContext<P> {
  item: WorkspaceItem;
}

export type SessionHandler<P> = (
  req: NextRequest,
  ctx: SessionContext<P>,
) => Promise<Response> | Response;

type OwnerHandler<P> = (
  req: NextRequest,
  ctx: OwnerContext<P>,
) => Promise<Response> | Response;

async function resolveParams<P>(ctx: RouteContext<P> | undefined): Promise<P> {
  if (ctx && ctx.params) return ctx.params;
  return {} as P;
}

/**
 * Require a signed-in session. Returns `apiUnauthorized()` (401 `{ ok:false,
 * error:'unauthenticated' }`) when there is none, otherwise invokes `handler`
 * with the resolved session + params. This is the base every other wrapper
 * composes on. An unexpected throw from `handler` is genericized through
 * `apiServerError` (safe 500 + server-side log) — the same try/catch → 500
 * discipline the hand-rolled routes use, so no stack trace / SQL leaks.
 */
export function withSession<P = Record<string, string>>(handler: SessionHandler<P>): RouteHandler<P> {
  return async (req, ctx) => {
    const session = getSession();
    if (!session) return apiUnauthorized();
    // Idle auto-pause signal (PRP-02 #4876): fire-and-forget, filtered inside the helper
    // (PAT / probes / state poll / SP route excluded). Changes no authorization decision
    // and no response; a failure here must never reach the request.
    try { recordHumanActivity(session, req.nextUrl?.pathname ?? ''); } catch { /* never throws into the request */ }
    try {
      const params = await resolveParams(ctx);
      // #5691: a tagged automated run stamps the Spark work this request starts.
      return await runWithUatRunTag(parseUatRunTag(req?.headers?.get?.(UAT_RUN_HEADER)), () => handler(req, { session, params }));
    } catch (e) {
      return apiServerError(e);
    }
  };
}

/** Options forwarded to `loadOwnedItem` (read-role opt-in for GET routes). */
export interface WorkspaceOwnerOpts {
  /** Admit shared read-only (Viewer/Contributor) roles — use on read-only GETs. */
  allowReadRoles?: boolean;
}

/**
 * Require a signed-in session AND owner/workspace-ACL access to the `[id]` item
 * of `itemType`. Runs the exact `loadOwnedItem(id, itemType, oid, opts)` check
 * (write-scoped by default; pass `{ allowReadRoles: true }` on a read-only GET),
 * returning `apiNotFound()` (404) when the caller can't reach the item — the
 * same 404-not-403 behaviour the hand-rolled routes use so an id can't be probed
 * for existence across tenants.
 *
 * Two call styles:
 *   withWorkspaceOwner('agent-flow', handler)
 *   withWorkspaceOwner('agent-flow', { allowReadRoles: true }, handler)
 */
export function withWorkspaceOwner<P extends { id: string } = { id: string }>(
  itemType: string,
  handler: OwnerHandler<P>,
): RouteHandler<P>;
export function withWorkspaceOwner<P extends { id: string } = { id: string }>(
  itemType: string,
  opts: WorkspaceOwnerOpts,
  handler: OwnerHandler<P>,
): RouteHandler<P>;
export function withWorkspaceOwner<P extends { id: string } = { id: string }>(
  itemType: string,
  optsOrHandler: WorkspaceOwnerOpts | OwnerHandler<P>,
  maybeHandler?: OwnerHandler<P>,
): RouteHandler<P> {
  const opts: WorkspaceOwnerOpts = typeof optsOrHandler === 'function' ? {} : optsOrHandler;
  const handler: OwnerHandler<P> = typeof optsOrHandler === 'function' ? optsOrHandler : maybeHandler!;
  return withSession<P>(async (req, sctx) => {
    const id = (sctx.params as { id?: string })?.id;
    if (!id) return apiNotFound();
    const item = await loadOwnedItem(id, itemType, sctx.session.claims.oid, {
      ...opts,
      // #2703 — hand the resolver the session it already has so the cross-tenant
      // tid boundary runs from claims rather than the ambient-cookie fallback.
      session: sctx.session,
    });
    if (!item) return apiNotFound();
    return handler(req, { ...sctx, item });
  });
}

/**
 * Require a signed-in session AND tenant-admin standing (P3). Composes on
 * `withSession` (401 first), then runs the exact `requireTenantAdmin(session)`
 * check from `@/lib/auth/feature-gate` — when it returns a response (the
 * canonical 403 `admin_only` envelope with its remediation text) that response
 * is returned unchanged, so adopting the wrapper leaves a route's authorization
 * + error bodies byte-compatible with the hand-rolled
 * `const gate = requireTenantAdmin(s); if (gate) return gate;` idiom.
 *
 * The handler receives the same `SessionContext` as `withSession`, so it nests
 * with `withBackendGate` exactly like the other wrappers:
 *
 *   export const PUT = withTenantAdmin(
 *     withBackendGate('svc-purview-uc', async (req, { session, params }) => { … }),
 *   );
 *
 * The optional `refusal` is passed straight to `requireTenantAdmin` to say, in
 * the 403 envelope, what THIS surface administers; omitted, the body is the
 * canonical one.
 */
export function withTenantAdmin<P = Record<string, string>>(
  handler: SessionHandler<P>,
  refusal?: TenantAdminRefusal,
): RouteHandler<P> {
  return withSession<P>((req, sctx) => {
    // No refusal → the one-argument call, exactly as before (callers and tests
    // pin `requireTenantAdmin(session)`). One call site, bound and returned, so
    // check-route-guards sees the result consumed.
    const args: [SessionPayload, TenantAdminRefusal?] = refusal ? [sctx.session, refusal] : [sctx.session];
    const gate = requireTenantAdmin(...args);
    if (gate) return gate;
    return handler(req, sctx);
  });
}

/**
 * Require a signed-in session AND Data-Landing-Zone pane access (P4: tenant
 * admin or domain admin of ≥1 domain). Composes on `withSession` (401 first),
 * then awaits the exact `denyIfNoDlzAccess(session, pane)` check from
 * `@/lib/auth/dlz-gate` — when it returns the canonical 403 response, that
 * response is returned unchanged (byte-compatible with the hand-rolled
 * `const denied = await denyIfNoDlzAccess(s, pane); if (denied) return denied;`
 * idiom).
 *
 * The handler receives the same `SessionContext`, so it nests with
 * `withBackendGate` the same way:
 *
 *   export const GET = withDlzAccess('cost',
 *     withBackendGate('svc-cost-management', async (req, { session }) => { … }),
 *   );
 */
export function withDlzAccess<P = Record<string, string>>(
  pane: DlzPane,
  handler: SessionHandler<P>,
): RouteHandler<P> {
  return withSession<P>(async (req, sctx) => {
    const denied = await denyIfNoDlzAccess(sctx.session, pane);
    if (denied) return denied;
    return handler(req, sctx);
  });
}

/**
 * Require a signed-in session AND a feature-permission capability (C22 /
 * #3088). Composes on `withSession` (401 first), then runs the exact
 * `enforceCapability(session, capabilityId, requiredRole)` check from
 * `@/lib/auth/feature-gate` — when it returns a response (the canonical 403
 * envelope with its two-way remediation text) that response is returned
 * unchanged, so adopting the wrapper leaves a route's authorization + error
 * bodies byte-compatible with the hand-rolled
 * `const gate = await enforceCapability(s, cap, role); if (gate) return gate;`
 * idiom.
 *
 * WHY THIS WRAPPER EXISTS, beyond tidiness. `enforceCapability` returns
 * `NextResponse | null`: the authorization is the CALLER's `if (gate) return
 * gate;`. Delete that one line and the route is open while the
 * `enforceCapability` call — and therefore the name every text-matching
 * checker searches for — stays in the file. Measured 2026-08-07 on
 * `app/api/setup/deploy/route.ts`: check-route-guards, check-route-toolkit and
 * check-credential-route-authz were all still green with the branch removed.
 *
 * This wrapper removes the returned value a caller can drop. The handler is an
 * ARGUMENT to the gate, so there is no way to keep the wrapper and skip the
 * check — deleting the wrapper deletes the call, which the checkers do see.
 *
 * (`scripts/ci/check-route-guards.mjs` also now fails any route that discards a
 * gate result, so the hand-rolled form stays safe. This is the shape to reach
 * for in NEW code.)
 *
 *   export const POST = withCapability('admin.deploy-dlz', 'Admin',
 *     async (req, { session, params }) => { … },
 *   );
 *
 * It nests with `withBackendGate` exactly like the other wrappers:
 *
 *   export const GET = withCapability('admin.env-config', 'Admin',
 *     withBackendGate('svc-cosmos', async (req, { session }) => { … }),
 *   );
 */
export function withCapability<P = Record<string, string>>(
  capabilityId: string,
  requiredRole: FeatureRole,
  handler: SessionHandler<P>,
): RouteHandler<P> {
  return withSession<P>(async (req, sctx) => {
    const gate = await enforceCapability(sctx.session, capabilityId, requiredRole);
    if (gate) return gate;
    return handler(req, sctx);
  });
}

/**
 * Require a signed-in session AND F16 access-approval authority. Composes on
 * `withSession` (401 first), then runs `resolveApprovalAuthority` — tenant
 * admin, `governance.access-approvals` capability holder, or a principal named
 * as an approver on an enabled approval policy — and short-circuits with the
 * honest 403 (reason + remediation, and `authority_indeterminate` when the
 * policy lookup itself failed) when none of those hold.
 *
 * WHY A WRAPPER RATHER THAN AN INLINE CHECK. The access-request inbox and
 * decision routes previously had NO authorization: the container's partition
 * key happened to be the caller's own `oid`, so a caller could only ever reach
 * their own documents. Fixing the partition key (so approvers can see requests
 * at all) removed that accident. Expressing the replacement as a wrapper makes
 * it structural — there is no `if (gate) return gate;` line to delete, which is
 * the exact failure shape check-route-guards.mjs exists to catch.
 *
 *   export const GET = withApprovalAuthority(async (req, { session }) => { … });
 *
 * NOTE: this grants the right to REVIEW the tenant's requests. It is not the
 * whole authorization story for acting on one — separation of duties
 * (`checkSelfApproval`) and per-stage named-approver enforcement
 * (`actorMayApprove`) need the loaded document, so the decision route runs them
 * after its point read.
 */
export function withApprovalAuthority<P = Record<string, string>>(
  handler: SessionHandler<P>,
): RouteHandler<P> {
  return withSession<P>(async (req, sctx) => {
    const authority = await resolveApprovalAuthority(sctx.session);
    if (!authority.allowed) return approvalAuthorityDenied(authority);
    return handler(req, sctx);
  });
}

/**
 * Gate a handler on a backend being configured. Evaluates the registry gate
 * `gateId` (the real env-presence check); when blocked it short-circuits with
 * the normalized 503 gate envelope (./gate-envelope), otherwise it runs
 * `handler` unchanged.
 *
 * Generic over the context so it composes INSIDE `withSession` /
 * `withWorkspaceOwner` — session (401) is enforced first, then the gate (503),
 * so an unauthenticated caller never learns the deployment's config state:
 *
 *   export const POST = withSession(
 *     withBackendGate('svc-aisearch', async (req, { session }) => { … }),
 *   );
 */
export function withBackendGate<Ctx>(
  gateId: string,
  handler: (req: NextRequest, ctx: Ctx) => Promise<Response> | Response,
  opts?: GateEnvelopeOpts,
): (req: NextRequest, ctx: Ctx) => Promise<Response> | Response {
  return (req, ctx) => {
    const gated = backendGateResponse(gateId, opts);
    if (gated) return gated;
    return handler(req, ctx);
  };
}
