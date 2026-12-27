/**
 * The access rule of SQL that a caller writes for a Databricks SQL warehouse.
 *
 * It runs only on a warehouse the caller may use, and only as a statement whose
 * tables Loom can tell: each table it reads belongs to an item the caller can
 * open, and each table it changes, replaces or drops to one they can edit. A new
 * table belongs to the item it is created in. Every other statement (GRANT, ALTER,
 * an unknown function, a file path) needs a tenant admin.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyTables, denyWarehouseUse, fullTableName } from '@/lib/api/databricks-access';
import { forgetObject, itemsRecording, objectRef, recordCreatedObject, type OwnerItem } from '@/lib/azure/created-objects';
import { databricksScope, type DatabricksScope } from '@/lib/sql/databricks-sql-scope';

/** A name with fewer than three parts, in the catalog and schema that the statement runs in. */
const complete = (name: string, catalog?: string, schema?: string) =>
  (name.split('.').length === 2 && catalog ? `${catalog}.${name}` : fullTableName(name, catalog, schema));

/** The statement's tables with full names, or the response that refuses it. */
export async function admitDatabricksSql(
  session: SessionPayload, warehouseId: string, sql: string,
  { readOnly, ...context }: { catalog?: string; schema?: string; /** For a statement that Loom stores and runs later. */ readOnly?: boolean } = {},
): Promise<{ denied: NextResponse } | { scope: DatabricksScope }> {
  const found = databricksScope(sql);
  if (!found.problem && [context.catalog, context.schema].some((p) => p?.includes('.'))) found.problem = 'its catalog or schema has a dot in its name';
  if (!found.problem && readOnly && found.kind !== 'read') found.problem = 'it is not a query, and only a query can be stored here';
  const full = (name: string) => complete(name, context.catalog, context.schema);
  const scope = { ...found, reads: found.reads.map(full), ...(found.target ? { target: full(found.target) } : {}) };
  if (isTenantAdmin(session)) return { scope };
  const denied = (await denyWarehouseUse(session, warehouseId))
    ?? (scope.problem ? requireTenantAdmin(session, {
      reason: `Loom cannot tell which tables this statement uses (${scope.problem}), so only a tenant admin can run it.`,
      remediation: 'Write it as one query, or as one INSERT, UPDATE, DELETE, MERGE, CREATE or DROP of a table or view, or ask a tenant admin.',
    }) : null)
    ?? (await denyTables(session, scope.reads, 'read'))
    ?? (scope.kind === 'replace' && scope.target && !(await itemsRecording(objectRef('dbx-table', scope.target))).length && !(await itemsRecording(objectRef('dbx-schema', scope.target.split('.').slice(0, 2).join('.')))).length
      ? requireTenantAdmin(session, {
        reason: `Loom has no record of "${scope.target}", so it cannot tell whether CREATE OR REPLACE or IF NOT EXISTS would change a table of another item.`,
        remediation: 'For a new table or view, write CREATE without OR REPLACE and IF NOT EXISTS. To replace one that exists, ask a tenant admin.',
      }) : null)
    ?? (scope.target && (scope.kind !== 'create' || scope.target.split('.').length !== 3) ? await denyTables(session, [scope.target], 'write') : null);
  return denied ? { denied } : { scope };
}

/** After the statement ran: a new table belongs to `item`, and a dropped one to none. */
export async function recordDatabricksSql(item: OwnerItem, scope: DatabricksScope): Promise<void> {
  if (scope.target?.split('.').length !== 3) return;
  const ref = objectRef('dbx-table', scope.target);
  if (scope.kind === 'drop') await forgetObject(ref);
  // A replaced table stays with the item that records it.
  else if (scope.kind === 'create' || (scope.kind === 'replace' && !(await itemsRecording(ref)).length)) await recordCreatedObject(item, ref);
}
