/**
 * GHSA-v2g8-gp3r-rg4r — ITEM-SCOPED ADX binding for the `items/<type>/[id]/**`
 * routes that reach Azure Data Explorer.
 *
 * THE HOLE THIS CLOSES. Four routes accepted a caller-supplied `database` (and,
 * on `graph-model/[id]/materialize`, a caller-supplied SOURCE database + table)
 * and acted on the ONE shared ADX cluster as the Console's managed identity.
 * There is no OBO fallback anywhere in the Kusto client — every command runs as
 * the Console, so the caller's own ADX RBAC is never consulted. Two of the
 * routes composed into a complete read primitive: `.set-or-append <t> <|
 * database('<any db>').['<any table>']` copied rows out of any database the
 * UAMI could reach into a table the same caller could then read back through
 * `[id]/query`, which also took `body.database`. A third permanently DELETED
 * rows (`.purge`) in any database named in the body.
 *
 * WHY THE EXISTING CONTROLS DID NOT SEE IT. `scripts/ci/check-route-guards.mjs`
 * classifies a route by whether it authorizes the caller against the URL `[id]`.
 * These handlers did not consume `[id]` AT ALL — `graph-model/[id]/materialize`
 * did not even bind `session`, and `lakehouse/[id]/query` took `_ctx` and
 * ignored it — so they read as the "shared backend, no per-tenant ownership to
 * scope" class and sat on the allowlist under a premise that was true only
 * because the handler never looked. The strictly worse shape was the invisible
 * one.
 *
 * THE FIX IS THE CONVENTION ALREADY IN THE REPO, not a new one:
 * `app/api/adx/_shared.ts::guardAdxRequest` — used by the `/api/adx/*`
 * navigator routes — resolves the target database FROM AN ITEM rather than from
 * the request body. This module is the same contract for the
 * `items/<type>/[id]/**` family, where the item id arrives as a route param
 * rather than `?id=`:
 *
 * ONE CORRECTION TO THAT LINEAGE, recorded because this module was written
 * citing the sibling as already correct. At the time, `guardAdxRequest` did NOT
 * actually authorize: it called `loadKustoItem(itemId,'kql-database',oid)` and
 * passed the result to `resolveDatabase` WITHOUT a null check, so an item the
 * caller could not reach degraded to `defaultDatabase()` instead of refusing.
 * That was GHSA-v2g8-gp3r-rg4r finding 1, fixed 2026-08-17 by giving the
 * sibling the same two layers described below. So the convention is real, but
 * this module implemented it first — the citation ran the other way around.
 *
 *   LAYER 1 — AUTHORIZE THE CALLER against the route item.
 *     {@link guardAdxItemRequest} runs the canonical `authorizeItemWorkspace`
 *     ladder (owner → tenant-admin → shared-ACL), resolving the workspace FROM
 *     THE ITEM so authorization cannot be skipped by dropping a parameter, and
 *     then FAILS CLOSED when the id names no item — `authorizeItemWorkspace`'s
 *     one permissive case (`return null` for an unresolvable id, which is
 *     deliberate and load-bearing for raw Power BI GUIDs) is closed here rather
 *     than inherited, exactly as `_lib/notebook-exec-scope.ts` closes it.
 *
 *   LAYER 2 — BIND THE DATABASE to that item. Authorizing the caller alone is
 *     NOT sufficient: a caller authorized for their OWN graph model could still
 *     name another tenant's database in the body. The target database is
 *     therefore resolved from the item ({@link resolveItemDatabase}) and the
 *     body value is never used; where a route legitimately lets the user pick a
 *     database (the eventhouse purge dialog), the pick is validated against
 *     {@link workspaceAdxScope} — the databases BOUND TO LOOM ITEMS IN THAT
 *     ITEM'S OWN WORKSPACE — and refused otherwise. Never silently substituted:
 *     silently purging a different database than the one the operator selected
 *     would be worse than refusing.
 *
 * Both layers are required and neither is sufficient, the same rule
 * `_lib/notebook-path-scope.ts` and `_lib/notebook-exec-scope.ts` state for the
 * Databricks family.
 *
 * KNOWN RESIDUAL, recorded rather than implied fixed. `resolveItemDatabase`
 * falls back to `defaultDatabase()` (LOOM_KUSTO_DEFAULT_DB) for an item that
 * declares no database of its own. On the RESOLUTION path that fallback is the
 * unchanged default-path behaviour of every ADX route in the console, including
 * `guardAdxRequest` itself — it is unreachable whenever the item declares
 * anything.
 *
 * On the ADMISSION path ({@link scopeAdxDatabase}) it is stronger than that and
 * should be read as such: a workspace whose eventhouse declares no database has
 * the shared default database inside its scope, so it can name
 * LOOM_KUSTO_DEFAULT_DB and purge rows from it. That is a NARROWING of the
 * shipped behaviour (which admitted every database on the cluster), not a
 * regression — but it is not zero, and separating per-tenant data out of the
 * shared default database is a different piece of work.
 */
import { NextResponse } from 'next/server';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { apiServerError } from '@/lib/api/respond';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { cosmosIdFromLoomId } from '@/app/api/items/_lib/loom-content-id';
import { defaultDatabase } from '@/lib/azure/kusto-client';
import {
  isForeignWorkspaceDatabase,
  isPlatformDatabase,
  workspaceDatabaseName,
} from '@/lib/azure/kql-workspace-db';
import type { WorkspaceItem } from '@/lib/types/workspace';

/**
 * A database name that has been RESOLVED FROM AN ITEM or admitted by
 * {@link scopeAdxDatabase} — never a raw request value.
 *
 * WHY A BRAND. Measured on this advisory's second remediation pass: all EIGHT
 * coordinate-rebinding mutations (replace the scoped database with the body
 * value) compile CLEAN under `tsc -p tsconfig.build.json`, because
 * `scoped.database` and `body.database` were both plain `string`. The type
 * system had no opinion, so the route tests were the only control on the
 * defect this whole advisory is about.
 *
 * Branding the resolved value fixes that AT THE CALL SITE: a handler that
 * annotates its target `: AdxScopedDatabase` can no longer be re-pointed at a
 * raw string without a cast, and the cast is a visible, greppable, reviewable
 * act rather than a silent one-token edit.
 *
 * EXACTLY WHAT IT CATCHES — MEASURED, on four routes, both directions:
 *
 *   A. `const db: AdxScopedDatabase = requested;`  (re-point, annotation KEPT)
 *        → `tsc` exit 2. CAUGHT. This is the likely accidental regression: some-
 *          one "simplifying" the two-line scope check to one line.
 *   B. `const db = requested;`                     (rewrite, annotation DROPPED)
 *        → `tsc` exit 0. NOT CAUGHT. The inferred type is plain `string`, so
 *          there is nothing for the brand to disagree with.
 *
 * Both mutations are semantically identical — the raw request value reaches the
 * data plane — so THE BRAND DOES NOT CLOSE THE CLASS. It raises the cost of the
 * cheapest edit; the route tests remain the control that actually holds, and
 * this is written down so nobody reads the brand as licence to stop writing
 * them.
 *
 * WHAT WOULD CLOSE IT, and why it is not done here. Branding the `database`
 * PARAMETER of the kusto client itself, so no unscoped string can reach ADX at
 * all, is the real fix — shape B would then fail at the call to `executeQuery`
 * rather than at the assignment. 102 files import `@/lib/azure/kusto-client`,
 * and the ~37 item routes still carrying this defect would each need an
 * `as AdxScopedDatabase` escape hatch to keep compiling, which is a brand that
 * certifies nothing. That change belongs AFTER those routes are scoped, as its
 * own PR. Until then this brand protects exactly the handlers that opt into it,
 * and only against shape A.
 */
export type AdxScopedDatabase = string & { readonly __adxScoped: unique symbol };

/** The single trusted construction point for {@link AdxScopedDatabase}. */
function scoped(name: string): AdxScopedDatabase {
  return name as AdxScopedDatabase;
}

/**
 * Item types whose Cosmos `state` names an ADX database this workspace owns.
 * Used to build {@link workspaceAdxScope}. Kept explicit (rather than "every
 * item") so an unrelated item type cannot widen a workspace's ADX scope by
 * happening to carry a `database` field.
 */
const ADX_BACKED_ITEM_TYPES = [
  'kql-database',
  'eventhouse',
  'kql-dashboard',
  'graph-model',
  'digital-twin',
] as const;

/**
 * Resolve the ADX database an item is bound to — the item's OWN declaration,
 * never a request body.
 *
 * PRECEDENCE: the provisioning RECEIPT outranks the item's declared field.
 * That order is the fix for #4619 and it used to be the other way round, which
 * made this the one resolver where a client-writable value beat the server's
 * own record. `state.database` and `state.databaseName` ARE user-authored —
 * `state.database` is the graph-model editor's "Target ADX database" field —
 * so they cannot simply be frozen. But once provisioning has stamped a receipt
 * for this item, that receipt is what the item is actually backed by, and a
 * later request body editing the declared field must not move the scope off
 * it. `synapse-item-scope.ts` already resolved in this order; the two
 * disagreed, and this one was the permissive side.
 *
 * NOT A COMPLETE BOUND, stated rather than implied. Precedence only decides
 * between values that are BOTH present, so on its own it was defeatable: the
 * generic writers replace `state` wholesale and the guard permits omission, so
 * one request could edit the declared field AND drop the receipt, leaving
 * nothing to prefer. That half is closed at the writers, which now carry the
 * server-derived keys forward instead of deleting them
 * (`item-crud.ts` / `cosmos-items/[type]/[id]`).
 *
 * What remains OPEN, measured: an item with NO successful receipt resolves to
 * whatever it declares, because there is no server record to prefer; and a
 * provisioned item whose receipt carries no `database` and no `resourceId`
 * falls through to the declared field by the same route. Both need a sink-side
 * check that a declared name is one the workspace is entitled to — see the note
 * on {@link workspaceAdxScope}. Neither is closed here.
 *
 * The key differs per family because the editors persist it differently:
 *   `state.database`      — graph-model (the "Target ADX database" field)
 *   `state.databaseName`  — the kql-database family (what `resolveDatabase` reads)
 *   `state.provisioning.secondaryIds.database` / `.resourceId`
 *                         — an app-install provisioned dedicated database
 * Falls back to the env-pinned default DB, which is what every ADX route in the
 * console already does when an item declares nothing.
 */
export function resolveItemDatabase(
  item: (Pick<WorkspaceItem, 'state'> & { workspaceId?: string; displayName?: string }) | null | undefined,
): AdxScopedDatabase {
  const state = (item?.state || {}) as Record<string, unknown>;
  const receiptDb = receiptDatabase(item);
  if (receiptDb) return scoped(receiptDb);
  // `kqlDatabase` is the key auto-bind stamps (Gotcha 9: this resolver used to
  // ignore it, so an auto-bound item resolved to the default database).
  // #5614: with no server-owned receipt, a user-writable key is honoured ONLY
  // when it names a database the server derives for this item (`entitledDeclared`).
  for (const key of ['kqlDatabase', 'database', 'databaseName'] as const) {
    const v = ownName(state[key], item?.workspaceId);
    if (v && entitledDeclared(v, item)) return scoped(v);
  }
  return scoped(defaultDatabase());
}

function workspaceDbOf(ws: string | undefined): string | null {
  try {
    return ws ? workspaceDatabaseName(ws) : null;
  } catch { return null; /* unnameable workspace: no workspace database */ }
}

/**
 * #5614: a `loomws_*` database that is not THIS item's workspace's own is never
 * resolved, whatever the receipt or a user-writable key says. The shared
 * workspace database is the access boundary; another workspace's is out of it.
 */
function ownName(v: unknown, ws: string | undefined): string | null {
  return typeof v === 'string' && v.trim() && !isForeignWorkspaceDatabase(v.trim(), ws) && !isPlatformDatabase(v.trim())
    ? v.trim() : null;
}

/** The database the server-owned provisioning receipt names, or null. */
function receiptDatabase(
  item: (Pick<WorkspaceItem, 'state'> & { workspaceId?: string }) | null | undefined,
): string | null {
  const prov = (item?.state as Record<string, any> | undefined)?.provisioning as Record<string, any> | undefined;
  if (prov && (prov.status === 'created' || prov.status === 'exists')) {
    return ownName(prov.secondaryIds?.database, item?.workspaceId) || ownName(prov.resourceId, item?.workspaceId);
  }
  return null;
}

/**
 * #5614: without a receipt, a declared database name is user-writable, so it is
 * honoured only when it names a database the SERVER recorded for this item: its
 * provisioning receipt's database, a name in `adxCreatedDatabases`, or the
 * item's own workspace database. Nothing is derived from `displayName`, which
 * the item PATCH can rewrite.
 */
function entitledDeclared(
  name: string,
  item: (Pick<WorkspaceItem, 'state'> & { workspaceId?: string }) | null | undefined,
): boolean {
  if (name === workspaceDbOf(item?.workspaceId)) return true;
  if (name === receiptDatabase(item)) return true;
  const state = (item?.state || {}) as Record<string, unknown>;
  return namesOf(state[ADX_CREATED_DATABASES_KEY]).includes(name);
}

/**
 * The first database name the item declares, with NO server receipt behind it,
 * that is not one the server derives for this item - or null. A non-null result
 * is a refusal: the resolver skips such a value, which would otherwise quietly
 * run against the default database.
 */
export function declaredUnentitledDatabase(
  item: (Pick<WorkspaceItem, 'state'> & { workspaceId?: string; displayName?: string }) | null | undefined,
): string | null {
  if (receiptDatabase(item)) return null;
  const state = (item?.state || {}) as Record<string, unknown>;
  for (const key of ['kqlDatabase', 'database', 'databaseName'] as const) {
    const v = ownName(state[key], item?.workspaceId);
    if (v && !entitledDeclared(v, item)) return v;
  }
  return null;
}

/**
 * The first `loomws_*` database the item DECLARES that belongs to another
 * workspace, or null. Declared = every place a database name can be written on
 * the item (user-writable keys included). A non-null result is a refusal, not a
 * resolution: the resolvers above skip such values silently, which would
 * otherwise turn a cross-workspace attempt into a quiet fall-through.
 */
export function declaredForeignWorkspaceDatabase(
  item: (Pick<WorkspaceItem, 'state'> & { workspaceId?: string }) | null | undefined,
): string | null {
  const state = (item?.state || {}) as Record<string, any>;
  const candidates: unknown[] = [
    state.kqlDatabase, state.database, state.databaseName,
    state.provisioning?.secondaryIds?.database, state.provisioning?.resourceId,
    ...(Array.isArray(state.databases)
      ? state.databases.map((d: unknown) => (d && typeof d === 'object' ? (d as Record<string, unknown>).name : d))
      : []),
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && isForeignWorkspaceDatabase(c.trim(), item?.workspaceId)) return c.trim();
  }
  return null;
}

/**
 * Server-owned state key listing the databases an eventhouse created through
 * its own `[id]/database` route (recorded only on a real ARM 201). It is in
 * `SERVER_DERIVED_SCOPE_KEYS`, so no PATCH or create body can introduce it.
 */
export const ADX_CREATED_DATABASES_KEY = 'adxCreatedDatabases';

export function namesOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) out.push(entry.trim());
    else if (entry && typeof entry === 'object') {
      const v = (entry as Record<string, unknown>).name;
      if (typeof v === 'string' && v.trim()) out.push(v.trim());
    }
  }
  return out;
}

/**
 * Additional database names an item may address beyond its own resolved one:
 *  - names the server recorded in {@link ADX_CREATED_DATABASES_KEY}; and
 *  - this item's own entitled name (workspace database or its derived dedicated name) if it appears in `state.databases`.
 * `state.databases` is user-writable (item PATCH), so no other name read from it
 * widens scope.
 */
export function declaredDatabases(item: Pick<WorkspaceItem, 'state'> & { workspaceId?: string; displayName?: string }): string[] {
  const state = (item.state as Record<string, unknown> | undefined) || {};
  const out: string[] = [];
  for (const n of namesOf(state[ADX_CREATED_DATABASES_KEY])) {
    if (!isForeignWorkspaceDatabase(n, item.workspaceId) && !isPlatformDatabase(n)
        && (!/^kql_/i.test(n) || entitledDeclared(n, item))) out.push(n);
  }
  for (const n of namesOf(state.databases)) {
    if (entitledDeclared(n, item)
        && !isForeignWorkspaceDatabase(n, item.workspaceId) && !isPlatformDatabase(n)) out.push(n);
  }
  return out;
}

/**
 * The set of ADX databases `item` may address: its own resolved database plus
 * the databases the item ITSELF declares (an eventhouse's server-recorded `adxCreatedDatabases`).
 *
 * #5614: this used to add every database bound to an ADX-backed SIBLING item in
 * the workspace. That defeated a sibling's dedicated-database isolation (a
 * request could name it), so siblings contribute nothing: the database is the
 * item's own. {@link scopeAdxDatabase} admits exactly this set, so pickers built
 * from it offer only what the routes accept.
 */
export async function workspaceAdxScope(item: WorkspaceItem): Promise<Set<string>> {
  const scope = new Set<string>([resolveItemDatabase(item)]);
  for (const d of declaredDatabases(item)) scope.add(d);
  return scope;
}

/**
 * The databases bound to ADX-backed SIBLING items in `item`'s workspace.
 *
 * NOT part of {@link workspaceAdxScope} or {@link scopeAdxDatabase}: a sibling's
 * database is never selectable on an item route. It exists for ONE caller, the
 * Real-Time Dashboard, whose tiles legitimately span the workspace's databases
 * (`kql-dashboard-scope.ts`). FAILS CLOSED: a Cosmos failure yields an empty set.
 */
export async function siblingAdxDatabases(item: WorkspaceItem): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const items = await itemsContainer();
    const { resources } = await items.items
      .query<WorkspaceItem>(
        {
          query:
            'SELECT * FROM c WHERE c.workspaceId = @w AND ARRAY_CONTAINS(@types, c.itemType)',
          parameters: [
            { name: '@w', value: item.workspaceId },
            { name: '@types', value: [...ADX_BACKED_ITEM_TYPES] },
          ],
        },
        { partitionKey: item.workspaceId },
      )
      .fetchAll();
    for (const sibling of resources) {
      // A sibling that declares no database contributes nothing: its fallback
      // is the platform default database, which is not the workspace's to name.
      const sibDb = resolveItemDatabase(sibling);
      if (!isPlatformDatabase(sibDb)) out.add(sibDb);
      for (const d of declaredDatabases(sibling)) out.add(d);
    }
  } catch {
    /* fail closed - no sibling databases */
  }
  return out;
}

/** Result of {@link guardAdxItemRequest}: a ready context or the response to return. */
export type AdxItemGuardResult =
  | { ctx: AdxItemContext; res?: undefined }
  | { ctx?: undefined; res: NextResponse };

export interface AdxItemContext {
  session: SessionPayload;
  /** The authorized route item. */
  item: WorkspaceItem;
  /** The database resolved FROM THE ITEM. Never a request-body value. */
  database: AdxScopedDatabase;
}

/**
 * Load the route item by (id, itemType) WITHOUT authorizing — answers only
 * "which item is this". Cross-partition by design: a foreign item must still be
 * FOUND, otherwise it would resolve to "no item" and fall through unscoped.
 * `cosmosIdFromLoomId` resolves the synthetic `loom:<cosmosItemId>` form the
 * bundle-install list route hands the editor (#2830).
 */
export async function loadAdxItemRaw(itemId: string, itemType: string): Promise<WorkspaceItem | null> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: 'SELECT * FROM c WHERE c.id = @id AND c.itemType = @t',
      parameters: [
        { name: '@id', value: cosmosIdFromLoomId(itemId) },
        { name: '@t', value: itemType },
      ],
    })
    .fetchAll();
  return resources[0] ?? null;
}

export interface AdxItemGuardOpts {
  /** Route `[id]`. */
  itemId: string;
  /** Cosmos `itemType` of the route's item family. */
  itemType: string;
  /** The route's existing not-found wording, so editor handling is unchanged. */
  notFound: string;
  /** Read-only handlers opt in; anything that mutates ADX must NOT pass it. */
  allowReadRoles?: boolean;
  /** A caller-supplied workspace id, when the route accepts one. */
  workspaceId?: string | null;
}

/**
 * Session → workspace authorization → the item → its bound database.
 *
 * Returns either `{ ctx }` (proceed) or `{ res }` (return this response
 * verbatim) — the same two-shape contract `app/api/adx/_shared.ts` uses, so the
 * call site reads identically to the thirteen `/api/adx/*` routes.
 *
 * The CONFIG GATE is deliberately NOT folded in here: the four routes this
 * module serves each return their own ADX gate envelope (HTTP 200 with
 * `gate.remediation` for the graph surfaces, 503 for lakehouse) and their
 * editors read those exact shapes. Moving the gate would change wire contracts
 * that have nothing to do with the authorization defect.
 */
export async function guardAdxItemRequest(opts: AdxItemGuardOpts): Promise<AdxItemGuardResult> {
  const session = getSession();
  if (!session) {
    return { res: NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 }) };
  }
  // FAIL-SAFE ENVELOPE. Both calls below reach COSMOS, and most consumers of
  // this guard are handlers that previously touched only ADX — so adopting it
  // introduced a new failure mode they had no catch for. Under `withSession`
  // that throw used to land on `apiServerError` (a structured 500
  // `{ok:false,error,code}` plus one bounded server log); a handler that calls
  // this guard directly would instead have surfaced Next's generic HTML 500,
  // which the editors' `await r.json()` cannot parse.
  //
  // This can only ever produce a DENIAL — the catch returns the `{ res }` half,
  // never a `{ ctx }` — so it is fail-closed by construction and cannot convert
  // an authorization error into an authorization pass.
  try {
    const denied = await authorizeItemWorkspace(session, {
      workspaceId: opts.workspaceId ?? null,
      itemId: opts.itemId,
      itemType: opts.itemType,
      ...(opts.allowReadRoles ? { allowReadRoles: true } : {}),
      notFound: opts.notFound,
    });
    if (denied) return { res: denied };

    const item = await loadAdxItemRaw(opts.itemId, opts.itemType);
    if (!item) {
      // FAIL CLOSED. `authorizeItemWorkspace` returns null (= allow) for an id
      // naming no item of this type; with no item there is no scope to bind a
      // database to, so proceeding would run unbound on the shared cluster.
      return { res: NextResponse.json({ ok: false, error: opts.notFound }, { status: 404 }) };
    }
    // #5614: an item that DECLARES another workspace's database is refused
    // outright (a true statement of what was found), not silently re-pointed.
    const foreign = declaredForeignWorkspaceDatabase(item);
    if (foreign) {
      return {
        res: NextResponse.json(
          {
            ok: false,
            error:
              `This item names the database "${foreign}", which belongs to a different workspace. `
              + 'KQL databases are isolated per workspace, so the request was refused.',
          },
          { status: 403 },
        ),
      };
    }
    const unentitled = declaredUnentitledDatabase(item);
    if (unentitled) {
      return {
        res: NextResponse.json(
          {
            ok: false,
            error:
              'This KQL item has no provisioning record, so the database it names '
              + `("${unentitled}") cannot be verified as its own. Its data is untouched. `
              + 'Legacy items are adopted by the legacy-classification step.',
          },
          { status: 409 },
        ),
      };
    }
    return { ctx: { session, item, database: resolveItemDatabase(item) } };
  } catch (e) {
    return { res: apiServerError(e) };
  }
}

/**
 * Validate a caller-chosen database against an item's workspace scope.
 * Returns the safe database name, or the response the route should return.
 *
 * Used ONLY where the user legitimately picks a database in the UI (the
 * eventhouse purge dialog, the graph-model source-table binding). Everywhere
 * else the database comes from {@link resolveItemDatabase} and the body value
 * is not read at all.
 */
export type ScopedDatabase =
  | { ok: true; database: AdxScopedDatabase }
  | { ok: false; status: number; error: string };

const DB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_\-. ]{0,126}$/;

export async function scopeAdxDatabase(
  item: WorkspaceItem,
  requested: unknown,
  /** Ignored: kept so existing callers compile. The scope is the item itself (#5614). */
  _scopeSet?: Set<string>,
): Promise<ScopedDatabase> {
  const own = resolveItemDatabase(item);
  const asked = typeof requested === 'string' ? requested.trim() : '';
  if (!asked || asked === own) return { ok: true, database: own };
  if (!DB_NAME_RE.test(asked)) {
    return { ok: false, status: 400, error: 'database is not a valid Azure Data Explorer database name.' };
  }
  if (isForeignWorkspaceDatabase(asked, item.workspaceId)) {
    return {
      ok: false,
      status: 403,
      error: `database "${asked}" belongs to a different workspace; KQL databases are isolated per workspace.`,
    };
  }
  // The item's OWN declared databases (an eventhouse's server-recorded `adxCreatedDatabases`) are
  // the only other names admitted. A sibling item's database is not: that would
  // reach past the sibling's dedicated-database isolation.
  if (declaredDatabases(item).includes(asked)) return { ok: true, database: scoped(asked) };
  return {
    ok: false,
    status: 400,
    error: `This item queries its own database "${own}"; a different database ("${asked}") cannot be selected here.`,
  };
}

/**
 * Blank out KQL `//` line comments that are NOT inside a string literal,
 * preserving length and newlines.
 *
 * WHY. The engine strips comments before it parses, so `database // c\n('x').T`
 * is a live cross-database reference that a naive `database\s*\(` never sees —
 * `\s*` does not span a comment. Measured against the first version of
 * {@link crossDatabaseReference}: that input was ALLOWED.
 */
function blankKqlLineComments(kql: string): string {
  const out = kql.split('');
  let quote: string | null = null;
  for (let i = 0; i < kql.length; i++) {
    const c = kql[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '/' && kql[i + 1] === '/') {
      while (i < kql.length && kql[i] !== '\n') { out[i] = ' '; i++; }
    }
  }
  return out.join('');
}

/**
 * Refuse KQL that reaches OUT of the database it is executed against.
 *
 * Pinning the `database` argument of `executeQuery` is NOT sufficient on its
 * own: KQL's `database('X')` and `cluster('Y').database('X')` qualifiers let a
 * query body address any database the connection's identity can reach — which,
 * for the Console UAMI on the shared cluster, is all of them. Any route that
 * runs caller-authored KQL must call this.
 *
 * SCANNED TWICE, and the union is refused. The comment-stripped copy catches
 * `database // x\n('victim')`; the RAW copy catches the opposite failure — if
 * the stripper ever mis-detects a string and blanks real code, the raw scan
 * still sees the qualifier. Both directions fail closed, so a bug in the
 * stripper can only produce a false REFUSAL, never a false pass.
 *
 * Deliberately a REFUSAL, not a rewrite: silently stripping a qualifier would
 * change what the user asked for and hand back results for a different table.
 *
 * DEFENCE IN DEPTH, not the primary control. The primary control is that the
 * database is resolved from the item; this closes the raw-KQL escape hatch on
 * top of it.
 */
export function crossDatabaseReference(kql: string): string | null {
  const re = /\b(?:database|cluster)\s*\(/i;
  for (const text of [kql, blankKqlLineComments(kql)]) {
    const m = re.exec(text);
    if (m) return m[0].replace(/\s*\($/, '').replace(/\s+/g, '');
  }
  return null;
}

/**
 * #5614 - the narrower guard for a surface that LEGITIMATELY lets KQL name a
 * database (the KQL database editor's own query box): refuse KQL that reaches a
 * `loomws_*` database other than `workspaceId`'s own - `database('loomws_<B>')`,
 * `cluster('...').database('loomws_<B>')` - and refuse a `database(...)` whose
 * argument is not a plain string literal (it cannot be verified, so it is not
 * allowed: fail closed). Scans the raw text AND the comment-blanked copy, like
 * {@link crossDatabaseReference}. Returns the offending database text, or null.
 */
export function foreignWorkspaceDatabaseReference(kql: string, workspaceId: unknown): string | null {
  const re = /\bdatabase\s*\(\s*(?:(['"])((?:(?!\1).)*)\1\s*\)|([^)]*)\)?)/gi;
  for (const text of [kql, blankKqlLineComments(kql)]) {
    for (const m of text.matchAll(re)) {
      if (m[1] !== undefined) {
        if (isForeignWorkspaceDatabase(m[2], workspaceId)) return m[2];
      } else {
        const arg = (m[3] ?? '').trim();
        // Not a string literal: it could build `loomws_<B>` at parse time.
        if (/loomws_/i.test(arg) || !/^\s*$/.test(arg)) return arg || '(empty)';
      }
    }
  }
  return null;
}

/** The 403 a route returns when caller-authored KQL reaches another database. */
export function crossDatabaseRefused(qualifier: string, database: string): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error:
        `KQL '${qualifier}(...)' qualifiers are not allowed here — this surface runs against ` +
        `the database bound to this item ("${database}") only. Remove the ${qualifier}() reference, ` +
        'or open the KQL database item that owns the other database and query it there.',
    },
    { status: 403 },
  );
}
