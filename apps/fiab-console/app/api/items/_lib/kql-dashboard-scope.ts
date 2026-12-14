/**
 * #5614 (item 6c) - which ADX databases a Real-Time Dashboard's tiles run on.
 *
 * A dashboard's data sources reference KQL database / eventhouse ITEMS by id.
 * For each source the server authorizes the CALLER on that item, refuses an
 * item from another workspace, and resolves its database itself
 * (`adx-data-source.ts`). A database name in a request is never read: the model
 * sanitizer drops it, and no function here accepts one.
 *
 * Saved content written before this stored a database name. {@link
 * migrateLegacyDataSources} maps those names, at read time, to the unique
 * authorized same-workspace item that owns the database; names with no unique
 * owner become `needsRepick` sources, which surfaces render as a guided
 * "re-pick the data source" state, not an error.
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import type {
  DashboardDataSource, DashboardModel, DashboardTile, ResolvedDataSource,
} from '@/lib/azure/kql-dashboard-model';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { isPlatformDatabase } from '@/lib/azure/kql-workspace-db';
import {
  mapLegacyDatabaseToItem, resolveDataSourceItem, workspaceDataSourceItems, type LegacyMapping,
} from './adx-data-source';
import {
  declaredForeignWorkspaceDatabase, declaredUnentitledDatabase, recordedItemDatabase, resolveItemDatabase,
} from './adx-item-scope';

/** Result for a source that has no item chosen yet (guided, not an error). */
export const REPICK_STATUS = 409;

function repickMessage(name: string): string {
  return `Data source "${name}" has no KQL database or eventhouse item selected. Open the dashboard's data sources and pick one.`;
}

/**
 * Resolve every data source of a model to a database, server-side from its item
 * id. Keyed by data-source id. `dash` null = an unsaved dashboard (no workspace).
 */
export async function resolveDashboardSources(
  session: SessionPayload,
  dash: { workspaceId: string } | null | undefined,
  dataSources: DashboardDataSource[],
): Promise<Record<string, ResolvedDataSource>> {
  const out: Record<string, ResolvedDataSource> = {};
  const byItem = new Map<string, ResolvedDataSource>();
  for (const ds of dataSources || []) {
    if (!ds.itemId) {
      out[ds.id] = { ok: false, status: REPICK_STATUS, error: repickMessage(ds.name) };
      continue;
    }
    let r = byItem.get(ds.itemId);
    if (!r) {
      const res = await resolveDataSourceItem(session, ds.itemId, { workspaceId: dash?.workspaceId ?? null });
      r = res.ok
        ? { ok: true, database: res.database }
        : { ok: false, status: res.status, error: res.error };
      byItem.set(ds.itemId, r);
    }
    out[ds.id] = r;
  }
  return out;
}

/**
 * The database a dashboard's tiles WITHOUT a data source run on, resolved
 * server-side from the dashboard's own records: `resolveItemDatabase` (provisioning
 * receipt, or a stored name only when the server derived it), and never the
 * permissive resolver this replaced. A stored database name the server did not record
 * (or another workspace's) is not honoured: the result is the guided `needsRepick`
 * state (409). A dashboard that declares nothing borrows the database of an
 * authorized same-workspace KQL item (the bundle-install sibling, preferring the
 * same `sourceApp`); with none, the platform default, as before. `dash` null = an
 * unsaved dashboard.
 */
export async function resolveDashboardFallback(
  session: SessionPayload,
  dash: (Pick<WorkspaceItem, 'state'> & { id?: string; workspaceId: string; displayName?: string }) | null | undefined,
): Promise<ResolvedDataSource> {
  if (!dash) {
    // An unsaved dashboard has no workspace to resolve a database from: a tile with no data
    // source is a guided re-pick, never the platform default.
    return { ok: false, status: REPICK_STATUS, error: 'Save the dashboard to its workspace, or pick a KQL database or eventhouse item as the data source, before running a tile.' };
  }
  const bad = declaredForeignWorkspaceDatabase(dash) ?? declaredUnentitledDatabase(dash);
  if (bad) {
    return {
      ok: false,
      status: REPICK_STATUS,
      error: `This dashboard (${dash.id ?? 'unsaved'}) has a stored database that is not recorded for it, so it was not used. Open the dashboard's data sources and pick a KQL database or eventhouse item.`,
    };
  }
  const own = resolveItemDatabase(dash);
  // A dashboard that records its own database uses it; otherwise prefer a bound
  // KQL item in its workspace, and finally the workspace's own database - never
  // the platform default.
  if (recordedItemDatabase(dash) && !isPlatformDatabase(own)) return { ok: true, database: own };
  try {
    const sourceApp = (dash.state as Record<string, any> | undefined)?.sourceApp;
    const all = (await workspaceDataSourceItems(dash.workspaceId)).filter((i) => i.itemType === 'kql-database');
    const preferred = sourceApp ? all.filter((i) => (i.state as Record<string, any> | undefined)?.sourceApp === sourceApp) : all;
    for (const cand of preferred.length ? preferred : all) {
      const r = await resolveDataSourceItem(session, cand.id, { workspaceId: dash.workspaceId });
      if (r.ok) return { ok: true, database: r.database };
    }
  } catch { /* best-effort: fall through to the workspace's own database */ }
  return { ok: true, database: own };
}

/**
 * 400 when a request body names a database anywhere a data source belongs (a
 * top-level `database`, or `database` on a tile / data source). A data source is
 * an item id; refusing is truer than dropping the name, because a dropped name
 * would leave the tile running on a database the author did not ask for. The
 * name itself is not echoed back. Null when the body names none.
 */
export function refuseRawDatabaseName(body: unknown): NextResponse | null {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
  const named = (v: unknown) => typeof v === 'string' && v.trim() !== '';
  let where: string | null = null;
  if (named(b.database) || named(b.databaseName)) where = 'database';
  for (const key of ['tiles', 'dataSources'] as const) {
    if (where || !Array.isArray(b[key])) continue;
    const i = b[key].findIndex((x: any) => named(x?.database));
    if (i >= 0) where = `${key}[${i}].database`;
  }
  if (!where) return null;
  return NextResponse.json(
    {
      ok: false,
      error: `A data source is referenced by its KQL database or eventhouse item id; a database name is not accepted (found at ${where}).`,
    },
    { status: 400 },
  );
}

/** The refusal a route returns for one referenced source; null when it resolved. */
export function refuseDashboardSource(r: ResolvedDataSource): NextResponse | null {
  if (r.ok) return null;
  return NextResponse.json(
    { ok: false, error: r.error, needsRepick: r.status === REPICK_STATUS ? true : undefined },
    { status: r.status },
  );
}

/**
 * For a request that RUNS tiles: the first referenced source that was refused
 * with a classified 403 / 404 (not authorized, not found, another workspace), or
 * null. A 409 (no item picked yet) is a guided per-tile state, not a refusal. The
 * caller returns this as the response, so nothing runs against a mixed board.
 */
export function firstRefusedSource(
  tiles: Array<Pick<DashboardTile, 'dataSourceId' | 'viz'>>,
  resolved: Record<string, ResolvedDataSource>,
): NextResponse | null {
  for (const t of tiles) {
    if (t.viz === 'markdown' || !t.dataSourceId) continue;
    const r = resolved[t.dataSourceId];
    if (r && !r.ok && r.status !== REPICK_STATUS) return refuseDashboardSource(r);
  }
  return null;
}

/**
 * Convert legacy database names in STORED state to item references. Pure with
 * respect to its input (returns a new model). `fallbackDb` is the dashboard's
 * own resolved database: a tile that named it simply uses the default again.
 */
export async function migrateLegacyDataSources(
  session: SessionPayload,
  dash: { workspaceId: string },
  fallbackDb: string,
  model: DashboardModel,
): Promise<DashboardModel> {
  const cache = new Map<string, LegacyMapping>();
  const lookup = async (name: string): Promise<LegacyMapping> => {
    let m = cache.get(name);
    if (!m) { m = await mapLegacyDatabaseToItem(session, dash.workspaceId, name); cache.set(name, m); }
    return m;
  };
  // `label` is the display name; `legacyName` the stored database name (display
  // only on a failed mapping - it is never resolved).
  const toSource = (id: string, label: string, legacyName: string, m: LegacyMapping): DashboardDataSource =>
    m.kind === 'mapped'
      ? { id, name: label || m.item.displayName, itemId: m.item.id }
      : { id, name: label, legacyDatabase: legacyName, needsRepick: true };

  const sources: DashboardDataSource[] = [];
  for (const ds of model.dataSources) {
    if (ds.itemId || !ds.database) { sources.push({ ...ds, database: undefined }); continue; }
    sources.push(toSource(ds.id, ds.name, ds.database, await lookup(ds.database)));
  }
  const tiles: DashboardTile[] = [];
  for (const t of model.tiles) {
    if (!t.database) { tiles.push(t); continue; }
    const { database, ...rest } = t;
    if (database === fallbackDb) { tiles.push({ ...rest, dataSourceId: undefined }); continue; }
    const m = await lookup(database);
    const id = m.kind === 'mapped' ? `ds-${m.item.id}`.slice(0, 80) : `legacy-${[...cache.keys()].indexOf(database)}`;
    if (!sources.some((s) => s.id === id) && sources.length < 25) {
      sources.push(toSource(id, m.kind === 'mapped' ? m.item.displayName : database, database, m));
    }
    tiles.push({ ...rest, dataSourceId: id });
  }
  return { ...model, dataSources: sources, tiles };
}
