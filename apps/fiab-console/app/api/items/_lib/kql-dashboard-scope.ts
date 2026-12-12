/**
 * #5614 - which ADX databases a Real-Time Dashboard's tiles may run against.
 *
 * A dashboard model (tiles, data sources, request body) can name any database.
 * The databases a caller may reach through it are those bound to the
 * dashboard's OWN workspace (`workspaceAdxScope`) plus the dashboard's resolved
 * fallback database. An unsaved (`new`) dashboard has no workspace, so only its
 * fallback is in scope.
 */
import { NextResponse } from 'next/server';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { siblingAdxDatabases, workspaceAdxScope } from './adx-item-scope';

export async function dashboardDatabaseScope(
  item: { id: string; workspaceId: string } | null | undefined,
  fallbackDb: string,
): Promise<Set<string>> {
  const set = new Set<string>([fallbackDb]);
  if (item) {
    // A dashboard's tiles span the workspace's databases (data sources), unlike
    // the other item routes, which are limited to the item's own database.
    for (const n of await workspaceAdxScope(item as unknown as WorkspaceItem)) set.add(n);
    for (const n of await siblingAdxDatabases(item as unknown as WorkspaceItem)) set.add(n);
  }
  return set;
}

/** The text a refused database produces (shared by tile errors and route refusals). */
export function dashboardDatabaseRefusal(db: string, allowed: Set<string>): string | null {
  if (allowed.has(db)) return null;
  return `database "${db}" is not bound to this dashboard's workspace. `
    + `This dashboard can address: ${[...allowed].sort().join(', ')}.`;
}

/** 403 for a route when `db` is outside the dashboard's scope; null when allowed. */
export function refuseDashboardDatabase(db: string, allowed: Set<string>): NextResponse | null {
  const msg = dashboardDatabaseRefusal(db, allowed);
  return msg ? NextResponse.json({ ok: false, error: msg }, { status: 403 }) : null;
}
