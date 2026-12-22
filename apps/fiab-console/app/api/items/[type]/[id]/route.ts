import { NextRequest, NextResponse } from 'next/server';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import type { SessionPayload } from '@/lib/auth/session';
import crypto from 'node:crypto';
import { auditLogContainer, itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { apiError } from '@/lib/api/respond';
import { recordItemOpen } from '@/lib/items/record-open';
import { assertNoServerOwnedStateChange, carryServerDerivedScope, ServerOwnedStateError } from '@/app/api/items/_lib/item-crud';
import { withSession } from '@/lib/api/route-toolkit';
import { teardownForItemDelete } from '@/lib/azure/item-teardown-registry';
import { healthTenantDeleteGate } from '@/app/api/items/_lib/health-tenant-delete';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * #3941 review - A ROUTE CEILING ABOVE THE GROUP WALK.
 *
 * This route's authorization moved from an owner-only point read to
 * `authorizeItemWorkspace`. The owner fast path short-circuits, so a caller who
 * created the workspace pays nothing new - but the population this migration
 * newly ADMITS (non-owner ACL members and tenant admins) is exactly the one
 * that falls through to `resolveEffectiveRole`, which walks group assignments
 * SEQUENTIALLY with no walk-wide ceiling (#3834). 71 other console routes
 * declare a bound; not one of these ten did, so the widening landed on the
 * routes with no ceiling at all.
 *
 * WHAT THIS DOES AND DOES NOT ESTABLISH (deploy-integrity.md R7): it DECLARES a
 * bound - it does not, on this deployment, enforce one, and the earlier wording
 * here ("it bounds the REQUEST") asserted an effect that was not established
 * (#4357 review item 3). `maxDuration` is a build-time segment config: measured
 * in next@15.5.21, every reference under `node_modules/next/dist` sits in
 * `build/` (segment-config collection, the build manifest, the types plugin) or
 * in typegen - nothing under `next/dist/server` reads it on the request path, so
 * the standalone server this console ships as does not cut the request off at
 * 60s. Enforcement belongs to the hosting platform, and that the console's
 * Container Apps runtime performs it was NOT established. What the line does buy
 * is the declared bound the house convention expects - 71 other console routes
 * carry one and not one of these ten did - so any platform that does read it
 * bounds these routes like the rest. It does not bound the group walk either
 * way: #3834 is still open.
 */
export const maxDuration = 60;

function err(error: string, status: number, code?: string) {
  return apiError(error, status, code === undefined ? undefined : { code });
}

/**
 * Find an item by id (cross-partition) + AUTHORIZE the caller against its
 * parent workspace.
 *
 * #3941 — MIGRATED to `authorizeItemWorkspace`, which is the widening the four
 * deferrals recorded here previously said needed its own PR. This is that PR.
 *
 * WHAT CHANGES, stated plainly because it is an access change: this route backs
 * GET, PATCH and DELETE for EVERY item type that has no dedicated
 * `[id]/route.ts`. Before, all three verbs were limited to the workspace
 * CREATOR — `workspaces` is partitioned on `/tenantId`, which stores the
 * creator's oid, so `ws.item(workspaceId, callerOid)` could only answer "did
 * you CREATE this workspace?". Now GET admits any workspace role
 * (`allowReadRoles: true`) and PATCH/DELETE admit WRITE-capable roles
 * (Owner/Admin/Member) plus a tenant admin, exactly as `authorizeWorkspace`
 * defines them. The owner fast path inside the resolver is the same point read
 * this function used to do, so for any item row carrying a workspaceId no caller
 * who could reach an item before loses access — the set GROWS, and DELETE grows
 * with it.
 *
 * THE ONE NON-MONOTONE DIRECTION IS CLOSED IN THIS FILE (#4357 review item 4;
 * disclosed as an accepted widening in review item 2, now fixed rather than
 * disclosed). When an item row's `workspaceId` is FALSY,
 * `authorizeItemWorkspace` resolves no workspace and returns null — an ALLOW the
 * role resolver never sees (workspace-guard.ts, the `if (!workspaceId) return
 * null` prologue), and one intended for an id that names NO item anywhere. The
 * owner-only point read this replaced did
 * `ws.item(item.workspaceId, tenantId).read()`, which on a falsy id 404s or
 * throws, so the helper REFUSED. That row shape would therefore have moved from
 * refuse to proceed, so `loadItem` below refuses it EXPLICITLY before the ladder
 * runs and this route's access change is a widening in one direction only.
 * `items` is partitioned on `/workspaceId` (cosmos-client.ts) so such a row is
 * close to unreachable — but that is a durability argument, not an
 * authorization one, which is why it is fixed here rather than argued away.
 * The shared helper's ALLOW is UNCHANGED and still applies to its other
 * importers; only these ten routes are covered. Pinned by
 * `app/api/items/[type]/[id]/__tests__/workspace-authz.test.ts`, which reds if
 * the line is removed.
 *
 * The refusal wording is deliberately split; see the comment on the `denied`
 * branch below.
 */
async function loadItem(
  itemId: string,
  type: string,
  session: SessionPayload,
  // #3941 review - NAMED, not a bare positional boolean. This argument
  // selects the AUTHORIZATION scope: `true` admits read-only workspace
  // roles, `false` restricts to the write-capable ones. As a positional
  // `boolean` a transposed argument would silently widen a mutation with no
  // compiler complaint, and every call site read `..., session, { allowReadRoles: false })` with
  // nothing on screen saying which way `false` pointed.
  { allowReadRoles }: { allowReadRoles: boolean },
): Promise<{ item: WorkspaceItem | null; denied: NextResponse | null }> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: 'SELECT * FROM c WHERE c.id = @id AND c.itemType = @t',
      parameters: [
        { name: '@id', value: itemId },
        { name: '@t', value: type },
      ],
    })
    .fetchAll();
  const item = resources[0];
  if (!item) return { item: null, denied: null };
  // #4357 review 4 — the item EXISTS but names no workspace, so there is nothing
  // to authorize against. Refuse here: handing it to `authorizeItemWorkspace`
  // would hit that helper's `if (!workspaceId) return null` prologue, and `null`
  // is the ALLOW. Collapsing to the route's own not-found keeps the wording its
  // clients already render, and matches what the replaced owner-only point read
  // did on a falsy partition key. See the docblock above.
  if (!item.workspaceId) return { item: null, denied: null };
  // Verify tenant ownership via parent workspace
  // #3941 - the canonical ladder, replacing the owner-only partition point read
  // this helper used to do. `workspaces` is partitioned on `/tenantId`, which
  // holds the workspace CREATOR's oid, so `ws.item(workspaceId, callerOid)`
  // could only answer "did YOU create this workspace?" - it refused tenant
  // admins and shared-ACL members on every item type with no dedicated route
  // (the #2941/#2942 defect). `authorizeItemWorkspace` answers "may you ACCESS
  // it?", scoped: read roles for GET, write-capable only for the mutations.
  const denied = await authorizeItemWorkspace(session, {
    workspaceId: item.workspaceId,
    itemId,
    itemType: type,
    allowReadRoles,
    notFound: 'Item not found',
  });
  // An ORDINARY refusal (404) collapses to `null` so the route keeps its own
  // not-found wording, which is what its clients already render. The 409
  // `tenant_unconfirmed` refusal does NOT: flattening it into "item not found"
  // would state that the item does not exist, which the code did not establish
  // - the workspace document WAS read and the admin rights ARE real
  // (deploy-integrity.md R7). It is handed back for the route to return.
  if (denied) return { item: null, denied: denied.status === 404 ? null : denied };
  return { item, denied: null };
}

/**
 * Route-toolkit: `withSession` (R1/R3), migrated by hand — the codemod refuses
 * this file ("getSession() without the exact 401 guard") because the 401 body
 * was `err('Unauthorized', 401, 'unauthorized')`.
 *
 * ONE DISCLOSED DELTA, stated rather than implied: the toolkit's 401 is
 * `apiUnauthorized()` → `{ ok:false, error:'unauthenticated' }`, so the body
 * text changes and the `code:'unauthorized'` field is dropped. Grepped before
 * making the change: no client, hook, or test in this app branches on that
 * code, and no test asserts this route's 401 body. AUTHORIZATION is unchanged —
 * same `getSession()`, same refusal. Session resolution also now precedes param
 * resolution (auth-first), which is the stricter ordering.
 *
 * `loadItem`'s workspace ownership check below is DELIBERATELY untouched: see
 * the note on it.
 */
export const GET = withSession<{ type: string; id: string }>(async (
  _req: NextRequest,
  { session, params },
) => {
  try {
    const { item, denied } = await loadItem(params.id, params.type, session, { allowReadRoles: true });
    if (denied) return denied;
    if (!item) return err('Item not found', 404, 'not_found');
    // Feed "Recent": record the open (throttled, best-effort — never blocks).
    await recordItemOpen(
      { oid: session.claims.oid, upn: session.claims.upn },
      { id: item.id, itemType: params.type, workspaceId: item.workspaceId },
    );
    return NextResponse.json(item);
  } catch (e: any) {
    return err(e?.message || 'Failed to fetch item', 500, 'cosmos_error');
  }
});

export const PATCH = withSession<{ type: string; id: string }>(async (
  req: NextRequest,
  { session, params },
) => {
  let body: any;
  try { body = await req.json(); } catch { return err('Invalid JSON', 400, 'bad_json'); }
  try {
    const { item, denied } = await loadItem(params.id, params.type, session, { allowReadRoles: false });
    if (denied) return denied;
    if (!item) return err('Item not found', 404, 'not_found');
    const nextState = 'state' in body && body.state && typeof body.state === 'object' ? body.state : item.state;
    // #3611 — this route serves EVERY item type that has no dedicated
    // `[id]/route.ts`, including `lakehouse-shortcut` (whose own route.ts has
    // no `[id]` segment, so `/api/items/lakehouse-shortcut/<id>` can only match
    // this pattern — the two patterns differ in segment count, so no
    // static-vs-dynamic precedence question arises). `state` is written
    // wholesale, so without this check any authenticated user could point a
    // shortcut they own at a platform Key Vault secret and then delete it, or
    // point `engineObject` at arbitrary SQL. Reject-on-change: a body that
    // round-trips these keys unchanged, or omits them, is unaffected.
    try {
      assertNoServerOwnedStateChange(nextState, item.state);
    } catch (e: any) {
      if (e instanceof ServerOwnedStateError) return err(e.message, 400, 'server_owned_state');
      throw e;
    }
    // #4619 — the assert permits OMISSION, and `state` is replaced WHOLESALE
    // below, so a body that merely LEAVES OUT a server-derived key DELETES it.
    // That is the bypass, and this route is where it mattered most: `lakehouse`
    // has no `[id]/route.ts` of its own, so `PATCH /api/items/lakehouse/<id>`
    // lands HERE, and `resolveLakehouseAbfss` is the reader that derives a path
    // scope from the keys a wholesale replace would drop. ONE request could edit
    // `state.ownedContainers` AND drop `state.provisioning` + `state.storageAccount`,
    // leaving the resolver's branches 1/2/2b with nothing and falling it through
    // to a container the same request supplied.
    //
    // Assert FIRST (an attempted CHANGE stays a 400, never a silent
    // substitution), carry SECOND (an OMISSION preserves instead of deleting).
    // The sibling at `cosmos-items/[type]/[id]` carries in the same order; this
    // route builds and writes its own `next` rather than going through
    // `updateOwnedItem`, so the helper-level carry does NOT reach it and the
    // call has to be here. Review measured that gap at head `e57be98c`.
    const carriedState = nextState && typeof nextState === 'object'
      ? carryServerDerivedScope(nextState as Record<string, unknown>, item.state)
      : nextState;
    const next: WorkspaceItem = {
      ...item,
      displayName: typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : item.displayName,
      description: 'description' in body ? (body.description?.trim() || undefined) : item.description,
      state: carriedState,
      updatedAt: new Date().toISOString(),
    };
    const items = await itemsContainer();
    const { resource } = await items.item(item.id, item.workspaceId).replace<WorkspaceItem>(next);
    return NextResponse.json(resource);
  } catch (e: any) {
    return err(e?.message || 'Failed to update item', 500, 'cosmos_error');
  }
});

export const DELETE = withSession<{ type: string; id: string }>(async (
  _req: NextRequest,
  { session, params },
) => {
  try {
    const { item, denied } = await loadItem(params.id, params.type, session, { allowReadRoles: false });
    if (denied) return denied;
    if (!item) return err('Item not found', 404, 'not_found');
    // #5942 — a health tenant is destroyed before any teardown or delete.
    const health = await healthTenantDeleteGate(item, session);
    if (health.refusal) return health.refusal;
    // #5046 — tear down the backing Azure resource(s) the item's state RECORDS
    // BEFORE the doc goes (the refs live on it). `loadItem` above already
    // required a write-capable workspace role (Owner/Admin/Member or tenant
    // admin; `allowReadRoles:false`), so a Reader cannot reach this teardown.
    // The Cosmos delete proceeds even when teardown failed: the response then
    // carries `warning` + `teardown.orphans` so nothing is lost silently (see
    // lib/azure/item-teardown-registry.ts for the decision record).
    const teardown = await teardownForItemDelete(
      {
        id: item.id,
        workspaceId: item.workspaceId,
        itemType: params.type,
        displayName: item.displayName,
        state: (item.state ?? null) as Record<string, unknown> | null,
      },
      session.claims.oid,
    );
    const items = await itemsContainer();
    await items.item(item.id, item.workspaceId).delete();
    return NextResponse.json({
      ok: true,
      teardown,
      ...(health.destroyJobId ? { destroyJobId: health.destroyJobId } : {}),
      ...(teardown.warning ? { warning: teardown.warning } : {}),
    });
  } catch (e: any) {
    return err(e?.message || 'Failed to delete item', 500, 'cosmos_error');
  }
});
