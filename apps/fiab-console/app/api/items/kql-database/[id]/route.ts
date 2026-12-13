/**
 * GET /api/items/kql-database/[id]
 * Returns live ADX database details (size, retention, hot cache, table count).
 */

import { NextResponse } from 'next/server';
import { recordItemOpen } from '@/lib/items/record-open';
import {
  clusterUri, defaultDatabase, getDatabaseDetails, listTables,
  listFunctions, listMaterializedViews,
  KustoError,
} from '@/lib/azure/kusto-client';
import { kqlTableScope } from '@/lib/azure/kql-workspace-db';
import { belongsToItem, scopeTablesToItem } from '@/lib/editors/kql/table-scope';
import { withSession } from '@/lib/api/route-toolkit';
import { readFollowerAttach } from '@/app/api/items/_lib/follower-attach';
import { adxDatabaseOfLoadedItem, loadKqlDatabaseForRead, refuseLoadedItemDatabase } from '@/app/api/items/_lib/adx-loaded-item-db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (_req: Request, { session, params }) => {

  try {
    // Authorized through the workspace ladder (read roles); no such item is a 404,
    // never the platform default database.
    const loaded = await loadKqlDatabaseForRead(session, params.id);
    if (loaded.res) return loaded.res;
    const item = loaded.item;
    const resolvedDb = adxDatabaseOfLoadedItem(item);
    if (!resolvedDb.ok) return refuseLoadedItemDatabase(resolvedDb);
    const database = resolvedDb.database;
    if (item) {
      // Feed "Recent": type-specific base routes bypass the generic GET's write.
      await recordItemOpen({ oid: session.claims.oid, upn: session.claims.upn }, { id: item.id, itemType: 'kql-database', workspaceId: item.workspaceId });
    }
    // #5614: on the SHARED workspace database this item sees only ITS tables
    // (prefix / folder), labelled with friendly names; `name` stays the real,
    // queryable name. Not an access control - the workspace is the boundary.
    const scope = item
      ? kqlTableScope(item, database)
      : { mode: 'unresolved' as const, tablePrefix: '', folder: '', database };
    const [details, allTables, allFunctions, allViews] = await Promise.all([
      getDatabaseDetails(database).catch(() => null),
      listTables(database).catch(() => []),
      listFunctions(database).catch(() => []),
      listMaterializedViews(database).catch(() => []),
    ]);
    const tables = scopeTablesToItem(allTables, scope);
    const shared = scope.mode === 'shared';
    const functions = shared ? allFunctions.filter((f) => belongsToItem(f, scope)) : allFunctions;
    const materializedViews = shared ? allViews.filter((v) => belongsToItem(v as { name: string }, scope)) : allViews;

    // App-install starter content (a `KqlDatabaseContent`) is stamped onto
    // `state.content` so a bundle-installed KQL database opens FULLY
    // BUILT-OUT — its tables (with columns + sample rows), functions, and
    // starter analyst queries — even before the live ADX/Eventhouse objects
    // are created. The live cluster (.show tables/functions) is still the
    // source of truth once objects exist; we only use content to populate
    // the schema the live cluster doesn't yet have.
    const content: any = item?.state?.content;
    const isKqlContent = content?.kind === 'kql-database';
    // Content tables are authored by their FRIENDLY name; live ones carry the prefix.
    const liveTableNames = new Set(tables.flatMap((t: any) => [String(t?.name), String(t?.displayName)]));
    const liveFnNames = new Set(functions.flatMap((f: any) => [String(f?.name), scope.tablePrefix && String(f?.name).startsWith(scope.tablePrefix) ? String(f?.name).slice(scope.tablePrefix.length) : String(f?.name)]));

    // Rich schema view (columns + sample) sourced from content; live tables
    // that already exist are marked live=true (no duplicate from content).
    const schema = isKqlContent && Array.isArray(content.tables)
      ? content.tables.map((t: any) => ({
          name: String(t?.name),
          columns: Array.isArray(t?.columns)
            ? t.columns.map((c: any) => ({ name: String(c?.name), type: String(c?.type || 'string') }))
            : [],
          sample: Array.isArray(t?.sample) ? t.sample : [],
          live: liveTableNames.has(String(t?.name)),
        }))
      : [];

    // Merge content tables/functions that aren't live yet into the lists the
    // editor shows, flagging them so the UI can mark them "from app template".
    const contentTables = isKqlContent && Array.isArray(content.tables)
      ? content.tables
          .filter((t: any) => !liveTableNames.has(String(t?.name)))
          .map((t: any) => ({ name: String(t?.name), fromContent: true }))
      : [];
    const contentFunctions = isKqlContent && Array.isArray(content.functions)
      ? content.functions
          .filter((f: any) => !liveFnNames.has(String(f?.name)))
          .map((f: any) => ({ name: String(f?.name), body: String(f?.body || ''), fromContent: true }))
      : [];

    const starterQueries = isKqlContent && Array.isArray(content.starterQueries)
      ? content.starterQueries.map((q: any) => ({ name: String(q?.name || 'Query'), kql: String(q?.kql || '') }))
          .filter((q: any) => q.kql.length > 0)
      : [];

    const mergedTables = [...tables, ...contentTables];
    const mergedFunctions = [...functions, ...contentFunctions];

    // Follower (database-shortcut) state — drives the read-only badge, the
    // write-block messaging, and disabling of the mutation ribbon wizards.
    const isFollower = !!item?.state?.isFollower;
    const followerLeaderCluster = item?.state?.followerLeaderCluster || null;
    // Shown from the server's own attach record; the plain keys are display-only
    // fallbacks for a follower attached before that record existed.
    const attach = readFollowerAttach(item?.state);
    const followerConfigName = attach?.configName || item?.state?.followerConfigName || null;
    const followerDatabaseName = attach?.databaseName || item?.state?.followerDatabaseName || null;
    const followerAttachStatus = attach?.status || null;

    return NextResponse.json({
      ok: true,
      cluster: clusterUri(),
      database,
      defaultDatabase: defaultDatabase(),
      details,
      tables: mergedTables,
      tableCount: mergedTables.length,
      functions: mergedFunctions,
      functionCount: mergedFunctions.length,
      materializedViews,
      materializedViewCount: materializedViews.length,
      displayName: item?.displayName,
      // #5614: where this item's tables live (the editors label + disclose from this).
      placement: scope.mode,
      tablePrefix: scope.tablePrefix,
      folder: scope.folder,
      // Follower / database-shortcut projection.
      isFollower,
      followerLeaderCluster,
      followerConfigName,
      followerDatabaseName,
      followerAttachStatus,
      // Content-derived projections — surfaced when the live object is absent.
      schema,
      starterQueries,
      contentFallback: schema.length > 0 || starterQueries.length > 0,
    });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
