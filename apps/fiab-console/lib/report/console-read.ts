/**
 * The access rule of a report query that runs with the Console identity.
 *
 * On the shared dedicated pool, a report reads a table that an item the viewer can
 * open recorded. On the serverless endpoint, SQL of one's own reads the lakehouses
 * in the report's workspace that the viewer can open. Other SQL of one's own needs the
 * Scale role: of the viewer, or, for the query that the report holds, of the person
 * who last saved it. A run as the signed-in user has that user's own rights: it does
 * not come here, and it never continues as the Console.
 */
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { denyQuerySaver } from '@/lib/api/project-saver';
import { denyTables, denyWarehouseUse, fullTableName } from '@/lib/api/databricks-access';
import { admitDatabricksSql } from '@/lib/api/databricks-sql-access';
import { throwRefusal } from '@/lib/api/refusal-error';
import { denyWithoutScaleRole } from '@/lib/api/scale-role';
import { admitPoolSql, admitPoolTable, synapseEndpoint } from '@/lib/api/shared-pool-access';
import { EndpointRefusedError, requestSession } from '@/lib/azure/endpoint-host-policy';
import { normalizeAccessMode } from '@/lib/azure/sql-access-mode';
import { executeQuery, executeQueryAsUser, type SynapseTarget } from '@/lib/azure/synapse-sql-client';
import { resolveUserRead } from '@/lib/azure/user-pool-registry';
import { readOnlySelect } from '@/lib/thread/sql-guard';
import type { SqlSourceFrom } from '@/lib/azure/wells-to-sql';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';

const SCALE = 'Someone with the Scale role';
const SERVERLESS_REFUSED = 'Running SQL of your own on the serverless endpoint here needs a tenant admin.';

/** `SELECT * FROM [schema].[table]`, which Loom writes for one table, is that table. */
function relation(from: SqlSourceFrom): SqlSourceFrom {
  const one = from.kind === 'derived' ? /^\s*SELECT\s+(?:TOP\s+\(?\d+\)?\s+)?\*\s+FROM\s+\[([^[\]]+)\]\.\[([^[\]]+)\]\s*;?\s*$/i.exec(from.sql) : null;
  return one ? { kind: 'table', schema: one[1], table: one[2] } : from;
}

/** The read behind `select`: the default table of a source item, or a SELECT of one's own. */
export function sourceRead(select: string, defaultTable: string | undefined): SqlSourceFrom {
  const read = relation({ kind: 'derived', sql: select });
  const known = (defaultTable ?? '').replace(/[[\]]/g, '').toLowerCase();
  return read.kind === 'table' && [`${read.schema}.${read.table}`, read.table].some((n) => n.toLowerCase() === known)
    ? read : { kind: 'derived', sql: select };
}

/** Throws unless the caller is a tenant admin: a DAX query sent as the Console reads every model on the server. */
export function admitConsoleDax(): void {
  const session = requestSession();
  if (session && isTenantAdmin(session)) return;
  throw new EndpointRefusedError('Running a DAX query on Analysis Services here needs a tenant admin.');
}

const OWN_SQL = 'A query of your own in a report runs with Loom\'s identity, so it needs the Scale role.';
const hasRole = async (session: SessionPayload) => !(await denyWithoutScaleRole(session, OWN_SQL));

const select = (sql: unknown): string | null => {
  const guard = readOnlySelect(typeof sql === 'string' ? sql : '');
  return guard.ok ? guard.sql : null;
};

/** The query that a report holds as its data source, or null when its source is of another kind. `sql` is null for text that is not one read-only SELECT. */
export function ownQuery(item: Pick<WorkspaceItem, 'itemType' | 'state'>): { sql: string | null } | null {
  const source = (item.state as Record<string, any> | undefined)?.dataSource;
  if (item.itemType !== 'report') return null;
  if (source?.kind === 'direct-query') return { sql: select(source.sql) };
  return source?.kind === 'connection' && source.objectRef?.mode === 'query' ? { sql: select(source.objectRef.sql) } : null;
}

/** A refusal, or null when the person who last saved the query of this report has the Scale role. */
export const denyReportQuery = (session: SessionPayload, item: WorkspaceItem) =>
  denyQuerySaver(session, item, (saver) => denyWithoutScaleRole(saver, OWN_SQL));

/** Throws an `EndpointRefusedError` unless the caller may read the copy that a refresh made of the report's own query. */
export async function admitQueryCopy(item: WorkspaceItem | undefined): Promise<void> {
  const session = requestSession();
  if (!item || !ownQuery(item) || (session && (await hasRole(session)))) return;
  const refused = session && (await denyReportQuery(session, item));
  if (refused) await throwRefusal(refused);
  if (!session) throw new EndpointRefusedError(OWN_SQL);
}

/** Throws an `EndpointRefusedError` unless the caller may read `read` on `target` as the Console. */
export async function admitReportRead(target: SynapseTarget, read: SqlSourceFrom, item: WorkspaceItem | undefined): Promise<void> {
  try {
    await admitViewer(target, read, item);
  } catch (e) {
    const session = requestSession();
    const own = item && read.kind === 'derived' && !read.cache ? ownQuery(item)?.sql : null;
    if (!(e instanceof EndpointRefusedError) || !session || !item || !own || own !== select((read as { sql: string }).sql)) throw e;
    const refused = await denyReportQuery(session, item);
    if (refused) throw new EndpointRefusedError(`${e.message} ${((await refused.json()) as { error: string }).error}`, e.status);
  }
}

async function admitViewer(target: SynapseTarget, read: SqlSourceFrom, item: WorkspaceItem | undefined): Promise<void> {
  const endpoint = synapseEndpoint(target.server);
  const from = endpoint === 'pool' ? relation(read) : read;
  const session = requestSession();
  if (endpoint === 'pool') {
    await (from.kind === 'table'
      ? admitPoolTable(session, target.database, from.schema || 'dbo', from.table, 'read')
      : admitPoolSql(session));
    return;
  }
  if (endpoint !== 'serverless' || from.kind === 'table') return;
  // Loom writes a cache relation. It holds the data of this report's source.
  if (from.cache) return admitQueryCopy(item);
  if (session && isTenantAdmin(session)) return;
  if (!session || !item?.workspaceId) throw new EndpointRefusedError(SERVERLESS_REFUSED);
  if (item.itemType === 'report' && (await hasRole(session))) return;
  const { itemSqlSurface, refuseItemSql } = await import('@/app/api/items/synapse-serverless-sql-pool/_lib/reader-run');
  const refused = await refuseItemSql(from.sql, item, session, itemSqlSurface('this report', item.itemType === 'report' ? SCALE : undefined));
  if (refused) throw new EndpointRefusedError(refused.error, refused.status);
}

/** The column names of a report's own SELECT, read with the identity the report runs with. */
export async function reportSelectColumns(target: SynapseTarget, sql: string, item: WorkspaceItem): Promise<string[]> {
  const probe = `SELECT TOP 0 * FROM (\n${sql}\n) AS _loom_rpt`;
  if (normalizeAccessMode((item.state as Record<string, unknown> | undefined)?.accessMode) === 'user') {
    const oid = requestSession()?.claims.oid;
    const as = oid ? await resolveUserRead('user', 'sql', { oid }) : null;
    if (as?.mode !== 'user') {
      throw new EndpointRefusedError(as?.mode === 'gate' ? as.body.error : 'This report runs with the identity of the person who opens it. Sign in to use it.');
    }
    return (await executeQueryAsUser(target, probe, as.token, oid!, 30_000)).columns;
  }
  await admitReportRead(target, { kind: 'derived', sql }, item);
  return (await executeQuery(target, probe, 30_000)).columns;
}

/** The object of a stored connection that a report or a preview reads. */
export type ConnectionRead = { mode: 'table'; schema?: string; table: string } | { mode: 'query'; sql: string };

const relationOf = (ref: ConnectionRead): SqlSourceFrom =>
  (ref.mode === 'table' ? { kind: 'table', schema: ref.schema, table: ref.table } : { kind: 'derived', sql: ref.sql });

/** The same rule for a stored connection that signs in as the Console identity. */
export const admitConnectionRead = (target: SynapseTarget, ref: ConnectionRead, item: WorkspaceItem | undefined): Promise<void> =>
  admitReportRead(target, relationOf(ref), item);

/** The same rule for a stored Databricks connection: `denyTables` for a table, `admitDatabricksSql` for a query. */
export async function admitDatabricksRead(warehouseId: string, ref: ConnectionRead, catalog?: string, schema?: string): Promise<void> {
  const session = requestSession();
  if (!session) throw new EndpointRefusedError('Reading Databricks through a connection needs a signed-in user.');
  if (ref.mode === 'query') {
    const run = await admitDatabricksSql(session, warehouseId, ref.sql, { catalog, schema, readOnly: true });
    if ('denied' in run) await throwRefusal(run.denied);
    return;
  }
  await throwRefusal(await denyWarehouseUse(session, warehouseId));
  await throwRefusal(await denyTables(session, [fullTableName(ref.table, catalog, ref.schema || schema)], 'read'));
}
