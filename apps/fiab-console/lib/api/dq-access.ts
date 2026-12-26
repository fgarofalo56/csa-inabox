/**
 * Which data a rule run, a match, a merge or a table history may use. Each runs
 * on an engine or a lake the deployment shares, with the Console's identity, so
 * the data must belong to an item the caller can open, or for a write edit.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyTables, denyWarehouseUse, fullTableName } from '@/lib/api/databricks-access';
import { canUseAnItem } from '@/lib/api/recorded-object-access';
import { apiError } from '@/lib/api/respond';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { dqRuleTables, type DqRule, type DqRunOptions } from '@/lib/azure/data-quality-client';
import type { DqCheckTarget } from '@/lib/azure/dq-check-compile';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { contextlessDatabaseRefusal } from '@/lib/azure/kql-workspace-db';
import { admitCallerDatabase } from '@/app/api/items/_lib/adx-caller-databases';
import { dedicatedTarget, serverlessTarget } from '@/lib/azure/synapse-sql-client';
import { ownSynapseDatabase, SYNAPSE_BACKED_ITEM_TYPES } from '@/app/api/items/_lib/synapse-item-scope';
import { admitStorageRead, type AdmittedStorageRead } from '@/app/api/lakehouse/_lib/storage-read';
import type { WorkspaceItem } from '@/lib/types/workspace';

/** The refusal of a check that throws one, or null when it passes. */
export async function refusalOf(check: () => Promise<unknown>): Promise<NextResponse | null> {
  try {
    await check();
    return null;
  } catch (e) {
    if (!(e instanceof EndpointRefusedError)) throw e;
    return apiError(e.message, e.status, { code: e.code });
  }
}

/**
 * The checked location of a path in the storage of a lakehouse `session` can
 * open, or edit for a write; else the refusal. Use the `path` and `abfss` of the
 * result, so that what is read or written is what was checked.
 */
export async function admitLakePath(
  session: SessionPayload, container: string, path: string, write = false,
): Promise<{ at: AdmittedStorageRead; denied?: undefined } | { denied: NextResponse }> {
  let at: AdmittedStorageRead | undefined;
  const denied = await refusalOf(async () => { at = await admitStorageRead(path ? `${container}/${path}` : container, session, { write }); });
  return denied ? { denied } : { at: at! };
}

/** True when this Synapse SQL database belongs to one item and `session` can open it, or edit it for a write. */
async function mayUseSynapseDatabase(session: SessionPayload, database: string, mode: 'read' | 'write'): Promise<boolean> {
  const { resources } = await (await itemsContainer()).items
    .query<WorkspaceItem>({
      query: 'SELECT c.id, c.workspaceId, c.itemType, c.state FROM c WHERE ARRAY_CONTAINS(@types, c.itemType)',
      parameters: [{ name: '@types', value: [...SYNAPSE_BACKED_ITEM_TYPES] }],
    })
    .fetchAll();
  const owners = resources.filter((i) => i.workspaceId && ownSynapseDatabase(i)?.toLowerCase() === database.toLowerCase());
  return owners.length === 1 && canUseAnItem(session, owners, mode);
}

async function denySynapseDatabase(session: SessionPayload, opts: DqRunOptions, mode: 'read' | 'write' = 'read'): Promise<NextResponse | null> {
  const database = opts.synapsePool === 'dedicated' ? (process.env.LOOM_SYNAPSE_DEDICATED_POOL || '').trim() : (opts.database || 'master').trim();
  // A catalog, or a schema with a dot, names another database of the same server.
  const other = (!!opts.catalog && opts.catalog !== database) || !!opts.schema?.includes('.');
  if (!other && await mayUseSynapseDatabase(session, database, mode)) return null;
  return requireTenantAdmin(session, {
    reason: other
      ? 'Only a tenant admin can use another database here than the one that was chosen.'
      : `Loom has no record that the Synapse database "${database}" belongs to one item you can ${mode === 'read' ? 'open' : 'edit'}, so only a tenant admin can use it here. The dedicated pool and the lakehouse database are shared by every workspace.`,
    remediation: 'Use Databricks, or a database of your own item, or ask a tenant admin.',
  });
}

/** A refusal, or null when `session` may run `rules` on this target. */
export async function denyDqTarget(session: SessionPayload, opts: DqRunOptions, rules: readonly DqRule[]): Promise<NextResponse | null> {
  if (opts.backend === 'synapse') return denySynapseDatabase(session, opts);
  if (opts.backend === 'databricks') {
    const denied = opts.warehouseId ? await denyWarehouseUse(session, opts.warehouseId) : null;
    if (denied) return denied;
    return denyTables(session, dqRuleTables(rules).map((t) => fullTableName(t, opts.catalog, opts.schema)), 'read');
  }
  const database = (opts.database || '').trim();
  // The run itself answers a missing or platform database, before it queries.
  if (!database || isTenantAdmin(session) || contextlessDatabaseRefusal(database)) return null;
  return refusalOf(() => admitCallerDatabase({ database }, session));
}

/** The Synapse database to run on, the dedicated pool when none is named, with the server of the deployment; or the refusal. */
export async function admitSynapseTarget(
  session: SessionPayload, asked: string | undefined, mode: 'read' | 'write',
): Promise<{ target: { database?: string; synapseServer?: string }; denied?: undefined } | { denied: NextResponse }> {
  const pool = (process.env.LOOM_SYNAPSE_DEDICATED_POOL || '').trim();
  const database = asked || pool;
  const dedicated = database === pool;
  const denied = await denySynapseDatabase(session, { backend: 'synapse', database, synapsePool: dedicated ? 'dedicated' : 'serverless' }, mode);
  if (denied) return { denied };
  const at = process.env.LOOM_SYNAPSE_WORKSPACE && database ? (dedicated ? dedicatedTarget() : serverlessTarget(database)) : undefined;
  return { target: { database: database || undefined, synapseServer: at?.server } };
}

/**
 * The target of a check run on the transform runner with the engine address of
 * the deployment, or the refusal. Synapse follows the rule of the database, and
 * Databricks the rule of each table. Loom does not record who owns the data in
 * the runner's DuckDB file or in a Fabric warehouse, so those need a tenant admin.
 */
export async function admitCheckTarget(
  session: SessionPayload, asked: DqCheckTarget, tables: readonly string[],
): Promise<{ target: DqCheckTarget; denied?: undefined } | { denied: NextResponse }> {
  const { engine, schema } = asked;
  if (engine === 'databricks') {
    const catalog = asked.catalog || 'main';
    const denied = await denyTables(session, tables.map((t) => [catalog, schema, t].join('.')), 'read');
    const warehouse = (process.env.LOOM_DATABRICKS_SQL_WAREHOUSE_ID || '').trim();
    return denied ? { denied } : {
      target: {
        engine, catalog, schema,
        databricksHost: (process.env.LOOM_DATABRICKS_HOSTNAME || '').trim() || undefined,
        databricksHttpPath: warehouse ? `/sql/1.0/warehouses/${warehouse}` : undefined,
      },
    };
  }
  if (engine === 'synapse') {
    const at = await admitSynapseTarget(session, asked.database, 'read');
    return at.denied ? at : { target: { engine, schema, ...at.target } };
  }
  const denied = requireTenantAdmin(session, {
    reason: `Loom has no record of who owns the data that checks on ${engine === 'duckdb' ? 'DuckDB' : 'Fabric'} read, so only a tenant admin can run them.`,
    remediation: 'Run the checks on Databricks or on a Synapse database of an item you can open, or ask a tenant admin.',
  });
  return denied ? { denied } : { target: { engine, schema, database: asked.database } };
}
