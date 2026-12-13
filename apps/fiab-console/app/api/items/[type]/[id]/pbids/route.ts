/**
 * GET /api/items/[type]/[id]/pbids
 *
 * One-click "Open in Power BI Desktop" — returns a valid Power BI Desktop
 * connection file (.pbids) that, when opened, launches Power BI Desktop already
 * pointed at the Loom item's underlying AZURE endpoint. NO Microsoft Fabric /
 * Power BI service dependency (per no-fabric-dependency.md): the file targets the
 * item's surfaced Synapse SQL / Azure SQL (TDS), Azure Analysis Services
 * (analysis-services), or Azure Data Explorer (azure-data-explorer) endpoint
 * directly. This is the Azure-native bridge — distinct from the opt-in
 * Power-BI-service "Open in Power BI" (webUrl) buttons.
 *
 *   Reply (success): the .pbids JSON body with
 *     content-type: application/json
 *     content-disposition: attachment; filename="<itemName>.pbids"
 *   Reply (gate):    412 { ok:false, code:'endpoint_not_resolvable', missing, error }
 *                    naming the missing endpoint/env var (per no-vaporware.md) —
 *                    an honest gate, NOT a broken download.
 *
 * Query: ?mode=import|directQuery  (optional; tds + adx honor it, AS ignores it).
 *
 * The .pbids carries NO credentials — Power BI Desktop prompts for the user's
 * Entra sign-in on open and the Navigator picks tables/model.
 */

import { trimEdges } from '@/lib/util/trim';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import type { SessionPayload } from '@/lib/auth/session';
import { NextRequest, NextResponse } from 'next/server';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  buildPbids,
  serializePbids,
  normalizeMode,
  PbidsError,
  type PbidsItemKind,
  type PbidsSource,
} from '@/lib/azure/pbids';
import { serverlessEndpoint, dedicatedTarget } from '@/lib/azure/synapse-sql-client';
import { clusterUri, normalizeClusterUri } from '@/lib/azure/kusto-client';
import { adxDatabaseOfLoadedItem, refuseLoadedItemDatabase } from '@/app/api/items/_lib/adx-loaded-item-db';
import { apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';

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

/** Item types this route can emit a .pbids for, mapped to a PBIDS kind. */
const SUPPORTED: Record<string, PbidsItemKind> = {
  lakehouse: 'lakehouse',
  warehouse: 'warehouse',
  'sql-database': 'sql-database',
  'mirrored-database': 'mirrored-database',
  'mirrored-databricks': 'mirrored-databricks',
  'mirrored-catalog': 'mirrored-catalog',
  'semantic-model': 'semantic-model',
  'kql-database': 'kql-database',
  eventhouse: 'eventhouse',
};

function gate(missing: string, error: string) {
  return NextResponse.json({ ok: false, code: 'endpoint_not_resolvable', missing, error }, { status: 412 });
}

/**
 * Find an item by id (cross-partition) + AUTHORIZE the caller against its parent
 * workspace through the canonical ladder (#3941). Read-scoped for GET, write-
 * scoped for every mutating verb. This REPLACES an owner-only partition point
 * read that admitted only the workspace CREATOR, so for any item row carrying a
 * workspaceId the admitted set GROWS: tenant admins and shared-ACL members with
 * the right role now pass.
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

function pick(state: any, keys: string[]): string {
  for (const k of keys) {
    const v = state?.[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function safeFilename(name: string): string {
  const base = trimEdges((name || 'data-source').replace(/[^A-Za-z0-9 ._-]+/g, '_').replace(/\s+/g, '-'), '._-').slice(0, 80);
  return `${base || 'data-source'}.pbids`;
}

/**
 * Resolve the surfaced endpoint for the item and return the normalized
 * {@link PbidsSource}, or a NextResponse gate when the endpoint isn't resolvable.
 */
function resolveSource(kind: PbidsItemKind, item: WorkspaceItem, mode: PbidsSource['mode']): PbidsSource | NextResponse {
  const state = (item as any).state || {};

  // ── TDS family ──────────────────────────────────────────────────────────────
  if (kind === 'lakehouse') {
    // Lakehouse SQL analytics endpoint = the Synapse Serverless FQDN (OPENROWSET
    // over the Delta tables). Azure-native default — no Fabric SQL endpoint.
    try {
      const server = serverlessEndpoint();
      const database = pick(state, ['serverlessDatabase', 'sqlDatabase', 'database', 'databaseName']);
      return { kind, server, database, mode };
    } catch {
      return gate(
        'LOOM_SYNAPSE_WORKSPACE',
        'No Synapse Serverless SQL endpoint is configured for the lakehouse. Set LOOM_SYNAPSE_WORKSPACE to the Synapse workspace whose -ondemand endpoint serves OPENROWSET over the lakehouse Delta tables, then retry.',
      );
    }
  }
  if (kind === 'warehouse') {
    try {
      const t = dedicatedTarget();
      return { kind, server: t.server, database: t.database, mode };
    } catch {
      return gate(
        'LOOM_SYNAPSE_WORKSPACE / LOOM_SYNAPSE_DEDICATED_POOL',
        'No Synapse Dedicated SQL pool endpoint is configured for the warehouse. Set LOOM_SYNAPSE_WORKSPACE and LOOM_SYNAPSE_DEDICATED_POOL, then retry.',
      );
    }
  }
  if (kind === 'sql-database' || kind === 'mirrored-database' || kind === 'mirrored-databricks' || kind === 'mirrored-catalog') {
    const server = pick(state, [
      'sqlServerFqdn', 'serverFqdn', 'fullyQualifiedDomainName', 'sqlEndpoint', 'sqlFqdn', 'endpoint', 'server',
    ]);
    if (!server) {
      return gate(
        'state.sqlServerFqdn',
        `No SQL endpoint is surfaced on this ${kind}. The item must carry its SQL server FQDN (state.sqlServerFqdn) before a .pbids can target it.`,
      );
    }
    const database = pick(state, ['database', 'databaseName', 'sqlDatabase']) || item.displayName;
    return { kind, server, database, mode };
  }

  // ── analysis-services (semantic model) ───────────────────────────────────────
  if (kind === 'semantic-model') {
    const xmlaServer = pick(state, ['aasServer', 'xmlaServer', 'asazureServer']) || (process.env.LOOM_AAS_SERVER || '').trim();
    if (!xmlaServer) {
      return gate(
        'state.aasServer / LOOM_AAS_SERVER',
        'No Analysis Services (XMLA) endpoint is bound. Set state.aasServer (e.g. asazure://<region>.asazure.windows.net/<server>) on this semantic model, or configure LOOM_AAS_SERVER, then retry.',
      );
    }
    const database = pick(state, ['aasDatabase', 'aasModel', 'model', 'database', 'databaseName'])
      || (process.env.LOOM_AAS_MODEL || process.env.LOOM_AAS_DATABASE || '').trim();
    return { kind, xmlaServer, database, mode };
  }

  // ── azure-data-explorer (kql-database / eventhouse) ──────────────────────────
  if (kind === 'kql-database' || kind === 'eventhouse') {
    const cluster = normalizeClusterUri(pick(state, ['clusterUri', 'cluster', 'queryUri'])) || clusterUri();
    if (!cluster) {
      return gate(
        'LOOM_KUSTO_CLUSTER_URI',
        'No Azure Data Explorer cluster is configured. Set LOOM_KUSTO_CLUSTER_URI to the ADX cluster URI, then retry.',
      );
    }
    // #5614: the database is the item's own recorded one, not a writable name; a
    // name the item has no record of (or another workspace's) is refused.
    const target = adxDatabaseOfLoadedItem(item);
    if (!target.ok) return refuseLoadedItemDatabase(target);
    return { kind, cluster, database: target.database, mode };
  }

  return gate('kind', `Unsupported item kind for .pbids: ${kind}`);
}

export const GET = withSession<{ type: string; id: string }>(async (req: NextRequest, { session, params }) => {

  const { type, id } = params;
  const kind = SUPPORTED[type];
  if (!kind) {
    return NextResponse.json(
      { ok: false, error: `'${type}' does not support Open in Power BI Desktop` },
      { status: 400 },
    );
  }

  const mode = normalizeMode(req.nextUrl.searchParams.get('mode'));

  let item: WorkspaceItem | null;
  try {
    const loaded = await loadItem(id, type, session, { allowReadRoles: true });
    if (loaded.denied) return loaded.denied;
    item = loaded.item;
  } catch (e: any) {
    return apiServerError(e, 'Failed to load item');
  }
  if (!item) return NextResponse.json({ ok: false, error: 'Item not found' }, { status: 404 });

  const resolved = resolveSource(kind, item, mode);
  if (resolved instanceof NextResponse) return resolved; // honest gate

  let body: string;
  try {
    body = serializePbids(buildPbids(resolved));
  } catch (e: any) {
    if (e instanceof PbidsError) {
      return gate(e.missing, e.message);
    }
    return apiServerError(e);
  }

  return new NextResponse(body, {
    status: 200,
    headers: {
      // PBIDS is JSON; the .pbids extension + attachment disposition make the
      // browser hand it to Power BI Desktop (the registered handler).
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${safeFilename(item.displayName || type)}"`,
      'cache-control': 'no-store',
    },
  });
});
