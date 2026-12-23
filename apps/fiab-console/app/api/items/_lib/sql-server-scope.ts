/**
 * GHSA-v8r7-c2p5-mjf2 — ITEM-SCOPED + SUBSCRIPTION-PINNED server binding for the
 * `items/<type>/[id]/**` routes that reach Azure SQL and PostgreSQL Flexible
 * Server as the Console managed identity.
 *
 * THE HOLE THIS CLOSES. Nineteen routes took a full ARM resource id, or a bare
 * server name, from the REQUEST BODY and used it verbatim against ARM or a
 * database data plane as the Console UAMI. No ownership check, no subscription
 * pin, no allowlist; `getSession()` was the whole authorization. Unlike the ADX
 * family (GHSA-v2g8-gp3r-rg4r), which is bounded by one shared Kusto cluster,
 * these follow the UAMI's ARM permissions into ANY subscription — and under
 * brownfield adopt-existing (`deploy-integrity.md` R5) that includes the
 * customer's PRE-EXISTING servers, outside Loom's own estate.
 *
 * WHY NO CONTROL SAW IT. `scripts/ci/check-route-guards.mjs` CHECK 3 falsifies a
 * shared-backend allowlist entry only for handlers that CONSUME `[id]`. These
 * handlers never touched it — `azure-sql-database/[id]/scale` is `POST(req)`
 * with no `ctx` parameter at all, so the route id is not merely ignored, it is
 * not accepted. CHECK 3 therefore reported zero, and always had. A premise test
 * that requires the handler to look at the thing cannot see a handler that
 * refuses to look at it.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THE THREE LAYERS. Each is necessary; none is sufficient.
 *
 *   LAYER 1 — AUTHORIZE THE CALLER against the route item. {@link withBoundSqlServer}
 *     composes on `withWorkspaceOwner`, the canonical `loadOwnedItem` owner /
 *     workspace-ACL check. Write handlers stay write-scoped; only read-only GETs
 *     may pass `allowReadRoles`.
 *
 *   LAYER 2 — BIND THE SERVER TO THE ITEM. The target is resolved from
 *     `state.connection` — the exact shape `POST /connect` persists and the
 *     shape `_bound-connection.ts` already reads for `/query` and `/copilot`
 *     (#2723). The request body is NEVER used to CHOOSE the target; a body that
 *     names a different server or database is REJECTED (403). Silently
 *     substituting the bound server for the one the operator typed would scale,
 *     restore, or grant on a different resource than the one they named, which
 *     is worse than refusing.
 *
 *   LAYER 3 — ADMIT THE BINDING AGAINST THE GOVERNED SUBSCRIPTION SCOPE.
 *     {@link admitGovernedServer} refuses any ARM id whose subscription is not in
 *     `loomSubscriptionScope()` (the env-derived set of subscriptions the Loom
 *     deployment spans) or whose provider/type is not the one this route's
 *     backend speaks.
 *
 * WHY LAYER 3 IS THE LOAD-BEARING ONE, and layers 1+2 alone would NOT have
 * fixed this. The binding is CALLER-WRITABLE, by design and by accident:
 *
 *   - `POST /api/items/azure-sql-database/[id]/connect` — the editor's server
 *     picker. Caller-supplied `server` by definition; that is the feature.
 *   - `POST /api/items/azure-sql-database` — `createOwnedItem` accepts an
 *     arbitrary `state` object on create.
 *   - `PATCH /api/items/[type]/[id]` — replaces `state` WHOLESALE with arbitrary
 *     body JSON, no field-level validation (that route line is also the
 *     mechanism behind #3611).
 *
 * So "resolve it from item state" moves the caller's input one hop; it does
 * not remove it. This is the precise lesson GHSA-v2g8-gp3r-rg4r recorded, where
 * an auto-bind walked a caller-supplied name into the very scope the fix read
 * from. A scope-narrowing fix is only as strong as the write path into the
 * scope — and here every write path into the binding is open to the item's own
 * owner, because picking your server IS the product.
 *
 * The only coordinate in this system that a caller cannot write is the
 * deployment's own subscription set, which comes from environment variables the
 * bicep deploy emits. That is what Layer 3 pins to, and it is why Layer 3 —
 * not Layer 2 — is what actually closes the cross-subscription class.
 *
 * KNOWN RESIDUAL, recorded rather than implied fixed. After this change a caller
 * can still point their OWN item at any server INSIDE the governed
 * subscription(s) — including a brownfield-adopted customer server that happens
 * to live there — and drive these routes at it. That is a large narrowing (the
 * whole cross-subscription reach is gone, and a bare name was already pinned to
 * `LOOM_SUBSCRIPTION_ID` by the clients' own `listServers()` lookup) but it is
 * NOT zero. Closing it needs a per-workspace registry of adopted servers whose
 * write path is NOT the item document — i.e. #3611's remit plus a brownfield
 * adoption record — and is deliberately not attempted here.
 */
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { withSession, type RouteHandler } from '@/lib/api/route-toolkit';
import { apiError, apiNotFound } from '@/lib/api/respond';
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { sqlAuthorizedSubscriptions } from '@/lib/azure/loom-subscriptions';
import { isPlatformPostgres, PLATFORM_SERVER_REFUSAL } from '@/lib/azure/postgres-host-policy';
import { refuseItemSqlTarget } from '@/lib/azure/sql-connection-record';
import { denyItemSqlTarget } from '@/lib/api/sql-refusal';
import { verifyRecordedPostgresServer } from '@/lib/azure/postgres-connection-record';

export { sqlAuthorizedSubscriptions };

/**
 * Every item-type slug whose editor calls a route under
 * `/api/items/azure-sql-database/[id]/**` or
 * `/api/items/postgres-flexible-server/[id]/**`. Resolution tries each in turn,
 * so an item of ANY of them reaches its handler instead of 404ing.
 *
 * ── THIS LIST HAS BEEN WRONG THREE TIMES, EACH TIME BY BEING HAND-WRITTEN ──
 *
 * #3623 shipped it as `['azure-sql-database']`. Review widened it to three
 * (`postgres-flexible-server` and `sql-database` also mount
 * `UnifiedSqlDatabaseEditor`). Both were transcriptions of what someone had
 * recently read in `lib/editors/registry.ts`, and both were short: the registry
 * maps SIX slugs onto the two SQL editor modules, and `azure-sql-server`,
 * `azure-sql-managed-instance` and `sql-server-2025-vector-index` all issue
 * requests to these routes with their OWN slug's item id. A fourth hand-edit
 * would have been wrong a fourth time.
 *
 * So the list is now DERIVED, and the derivation is enforced by a build-time
 * control: `_lib/__tests__/sql-editor-item-types.control.test.ts` parses
 * `lib/editors/registry.ts`, walks each registered editor module's relative
 * import closure inside `lib/editors/`, and asserts that the set of slugs whose
 * closure fetches one of these route families is EXACTLY this array. Add a slug
 * to the registry, or teach an existing editor to call one of these routes, and
 * that test goes red naming the missing slug.
 *
 * A RUNTIME import of the registry was considered and rejected: `registry.ts` is
 * `'use client'` and pulls `next/dynamic` + React + the loading skeleton, so
 * importing it from a route helper inverts the app/lib layering and drags a
 * client module into every one of these server bundles. The build-time control
 * gets the same guarantee without that.
 *
 * ── WHY A SUPERSET IS SAFE, and an omission is not ──
 *
 * The item TYPE is not an authorization boundary here, and it is worth stating
 * plainly so nobody reads this list as one. Authorization is (1) `loadOwnedItem`'s
 * owner / workspace-ACL check, run independently per candidate — a foreign item
 * resolves for NONE of them, so trying six types cannot widen access any more
 * than trying one; and (2) {@link admitGovernedServer}'s subscription pin, which
 * is what actually bounds what a binding may name. A caller who owns an item can
 * already write any `state.connection` they like onto it via `PATCH
 * /api/items/[type]/[id]` (see this module's header), whatever its type — so
 * listing one more type grants nothing that listing `azure-sql-database` did not.
 *
 * The asymmetry is therefore total: a slug listed in error is inert, a slug
 * MISSING 404s a working button. When in doubt, list it.
 *
 * Ordered hottest-first — resolution stops at the first hit, and each miss is a
 * Cosmos round-trip.
 */
export const SQL_EDITOR_ITEM_TYPES = [
  // UnifiedSqlDatabaseEditor — the common path.
  'azure-sql-database',
  'postgres-flexible-server',
  'sql-database',
  // azure-sql-editors.tsx — AzureSqlServerEditor (firewall / Entra admin on the
  // server scope), SqlManagedInstanceEditor and SqlServer2025VectorIndexEditor
  // (both reuse the azure-sql-database /query path).
  'azure-sql-server',
  'azure-sql-managed-instance',
  'sql-server-2025-vector-index',
] as const;


/**
 * A server reference that has been RESOLVED FROM AN ITEM and ADMITTED by
 * {@link admitGovernedServer} — never a raw request value.
 *
 * WHY A BRAND, and exactly how little it buys. Measured on the ADX equivalent
 * (`_lib/adx-item-scope.ts`): every coordinate-rebinding mutation compiled clean
 * at `tsc` exit 0, because the scoped value and the raw body value are both
 * plain `string`. Branding catches the ANNOTATED re-point
 * (`const s: ScopedSqlServer = body.server` → exit 2) and NOT the unannotated
 * rewrite (`const s = body.server` → exit 0, inferred as `string`). Both
 * mutations are semantically identical, so the brand DOES NOT close the class.
 * The route tests are the control that actually holds; this is written down so
 * nobody reads the brand as licence to stop writing them.
 */
export type ScopedSqlServer = string & { readonly __sqlScoped: unique symbol };

/** The single trusted construction point for {@link ScopedSqlServer}. */
function scoped(name: string): ScopedSqlServer {
  return name as ScopedSqlServer;
}

/**
 * Which ARM provider/type a route's backend speaks. Fixed per route by the code
 * that calls the wrapper — never derived from the item or the request, so a
 * caller cannot point a `Microsoft.Sql/servers` route at another resource type.
 */
export type SqlProviderKind = 'sql' | 'postgres';

const PROVIDER_PATH: Record<SqlProviderKind, string> = {
  sql: 'microsoft.sql/servers',
  postgres: 'microsoft.dbforpostgresql/flexibleservers',
};

const PROVIDER_LABEL: Record<SqlProviderKind, string> = {
  sql: 'Microsoft.Sql/servers',
  postgres: 'Microsoft.DBforPostgreSQL/flexibleServers',
};

/**
 * Azure logical-server / flexible-server names: 1–63 chars, alphanumerics and
 * hyphens, no leading or trailing hyphen. Deliberately strict — the value is
 * interpolated into ARM paths by the clients, and anything with a `/`, `?`, `#`,
 * `..`, or whitespace is refused rather than escaped.
 */
const SERVER_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** `/subscriptions/<sub>/resourceGroups/<rg>/providers/<ns>/<type>/<name>` */
const SERVER_ARM_ID_RE =
  /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/([^/]+\/[^/]+)\/([^/]+)$/i;

/** A refusal carrying the HTTP shape the route should return. */
export interface ScopeRefusal {
  ok: false;
  status: number;
  code: string;
  error: string;
}

export type AdmittedServer = { ok: true; server: ScopedSqlServer } | ScopeRefusal;

function refuse(status: number, code: string, error: string): ScopeRefusal {
  return { ok: false, status, code, error };
}

/**
 * Admit a server reference against the AUTHORIZED SUBSCRIPTION SET.
 *
 * Accepts two forms, and only two:
 *
 *   1. A FULL ARM ID. Must be well-formed, must name `provider`'s exact
 *      namespace/type, and its subscription must appear in
 *      {@link sqlAuthorizedSubscriptions}. This is the form the advisory turns
 *      on: the clients all branch `ref.startsWith('/') ? ref : <compose from
 *      LOOM_SUBSCRIPTION_ID>`, so an ARM id skipped the subscription pin
 *      entirely and reached any subscription the UAMI held a role in.
 *
 *   2. A BARE SERVER NAME, or an FQDN whose first DNS label is taken.
 *
 *      The bare-name case is pinned TIGHTER than this function's own set, and
 *      that is worth stating because it is a real part of the guarantee:
 *      `azure-sql-client.defaultServerScope` and
 *      `postgres-flex-client.resolveScope` resolve a bare name by listing
 *      servers in `LOOM_SUBSCRIPTION_ID` ONLY — not the DLZ subscription, not
 *      any extra. So a bare binding cannot address a second subscription at all.
 *
 *      REDUCING AN FQDN TO ITS FIRST LABEL IS LOAD-BEARING, not cosmetic. The
 *      TDS path composes `server.includes('.') ? server : <name>.<suffix>`
 *      (`azure-sql-client.ts` getPool / :600 / :662) and then presents an Entra
 *      ACCESS TOKEN for the SQL scope to whatever host that yields. A binding of
 *      `other.example.com` would therefore egress a live credential. Taking
 *      the first label means a bound value can only ever name a HOST IN THE
 *      SQL SUFFIX for this cloud — which is why the routes in this module are
 *      immune to that path even though the shared TDS client is not.
 *
 *      MANAGED INSTANCE IS THE KNOWN CASUALTY of that reduction, recorded here
 *      because this is the function that causes it and the function that would
 *      have to change. An Azure SQL Managed Instance host is ZONE-QUALIFIED —
 *      `<instance>.<dnsZone>.<sqlHostSuffix()>`, one label deeper than a logical
 *      server — so reducing it to the first label yields `<instance>`, and
 *      `getPool` then composes `<instance>.<sqlHostSuffix()>`: a DIFFERENT host
 *      from the one the operator selected, and usually one that does not exist.
 *      (Stated against `sqlHostSuffix()` rather than a literal on purpose — the
 *      suffix differs per boundary, so this defect is identical in Gov and the
 *      prose must not teach the Commercial one. See `cloud-parity.md`.)
 *
 *      So `SqlManagedInstanceEditor` is deliberately NOT auto-bound (see the
 *      comment on its `run`): binding it would turn a dead button into one that
 *      silently addresses the wrong server, which is strictly worse than the
 *      honest 409 `no_bound_connection` it returns today. Anyone "fixing" that
 *      editor by adding a binding must fix THIS function first.
 *
 *      The real fix is to carry the zone label through admission — either an
 *      MI-aware branch here that keeps the first TWO labels when the remainder
 *      matches the cloud's SQL suffix, or a distinct
 *      `Microsoft.Sql/managedInstances` {@link SqlProviderKind}. Both change a
 *      security-critical admission rule and neither is attempted here.
 *
 * FAILS CLOSED when the authorized set is empty: with no set there is nothing to
 * admit against, so an ARM id is refused rather than allowed. A bare name in
 * that state still fails downstream in the client with its existing
 * `LOOM_SUBSCRIPTION_ID not set` error.
 */
export function admitGovernedServer(ref: unknown, provider: SqlProviderKind): AdmittedServer {
  const raw = typeof ref === 'string' ? ref.trim() : '';
  if (!raw) {
    return refuse(409, 'no_bound_connection', 'This item has no bound server.');
  }

  if (raw.startsWith('/')) {
    const m = SERVER_ARM_ID_RE.exec(raw);
    if (!m) {
      return refuse(
        400,
        'malformed_server_id',
        'The bound server is not a well-formed Azure resource id.',
      );
    }
    const [, sub, group, providerPath, name] = m;
    if (providerPath.toLowerCase() !== PROVIDER_PATH[provider]) {
      return refuse(
        403,
        'server_type_mismatch',
        `This surface addresses ${PROVIDER_LABEL[provider]} resources; the bound server names a different resource type.`,
      );
    }
    if (!SERVER_NAME_RE.test(name)) {
      return refuse(400, 'malformed_server_id', 'The bound server name is not a valid Azure server name.');
    }
    // The id goes into an ARM path as it is, so its resource group is held to
    // Azure's rule too.
    if (provider === 'postgres' && !/^(?!\.{1,2}$)[\w.()-]{1,90}$/.test(group)) {
      return refuse(400, 'malformed_server_id', 'The bound server is not a well-formed Azure resource id.');
    }
    const governed = sqlAuthorizedSubscriptions();
    if (!governed.length) {
      return refuse(
        403,
        'server_not_governed',
        'This deployment declares no governed subscription (LOOM_SUBSCRIPTION_ID is unset), so a fully-qualified server id cannot be authorized.',
      );
    }
    if (!governed.some((s) => s.toLowerCase() === sub.toLowerCase())) {
      return refuse(
        403,
        'server_not_governed',
        'The bound server is in a subscription this Loom deployment does not govern. Bind a server in this deployment’s subscription.',
      );
    }
    if (provider === 'postgres' && isPlatformPostgres({ name })) {
      return refuse(403, 'platform_server', PLATFORM_SERVER_REFUSAL);
    }
    return { ok: true, server: scoped(raw) };
  }

  // Bare name (or FQDN → first label). No subscription is expressible here, so
  // the clients' subscription-scoped lookup is the pin.
  const label = raw.split('.')[0];
  if (!SERVER_NAME_RE.test(label)) {
    return refuse(400, 'malformed_server_name', 'The bound server is not a valid Azure server name.');
  }
  if (provider === 'postgres' && isPlatformPostgres({ name: label })) {
    return refuse(403, 'platform_server', PLATFORM_SERVER_REFUSAL);
  }
  return { ok: true, server: scoped(label) };
}

/** The server + database an item is bound to, straight off `state.connection`. */
export function boundConnection(item: Pick<WorkspaceItem, 'state'> | null | undefined): {
  server: string;
  database: string;
  family: string;
} {
  const conn = (item?.state as { connection?: Record<string, unknown> } | undefined)?.connection;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return { server: str(conn?.server), database: str(conn?.database), family: str(conn?.family) };
}

/**
 * True when a submitted host names the SAME logical server as the bound one.
 * Tolerant of bare-name vs FQDN vs full ARM id (the editors send whichever they
 * hold), comparing on the LAST path segment's first DNS label, case-insensitively
 * — which keeps it cloud-agnostic (Commercial and Gov host suffixes compare
 * equal). An empty `submitted` is "no conflict": the caller left it implicit.
 *
 * NAME-ONLY, AND THAT IS NOT SUFFICIENT ON ITS OWN. Two different servers in two
 * different subscriptions can carry the same name, so
 * `serverRefsMatch('/subscriptions/<foreign>/…/servers/srv', 'srv')` is TRUE.
 * Measured during this fix: with only this comparison in the wrapper, a body
 * carrying a FOREIGN ARM id for a same-named server was admitted, and the route
 * was safe only because the handler happened to ignore the body — the exact
 * shape this advisory exists to remove. {@link withBoundSqlServer} therefore runs
 * the submitted value through {@link admitGovernedServer} FIRST, so an ungoverned
 * ARM id is refused before this comparison is ever reached.
 */
export function serverRefsMatch(submitted: string, bound: string): boolean {
  const key = (h: string) => {
    const t = h.trim().toLowerCase();
    if (!t) return '';
    const seg = t.startsWith('/') ? (t.split('/').pop() || '') : t;
    return seg.split('.')[0];
  };
  const s = submitted.trim();
  if (!s) return true;
  return key(s) === key(bound);
}

/** Context handed to a bound-server handler — no id-shaped parameter remains. */
export interface BoundSqlContext<P> {
  session: SessionPayload;
  /** The authorized route item. */
  item: WorkspaceItem;
  /** Awaited route params (kept for wire-compat; the target never comes from here). */
  params: P;
  /**
   * The server this request may address: the item's binding, admitted against
   * the governed subscription scope. NEVER a request value.
   */
  server: ScopedSqlServer;
  /** The item's bound database, or `''` when the binding names none. */
  database: string;
  /** The parsed JSON body (`{}` for a GET, or an unparseable/absent body). */
  body: Record<string, unknown>;
}

export type BoundSqlHandler<P> = (
  req: NextRequest,
  ctx: BoundSqlContext<P>,
) => Promise<Response> | Response;

export interface BoundSqlOpts {
  /**
   * Cosmos itemTypes the route's `[id]` may name. Defaults to
   * {@link SQL_EDITOR_ITEM_TYPES} — every slug whose editor calls these routes —
   * because defaulting to `azure-sql-database` alone 404s an item of any of the
   * other five, which is a REGRESSION against the session-only behaviour these
   * routes used to have. Do not narrow this per route by hand; see the constant.
   */
  itemTypes?: readonly string[];
  /** The ARM provider this route's backend speaks. */
  provider: SqlProviderKind;
  /** Read-only handlers opt in. Anything that mutates Azure must NOT pass it. */
  allowReadRoles?: boolean;
  /**
   * Require the item's binding to name a database too. Azure SQL routes that
   * address a database scope set this; server-scope routes (firewall, AAD admin)
   * and PostgreSQL (whose database is chosen per query on a bound server) do not.
   */
  requireDatabase?: boolean;
  /**
   * The handler acts on the whole server (firewall, Entra admin). For Azure SQL
   * that needs the server connected by a tenant admin; a database Loom created
   * for the item does not cover it.
   */
  serverScope?: boolean;
}

/**
 * Resolve the route `[id]` as an item the CALLER OWNS, across the item types
 * that share this editor. Returns the first type that resolves, or null.
 *
 * Runs the exact `loadOwnedItem(id, type, oid, { session })` owner /
 * workspace-ACL check per candidate — the same check `withWorkspaceOwner` runs,
 * threaded with the session so the cross-tenant `tid` boundary evaluates from
 * claims (#2703) rather than the ambient cookie. A type that does not match
 * simply returns null, so trying several cannot widen access: every candidate is
 * owner-scoped independently.
 */
export async function loadOwnedSqlItem(
  id: string,
  session: SessionPayload,
  itemTypes: readonly string[],
  opts: { allowReadRoles?: boolean } = {},
): Promise<WorkspaceItem | null> {
  for (const itemType of itemTypes) {
    const item = await loadOwnedItem(id, itemType, session.claims.oid, { ...opts, session });
    if (item) return item;
  }
  return null;
}

/**
 * Session → item ownership → the item's bound server → admission against the
 * governed subscription scope → refusal of a mismatching request coordinate.
 *
 * The handler receives an AUTHORIZED ITEM AND AN ADMITTED SERVER, not an id.
 * That shape is deliberate and is the strongest single design point carried
 * over from the ADX remediation: there is no id-shaped parameter left for a
 * handler to accept and ignore, which is the exact shape that made this whole
 * family invisible to `check-route-guards` CHECK 3.
 *
 * It is also unskippable in the way `withCapability` documents: the handler is
 * an ARGUMENT to the guard, so there is no `if (denied) return denied;` line a
 * later edit can drop while leaving the guard's NAME in the file.
 *
 * The body is read ONCE here and handed to the handler on `ctx.body`; a handler
 * must not call `req.json()` again (the stream is consumed).
 */
export function withBoundSqlServer<P extends { id: string } = { id: string }>(
  opts: BoundSqlOpts,
  handler: BoundSqlHandler<P>,
): RouteHandler<P> {
  const itemTypes = opts.itemTypes ?? SQL_EDITOR_ITEM_TYPES;
  const ownerOpts = opts.allowReadRoles ? { allowReadRoles: true } : {};
  return withSession<P>(async (req, sctx) => {
    const id = (sctx.params as { id?: string })?.id;
    if (!id) return apiNotFound();
    const item = await loadOwnedSqlItem(id, sctx.session, itemTypes, ownerOpts);
    // 404-not-403, the same behaviour `withWorkspaceOwner` uses, so an id cannot
    // be probed for existence across tenants.
    if (!item) return apiNotFound();
    const ctx = { session: sctx.session, params: sctx.params, item };
    const body =
      req.method === 'GET' || req.method === 'HEAD'
        ? {}
        : ((await req.json().catch(() => ({}))) as Record<string, unknown>);

    // A GET carries its coordinates on the query string; everything else in the
    // body. Both are read ONLY to detect a mismatch, never to choose the target.
    const url = new URL(req.url);
    const submittedServer =
      typeof body.server === 'string' ? body.server : (url.searchParams.get('server') ?? '');
    const submittedDatabase =
      typeof body.database === 'string' ? body.database : (url.searchParams.get('database') ?? '');

    const bound = boundConnection(ctx.item);
    if (!bound.server) {
      return apiError(
        'This item has no bound server. Open the Connect tab and pick a server before running this action.',
        409,
        { code: 'no_bound_connection' },
      );
    }
    if (opts.requireDatabase && !bound.database) {
      return apiError(
        'This item has no bound database. Open the Connect tab and pick a database before running this action.',
        409,
        { code: 'no_bound_connection' },
      );
    }

    let admitted = admitGovernedServer(bound.server, opts.provider);
    if (!admitted.ok) {
      return apiError(admitted.error, admitted.status, { code: admitted.code });
    }

    // The SUBMITTED coordinate is admitted too, BEFORE it is compared.
    //
    // WHY, measured during this fix rather than reasoned: `serverRefsMatch` is a
    // NAME comparison, and two subscriptions can hold two different servers with
    // the same name. So a body carrying
    // `/subscriptions/<ungoverned>/…/servers/srv` "matched" a bound bare name
    // `srv`, was admitted, and reached the handler. Nothing bad happened only
    // because the handler ignores the body — i.e. the route's safety rested on a
    // handler continuing to not-look, which is precisely the shape that made
    // this whole family invisible in the first place. Admitting the submitted
    // value first removes that dependency: an ungoverned ARM id is refused here,
    // whatever any present or future handler does with `ctx.body`.
    if (submittedServer.trim()) {
      const admittedSubmitted = admitGovernedServer(submittedServer, opts.provider);
      if (!admittedSubmitted.ok) {
        return apiError(admittedSubmitted.error, admittedSubmitted.status, { code: admittedSubmitted.code });
      }
    }

    if (!serverRefsMatch(submittedServer, bound.server)) {
      return apiError(
        'The requested server does not match this item’s bound connection.',
        403,
        { code: 'server_mismatch' },
      );
    }
    if (
      bound.database &&
      submittedDatabase.trim() &&
      submittedDatabase.trim().toLowerCase() !== bound.database.toLowerCase()
    ) {
      return apiError(
        'The requested database does not match this item’s bound connection.',
        403,
        { code: 'database_mismatch' },
      );
    }

    // The binding selects a target; the item's record permits it. The check is
    // on the ADMITTED server, which is the one the handler acts on.
    if (opts.provider === 'sql') {
      const denied = await denyItemSqlTarget(
        ctx.session, ctx.item, admitted.server, opts.serverScope ? undefined : bound.database || undefined,
      );
      if (denied) return denied;
    }

    // PostgreSQL also needs a record of the server, and the handler is given the
    // recorded ARM id rather than a name.
    if (opts.provider === 'postgres') {
      const recorded = await verifyRecordedPostgresServer(ctx.item, bound.server);
      if (!recorded.ok) return apiError(recorded.error, recorded.status, { code: recorded.code });
      const byId = admitGovernedServer(recorded.id, opts.provider);
      if (!byId.ok) return apiError(byId.error, byId.status, { code: byId.code });
      admitted = byId;
    }

    return handler(req, {
      session: ctx.session,
      item: ctx.item,
      params: ctx.params,
      server: admitted.server,
      database: bound.database,
      body,
    });
  });
}

/** Context for a route whose server is a PICK, not the item's binding. */
export interface OwnedSqlContext<P> {
  session: SessionPayload;
  /** The authorized route item. */
  item: WorkspaceItem;
  /** Awaited route params. */
  params: P;
  /** The parsed JSON body (`{}` for a GET, or an unparseable/absent body). */
  body: Record<string, unknown>;
}

export type OwnedSqlHandler<P> = (
  req: NextRequest,
  ctx: OwnedSqlContext<P>,
) => Promise<Response> | Response;

/**
 * LAYER 1 ONLY: authorize the caller against the route `[id]` item, and hand the
 * handler the item and the parsed body — no resolved server.
 *
 * For the routes {@link admitPickedServer} documents, where the server is the
 * PARAMETER of the operation rather than the item's identity. Those routes call
 * `admitPickedServer` themselves (Layer 3) on the coordinate they take; this
 * wrapper supplies the ownership half so both halves are present and neither is
 * a bare `getSession()`.
 *
 * IT IS A GUARD SIGNAL, so it is registered in `check-route-guards.mjs`
 * (GUARD_SIGNAL_RE + GETSESSION_RE) and `generate-route-inventory.mjs`
 * (SESSION_RE + OWNER_RE) in the SAME change that introduces it, and its
 * substance is pinned structurally by `assertGuardWrappersAreReal()`. That
 * lockstep is not ceremony: this file's own history records four separate
 * measurements where moving a session into a wrapper the scripts did not know
 * dropped the route out of the checker's REMIT — `scanned session-based routes`
 * FELL — so the routes read as fixed while nothing was watching them.
 *
 * Unskippable in the same way `withBoundSqlServer` is: the handler is an
 * ARGUMENT, so there is no `if (denied) return denied;` line a later edit can
 * drop while leaving the guard's name in the file.
 *
 * The body is read ONCE here; a handler must not call `req.json()` again.
 */
export function withOwnedSqlItem<P extends { id: string } = { id: string }>(
  opts: { itemTypes?: readonly string[]; allowReadRoles?: boolean },
  handler: OwnedSqlHandler<P>,
): RouteHandler<P> {
  const itemTypes = opts.itemTypes ?? SQL_EDITOR_ITEM_TYPES;
  const ownerOpts = opts.allowReadRoles ? { allowReadRoles: true } : {};
  return withSession<P>(async (req, sctx) => {
    const id = (sctx.params as { id?: string })?.id;
    if (!id) return apiNotFound();
    const item = await loadOwnedSqlItem(id, sctx.session, itemTypes, ownerOpts);
    // 404-not-403, so an id cannot be probed for existence across tenants.
    if (!item) return apiNotFound();
    const body =
      req.method === 'GET' || req.method === 'HEAD'
        ? {}
        : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
    return handler(req, { session: sctx.session, item, params: sctx.params, body });
  });
}

/**
 * The admitted server + database for a route that has ALREADY loaded its owned
 * item itself, rather than through {@link withBoundSqlServer}.
 *
 * WHY THIS EXISTS — the gap review found. `azure-sql-database/[id]/query` and
 * `[id]/copilot` were fixed by #2723 and were cited as the precedent for this
 * whole module, so they were assumed done and were NOT in the advisory's 19.
 * They carry Layer 1 (they own their item) and Layer 2 (`resolveOwnedSqlTarget`
 * resolves from `state.connection`) — but they had NO Layer 3, and by this
 * module's own thesis Layer 2 is not a boundary: `PATCH /api/items/[type]/[id]`
 * replaces `state` wholesale, so the caller writes the value Layer 2 reads.
 *
 * Downstream they are WORSE than the ARM routes. `azure-sql-client.getPool`
 * composes `server.includes('.') ? server : `${server}.${sqlHostSuffix()}`` and
 * then presents an Entra ACCESS TOKEN for the SQL scope to that host, so a bound
 * `other.example.com` is arbitrary SQL *plus credential egress*. Running the
 * binding through {@link admitGovernedServer} closes it: an FQDN is reduced to
 * its first label, so no bound value can name a host outside the cloud's SQL
 * suffix, and an ARM id must be in {@link sqlAuthorizedSubscriptions}.
 */
export type AdmittedSqlTarget =
  | { ok: true; server: ScopedSqlServer; database: string }
  | ScopeRefusal;

export async function admitBoundSqlTarget(
  item: (Pick<WorkspaceItem, 'state'> & Partial<Pick<WorkspaceItem, 'id' | 'workspaceId'>>) | null | undefined,
  submitted: { server?: unknown; database?: unknown } | undefined,
  provider: SqlProviderKind,
  opts: { requireDatabase?: boolean } = {},
): Promise<AdmittedSqlTarget> {
  const bound = boundConnection(item);
  if (!bound.server || (opts.requireDatabase && !bound.database)) {
    return refuse(
      409,
      'no_bound_connection',
      'This SQL item has no bound connection. Open the Connect tab and bind a server and database before running queries.',
    );
  }

  const admitted = admitGovernedServer(bound.server, provider);
  if (!admitted.ok) return admitted;

  const subServer = typeof submitted?.server === 'string' ? submitted.server.trim() : '';
  const subDatabase = typeof submitted?.database === 'string' ? submitted.database.trim() : '';

  // Admit the SUBMITTED value before comparing it — a name-only comparison
  // admits a same-named server in an unauthorized subscription.
  if (subServer) {
    const admittedSubmitted = admitGovernedServer(subServer, provider);
    if (!admittedSubmitted.ok) return admittedSubmitted;
  }
  if (subServer && !serverRefsMatch(subServer, bound.server)) {
    return refuse(403, 'server_mismatch', 'The requested server does not match this item’s bound connection.');
  }
  if (subDatabase && bound.database && subDatabase.toLowerCase() !== bound.database.toLowerCase()) {
    return refuse(403, 'database_mismatch', 'The requested database does not match this item’s bound connection.');
  }
  // The binding selects a target; the item's record permits it. The check is on
  // the ADMITTED server, which is the one the caller connects to.
  if (provider === 'sql') {
    const refusal = await refuseItemSqlTarget(item, admitted.server, bound.database || undefined);
    if (refusal) return refuse(refusal.status, refusal.code, refusal.error);
  }
  return { ok: true, server: admitted.server, database: bound.database };
}

/**
 * Admit a caller-CHOSEN server coordinate — one that legitimately cannot be
 * resolved from the item, because choosing it IS the action.
 *
 * WHEN THIS IS THE RIGHT LAYER AND {@link withBoundSqlServer} IS NOT. Layer 2
 * (resolve the target from `state.connection`, refuse a body that names anything
 * else) is correct when the route ACTS ON the item's own database — scale it,
 * restore it, grant on it. It is WRONG when the server is the parameter of the
 * operation rather than the item's identity:
 *
 *   - `replication`'s `replicaServer` — you pick where the geo-secondary lands,
 *     and it is by definition NOT the primary the item is bound to.
 *   - `create-db`'s `server` — the database does not exist yet, so there is
 *     nothing for the item to be bound to; the pick is the whole input.
 *   - the two `[id]/databases` discovery GETs — they enumerate a server so the
 *     user can CHOOSE what to bind. Requiring a binding first inverts the order
 *     of the flow: `unified-sql-database-editor.pickServer` calls them in the
 *     same tick it sets the selection, racing its own bind-on-selection effect,
 *     and the SQL server editor's list-databases call precedes any bind at all.
 *
 * Forcing Layer 2 onto those would not be a stricter fix, it would be a broken
 * one — and per `auto-bind-by-default.md` a 409 whose remediation is "go bind
 * something first" on a surface whose PURPOSE is to help you choose what to bind
 * is a dead end, not a boundary.
 *
 * So these routes carry LAYER 1 + LAYER 3 and no Layer 2: the caller must own
 * the route item ({@link withOwnedSqlItem}), and the picked server must be in
 * {@link sqlAuthorizedSubscriptions}. Layer 3 is the load-bearing one anyway —
 * see this module's header — so what is lost is the weaker of the two, and what
 * remains is precisely the control that closes the cross-subscription class.
 *
 * KNOWN RESIDUAL, stated rather than implied away: a caller may still name any
 * server INSIDE the governed subscription(s) on these four routes. `create-db`
 * can therefore provision a database onto a governed server the caller does not
 * otherwise use (a cost/inventory concern, not a data-disclosure one), and the
 * discovery GETs can list database NAMES on a governed server. That is the same
 * residual the module header records for the bound routes, reached one hop
 * earlier. Closing it needs the per-workspace registry of adopted servers noted
 * there, and is deliberately not attempted here.
 *
 * `missing` carries the 400 this route wants when the coordinate is absent —
 * `admitGovernedServer`'s own empty-value refusal is phrased for a BINDING
 * ("This item has no bound server"), which would be a false statement here.
 */
export function admitPickedServer(
  ref: unknown,
  provider: SqlProviderKind,
  missing: { code: string; error: string },
): AdmittedServer {
  const admitted = admitGovernedServer(ref, provider);
  if (!admitted.ok && admitted.code === 'no_bound_connection') {
    return refuse(400, missing.code, missing.error);
  }
  return admitted;
}

/**
 * Admit a SECOND, caller-chosen server coordinate — `replication`'s
 * `replicaServer`, the destination of a geo-secondary.
 *
 * Pinning the PRIMARY alone is not enough there: `enableReplication` resolves
 * `replicaServer` through the identical `startsWith('/')` branch, so a full ARM
 * id sent as the replica pointed an ARM PUT at any subscription. Unlike the
 * primary this one is a legitimate user PICK (you choose where the replica
 * lands), so it cannot be resolved from the item — it is admitted against the
 * authorized subscription set instead, which is the same Layer 3 control.
 *
 * A thin alias over {@link admitPickedServer} so the two stay one implementation;
 * its refusal code and message are preserved verbatim because
 * `replication-scope.test.ts` pins them.
 */
export function admitReplicaServer(ref: unknown, provider: SqlProviderKind): AdmittedServer {
  return admitPickedServer(ref, provider, {
    code: 'replica_server_required',
    error: 'replicaServer is required',
  });
}

/** `/subscriptions/<sub>/resourceGroups/<rg>/providers/<ns>/<type>/<server>/<childType>/<child>` */
const SERVER_CHILD_ID_RE =
  /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/([^/]+\/[^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/i;

export type AdmittedChild = { ok: true; id: string } | ScopeRefusal;

/**
 * Does `parentScope` (a full `…/servers/<name>` ARM scope) name the SAME server
 * as the item's binding?
 *
 * TIGHTER WHEN THE BINDING IS AN ARM ID, per review. Comparing by NAME is only
 * "as precise as the bare name itself" when the binding IS a bare name — a bare
 * name genuinely carries no subscription or resource group, so name equality
 * plus the authorized-subscription pin is all the information there is. When the
 * binding is a FULL ARM ID the exact subscription AND resource group are in
 * hand, and throwing them away would admit a same-named server in a *different
 * resource group of an authorized subscription*. So an ARM-id binding is
 * compared exactly, and only a bare-name binding falls back to name equality.
 */
function parentScopeMatchesBinding(parentScope: string, boundServer: string): boolean {
  const bound = boundServer.trim();
  if (bound.startsWith('/')) {
    return parentScope.trim().toLowerCase() === bound.toLowerCase();
  }
  const name = parentScope.trim().split('/').pop() || '';
  return serverRefsMatch(name, bound);
}

/**
 * Admit a CHILD-resource ARM id against the item's bound server.
 *
 * Needed because a route can carry a second ARM-id coordinate that is not the
 * server itself. The live case is `restore`'s `restorableDroppedDatabaseId`,
 * which `startPointInTimeRestore` copies verbatim into `properties.
 * sourceDatabaseId` — so an id from another subscription restored THAT
 * subscription's dropped database into a new database on the (now pinned)
 * server, where the caller could then read it. Pinning the server alone would
 * have left that intact.
 *
 * Pure string validation against the bound coordinates — no ARM round-trip.
 */
export function admitBoundServerChild(
  id: unknown,
  boundServer: string,
  provider: SqlProviderKind,
  childType: string,
): AdmittedChild {
  const raw = typeof id === 'string' ? id.trim() : '';
  if (!raw) return refuse(400, 'child_id_required', `${childType} id is required`);
  const m = SERVER_CHILD_ID_RE.exec(raw);
  if (!m) {
    return refuse(400, 'malformed_child_id', `${childType} id is not a well-formed Azure resource id.`);
  }
  const [, , , providerPath, serverName, child, childName] = m;
  if (
    providerPath.toLowerCase() !== PROVIDER_PATH[provider] ||
    child.toLowerCase() !== childType.toLowerCase()
  ) {
    return refuse(403, 'child_out_of_scope', `That id does not name a ${childType} on this item’s bound server.`);
  }
  if (!SERVER_NAME_RE.test(serverName) || !childName) {
    return refuse(400, 'malformed_child_id', `${childType} id is not a well-formed Azure resource id.`);
  }
  const parent = raw.replace(new RegExp(`/${child}/[^/]+$`, 'i'), '');
  if (!parentScopeMatchesBinding(parent, boundServer)) {
    return refuse(403, 'child_out_of_scope', `That ${childType} is not on this item’s bound server.`);
  }
  // A bare-name binding matched by NAME only, so re-run the subscription pin on
  // the parent scope; an ARM-id binding was already compared exactly.
  const admitted = admitGovernedServer(parent, provider);
  if (!admitted.ok) return admitted;
  return { ok: true, id: raw };
}

/** `<scope>/providers/Microsoft.Authorization/roleAssignments/<guid>` */
const ROLE_ASSIGNMENT_ID_RE =
  /^(\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/.+)\/providers\/Microsoft\.Authorization\/roleAssignments\/([^/]+)$/i;

export type AdmittedAssignment = { ok: true; assignmentId: string } | ScopeRefusal;

/**
 * Admit a role-assignment ARM id for revocation, against the item's OWN bound
 * database scope.
 *
 * `revokeDatabaseRoleAssignment` issues a raw `ARM DELETE <id>`, so an
 * unconstrained id deletes ANY role assignment at ANY scope the UAMI can reach —
 * a broader primitive than the grant half it sits next to, and the reason the
 * DELETE handler is scoped here rather than left on session-only.
 *
 * Checked as a STRING against the bound coordinates (no ARM round-trip): the
 * assignment's scope must be the bound server's database scope. When the binding
 * is a FULL ARM ID the server scope is compared EXACTLY (subscription + resource
 * group + name), because all of that is in hand; only a bare-name binding falls
 * back to name equality, where it is genuinely as precise as the binding itself.
 */
export function admitBoundRoleAssignmentId(
  assignmentId: unknown,
  boundServer: string,
  boundDatabase: string,
): AdmittedAssignment {
  const raw = typeof assignmentId === 'string' ? assignmentId.trim() : '';
  if (!raw) return refuse(400, 'assignment_id_required', 'assignmentId query param required');
  const m = ROLE_ASSIGNMENT_ID_RE.exec(raw);
  if (!m) {
    return refuse(400, 'malformed_assignment_id', 'assignmentId is not a well-formed role-assignment resource id.');
  }
  const scope = m[1];
  const dbScope = /^(.*)\/databases\/([^/]+)$/i.exec(scope);
  if (!dbScope || !/\/providers\/Microsoft\.Sql\/servers\/[^/]+$/i.test(dbScope[1])) {
    return refuse(
      403,
      'assignment_out_of_scope',
      'This surface revokes role assignments on its own database scope only.',
    );
  }
  const [, serverScope, database] = dbScope;
  const sameServer = parentScopeMatchesBinding(serverScope, boundServer);
  const sameDatabase = decodeURIComponent(database).toLowerCase() === boundDatabase.trim().toLowerCase();
  if (!sameServer || !sameDatabase) {
    return refuse(
      403,
      'assignment_out_of_scope',
      'That role assignment is not on this item’s bound database.',
    );
  }
  // Belt and braces: the assignment's own subscription must also be authorized.
  const admitted = admitGovernedServer(
    scope.replace(/\/databases\/[^/]+$/i, ''),
    'sql',
  );
  if (!admitted.ok) return admitted;
  return { ok: true, assignmentId: raw };
}

/** Turn a {@link ScopeRefusal} into the response a route returns. */
export function scopeRefused(r: ScopeRefusal): NextResponse {
  return apiError(r.error, r.status, { code: r.code });
}
