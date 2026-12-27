/**
 * Which Synapse SQL database a request for an item may use.
 *
 * A warehouse, a dedicated pool and a serverless pool item share one Synapse
 * workspace, which the Console opens with its own identity. So a route:
 *
 *   1. needs access to the item: {@link guardSynapseItemRequest}. A read needs any
 *      role in the workspace of the item, a change a role that can write. With
 *      `itemGrants` a grant on the item itself counts too. An id that names no item is refused.
 *   2. uses the database that belongs to the item, or one of an item in the same
 *      workspace: {@link scopeSynapseDatabase}. Any other is refused, never
 *      replaced.
 *   3. inside the shared pool, takes SQL that the caller writes and files that they
 *      load from the Scale role only, and names one table only for an item that
 *      recorded it (`lib/api/shared-pool-access.ts`).
 *
 * A dedicated pool has no names in three parts and no USE, so the database of the
 * connection is the one a statement reads. Serverless SQL can name another
 * database or a file, so its routes check the text of a query
 * (`synapse-serverless-sql-pool/_lib/query-scope.ts`).
 */
import { NextResponse } from 'next/server';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { apiServerError } from '@/lib/api/respond';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { cosmosIdFromLoomId } from '@/app/api/items/_lib/loom-content-id';
import type { WorkspaceItem } from '@/lib/types/workspace';

/**
 * A Synapse database name RESOLVED FROM AN ITEM or admitted by
 * {@link scopeSynapseDatabase} — never a raw request value.
 *
 * The brand's bound is the SAME one `_lib/adx-item-scope.ts` records against
 * itself and it is repeated here rather than assumed known: it catches a
 * re-point that KEEPS the annotation (`const db: SynapseScopedDatabase = raw` →
 * `tsc` exit 2) and does NOT catch one that drops it (`const db = raw` → exit 0),
 * because the inferred type is plain `string`. Both are the same defect. The
 * route tests are the control that actually holds; this raises the cost of the
 * cheapest edit and nothing more.
 */
export type SynapseScopedDatabase = string & { readonly __synapseScoped: unique symbol };

/** The single trusted construction point for {@link SynapseScopedDatabase}. */
function scoped(name: string): SynapseScopedDatabase {
  return name as SynapseScopedDatabase;
}

/**
 * Item types whose Cosmos `state` names a Synapse SQL database this workspace
 * owns. Kept explicit (rather than "every item") so an unrelated item type
 * cannot widen a workspace's Synapse scope by happening to carry a `database`
 * field. (ADX scope no longer uses a type list: it is the item's own resolved database, see `workspaceAdxScope`.)
 */
export const SYNAPSE_BACKED_ITEM_TYPES = [
  'warehouse',
  'synapse-dedicated-sql-pool',
  'synapse-serverless-sql-pool',
  'lakehouse',
  'semantic-model',
] as const;

type SynapseBackedItemType = (typeof SYNAPSE_BACKED_ITEM_TYPES)[number];

/**
 * The env-pinned dedicated pool database, read WITHOUT throwing.
 *
 * `synapse-sql-client.dedicatedTarget()` throws when `LOOM_SYNAPSE_DEDICATED_POOL`
 * is unset, and this module is on the authorization path: a config gap must not
 * turn into an unhandled 500 that a caller can distinguish from a denial. An
 * unset pool yields `''`, which {@link scopeSynapseDatabase} treats as "the item
 * declares no database", so a blank request still falls through to the route's
 * own `dedicatedTarget()` call and that route's own honest error.
 */
function envPoolDatabase(): string {
  return (process.env.LOOM_SYNAPSE_DEDICATED_POOL || '').trim();
}

/** The database in the item's own install receipt, which only the server writes. */
function receiptDatabase(item: Pick<WorkspaceItem, 'state'> | null | undefined): string {
  const prov = (item?.state as Record<string, any> | undefined)?.provisioning;
  const database = prov?.status === 'created' || prov?.status === 'exists' ? prov.secondaryIds?.database : undefined;
  return typeof database === 'string' ? database.trim() : '';
}

/**
 * The database that belongs to this item alone: the one in its receipt, unless
 * the deployment shares it (the dedicated pool and the lakehouse database). Loom
 * has no record of who owns a table in a shared one.
 */
export function ownSynapseDatabase(item: Pick<WorkspaceItem, 'state'>): string | null {
  const database = receiptDatabase(item);
  const shared = ['master', envPoolDatabase(), (process.env.LOOM_SYNAPSE_LAKEHOUSE_DB || 'loom_lakehouse').replace(/[^A-Za-z0-9_]/g, '_')];
  return database && !shared.some((s) => s.toLowerCase() === database.toLowerCase()) ? database : null;
}

/**
 * Resolve the Synapse database an item is bound to — the item's OWN
 * declaration, never a request body.
 *
 * Returns **null** for an item whose `itemType` this module does not model.
 * That case is real and was found in review: `guardSynapseItemRequest` is
 * deliberately reused as the backend-agnostic Layer-1 guard by
 * `[type]/[id]/{optimize,statistics}`, `databricks-sql-warehouse/[id]/ctas` and
 * `semantic-model/[id]/refresh-policy`. Those items are NOT Synapse-backed, so
 * resolving them to the env-pinned Synapse pool would hand a future maintainer
 * reading `guard.ctx.database` a **Databricks item pointed at a Synapse
 * database, with no error**. Null makes that unrepresentable instead of silent;
 * no shipped handler reads the field today, and the ones that need a database
 * (`warehouse|synapse-dedicated-sql-pool/[id]/query`) are inside the set.
 *
 * Resolution order otherwise mirrors what the PLATFORM itself writes and reads:
 *   `state.provisioning.secondaryIds.database` — what `warehouseProvisioner`
 *       records on a successful install (`{ backend, database: target.database }`).
 *   the env-pinned pool — the unchanged default every Synapse route already uses
 *       when an item declares nothing.
 *
 * `state.database` and `state.databaseName` are not read: anyone who can edit the
 * item can write them, so they are no record of which database it owns.
 */
export function resolveItemSynapseDatabase(
  item: Pick<WorkspaceItem, 'state'> & { itemType?: string } | null | undefined,
): SynapseScopedDatabase | null {
  const itemType = item?.itemType;
  if (typeof itemType === 'string' && !SYNAPSE_BACKED_ITEM_TYPES.includes(itemType as SynapseBackedItemType)) {
    return null;
  }
  const recorded = receiptDatabase(item);
  if (recorded) return scoped(recorded);
  return scoped(envPoolDatabase());
}

/**
 * The set of Synapse databases reachable from `item`'s OWN WORKSPACE — its own
 * bound database plus every database bound to a Synapse-backed sibling there.
 *
 * FAILS CLOSED: if the sibling query throws, the scope degrades to the item's own
 * database rather than widening. An unverifiable database is not an authorized
 * one.
 */
export async function workspaceSynapseScope(item: WorkspaceItem): Promise<Set<string>> {
  const scope = new Set<string>();
  const own = resolveItemSynapseDatabase(item);
  if (own) scope.add(own);
  try {
    const items = await itemsContainer();
    const { resources } = await items.items
      .query<WorkspaceItem>(
        {
          query:
            'SELECT * FROM c WHERE c.workspaceId = @w AND ARRAY_CONTAINS(@types, c.itemType)',
          parameters: [
            { name: '@w', value: item.workspaceId },
            { name: '@types', value: [...SYNAPSE_BACKED_ITEM_TYPES] },
          ],
        },
        { partitionKey: item.workspaceId },
      )
      .fetchAll();
    for (const sibling of resources) {
      const db = resolveItemSynapseDatabase(sibling);
      if (db) scope.add(db);
    }
  } catch {
    /* fail closed — the item's own database only */
  }
  return scope;
}

/**
 * The route `[id]` an UNSAVED editor carries. `/items/<type>/new` is the create
 * page (`app/items/[type]/[id]/page.tsx:100  const isNew = id === 'new'`), so
 * `[id]` is the literal string `new` until the item is first saved.
 *
 * It can NEVER collide with a real item: `createOwnedItem` mints ids with
 * `crypto.randomUUID()` (`_lib/item-crud.ts:467`, and :275 records the same
 * invariant), so special-casing it downgrades nothing. Match it EXACTLY — a
 * substring or prefix test would let a real id skip the ownership check.
 *
 * WHY A ROUTE NEEDS IT. {@link guardSynapseItemRequest} FAILS CLOSED on an id
 * that names no item — correctly — so an unsaved item 404s, and the editors
 * render a 404 as a RED error banner on a freshly created item. That is a dead
 * end (`auto-bind-by-default.md`) and a day-one error state (`ux-baseline.md`,
 * "new-item first-open is clean"), and it is the defect review caught in #3648.
 * A route reachable at `/items/<type>/new` must therefore short-circuit to its
 * OWN honest gate BEFORE the guard runs — never after it, and never by
 * loosening the guard.
 *
 * #3648 introduced this constant as a file-local `const` in
 * `[type]/[id]/sql-security/route.ts`; this is the shared home for the routes
 * that adopted it afterwards. That file still carries its own copy — collapsing
 * the two is a follow-up, deliberately not folded into a security fix.
 */
export const UNSAVED_ITEM_ID = 'new';

/** Result of {@link guardSynapseItemRequest}: a ready context or the response to return. */
export type SynapseItemGuardResult =
  | { ctx: SynapseItemContext; res?: undefined }
  | { ctx?: undefined; res: NextResponse };

export interface SynapseItemContext {
  session: SessionPayload;
  /** The authorized route item. */
  item: WorkspaceItem;
  /**
   * The database resolved FROM THE ITEM. Never a request-body value, and
   * **null** for an item type this module does not model — see
   * {@link resolveItemSynapseDatabase}. Read it only on a Synapse-backed route.
   *
   * `semantic-model` IS in the modelled set (the Loom-native tabular layer sits
   * over the warehouse/lakehouse per `no-fabric-dependency.md`), so this field
   * is a SYNAPSE database for that type — it is NOT the Azure Analysis Services
   * database `semantic-model/[id]/refresh-policy` talks to. That route does not
   * read it.
   */
  database: SynapseScopedDatabase | null;
}

/**
 * Load the route item by (id, itemType) WITHOUT authorizing — answers only
 * "which item is this". Cross-partition by design: a foreign item must still be
 * FOUND, otherwise it would resolve to "no item" and fall through unscoped.
 */
export async function loadSynapseItemRaw(itemId: string, itemType: string): Promise<WorkspaceItem | null> {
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

export interface SynapseItemGuardOpts {
  /** Route `[id]`. */
  itemId: string;
  /** Cosmos `itemType` of the route's item family. */
  itemType: string;
  /** The route's existing not-found wording, so editor handling is unchanged. */
  notFound: string;
  /** Read-only handlers opt in; anything that mutates Synapse must NOT pass it. */
  allowReadRoles?: boolean;
  /**
   * A grant on the item itself counts as well as a role in its workspace. Only
   * for a route that uses nothing else of the workspace: not one that takes a
   * `database`, whose choice is every database there.
   */
  itemGrants?: boolean;
  /** A caller-supplied workspace id, when the route accepts one. */
  workspaceId?: string | null;
}

/**
 * Session → workspace authorization → the item → its bound database.
 *
 * Returns either `{ ctx }` (proceed) or `{ res }` (return this response
 * verbatim) — the same two-shape contract `_lib/adx-item-scope.ts` uses.
 *
 * The FAIL-SAFE ENVELOPE is deliberate and is the lesson #3614's M22/M23 pair
 * recorded: this guard reaches COSMOS, a dependency the handlers adopting it did
 * not previously have, so a Cosmos throw would otherwise surface as Next's
 * generic HTML 500 which the editors' `await r.json()` cannot parse. It can only
 * ever produce a DENIAL — the catch returns the `{ res }` half, never `{ ctx }` —
 * so it is fail-closed by construction and cannot convert an authorization error
 * into an authorization pass.
 */
export async function guardSynapseItemRequest(
  opts: SynapseItemGuardOpts,
): Promise<SynapseItemGuardResult> {
  const session = getSession();
  if (!session) {
    return { res: NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 }) };
  }
  try {
    const denied = await authorizeItemWorkspace(session, {
      workspaceId: opts.workspaceId ?? null,
      itemId: opts.itemId,
      itemType: opts.itemType,
      ...(opts.allowReadRoles ? { allowReadRoles: true } : {}),
      notFound: opts.notFound,
    });
    if (denied) {
      const access = opts.itemGrants && denied.status === 404 ? await resolveItemAccessByOid(session, cosmosIdFromLoomId(opts.itemId), opts.itemType) : null;
      if (!access || !(opts.allowReadRoles || access.canWrite)) return { res: denied };
    }

    const item = await loadSynapseItemRaw(opts.itemId, opts.itemType);
    if (!item) {
      // FAIL CLOSED. `authorizeItemWorkspace` returns null (= allow) for an id
      // naming no item of this type; with no item there is no scope to bind a
      // database to, so proceeding would run unbound on the shared pool.
      return { res: NextResponse.json({ ok: false, error: opts.notFound }, { status: 404 }) };
    }
    return { ctx: { session, item, database: resolveItemSynapseDatabase(item) } };
  } catch (e) {
    return { res: apiServerError(e) };
  }
}

/** The resolution of a caller-chosen database against an item's workspace scope. */
export type ScopedSynapseDatabase =
  | { ok: true; database: SynapseScopedDatabase }
  | { ok: false; status: number; error: string };

/**
 * T-SQL database identifiers. Deliberately narrower than sysname: a Synapse
 * database name reaches the TDS connection string, so anything outside the
 * documented identifier charset is refused rather than escaped.
 */
const DB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_\-. ]{0,126}$/;

/**
 * Validate a caller-chosen database against an item's workspace scope.
 * Returns the safe database name, or the response the route should return.
 *
 * Blank resolves to the item's own bound database — the editors send no
 * `database` on the default path, so nothing that worked stops working.
 */
export async function scopeSynapseDatabase(
  item: WorkspaceItem,
  requested: unknown,
  scopeSet?: Set<string>,
): Promise<ScopedSynapseDatabase> {
  const asked = typeof requested === 'string' ? requested.trim() : '';
  if (!asked) {
    const own = resolveItemSynapseDatabase(item);
    if (own === null) {
      // FAIL CLOSED. Unreachable from any shipped route (only Synapse-backed
      // handlers call this), but a non-Synapse item asking for a Synapse
      // database has no correct answer and must not silently get the shared pool.
      return {
        ok: false,
        status: 400,
        error: `item type "${item.itemType}" is not backed by a Synapse SQL database.`,
      };
    }
    return { ok: true, database: own };
  }
  if (!DB_NAME_RE.test(asked)) {
    return { ok: false, status: 400, error: 'database is not a valid Synapse SQL database name.' };
  }
  const allowed = scopeSet ?? (await workspaceSynapseScope(item));
  if (!allowed.has(asked)) {
    return {
      ok: false,
      status: 403,
      error:
        `database "${asked}" is not bound to any item in this workspace. ` +
        `This workspace can address: ${[...allowed].sort().join(', ') || '(none)'}. ` +
        'Open the item that owns the other database and query it there.',
    };
  }
  // Admitted against the workspace's own bound set — the ONLY place a
  // caller-supplied string becomes a SynapseScopedDatabase.
  return { ok: true, database: scoped(asked) };
}
