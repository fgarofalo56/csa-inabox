/**
 * Which data a rule run, a match, a merge or a table history may use. Each runs
 * on an engine or a lake the deployment shares, with the Console's identity, so
 * the data must belong to an item the caller can open, or for a write edit.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { denyTables, denyWarehouseUse, fullTableName } from '@/lib/api/databricks-access';
import { apiError } from '@/lib/api/respond';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { dqRuleTables, type DqRule, type DqRunOptions } from '@/lib/azure/data-quality-client';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { contextlessDatabaseRefusal } from '@/lib/azure/kql-workspace-db';
import { admitCallerDatabase } from '@/app/api/items/_lib/adx-caller-databases';
import { resolveItemSynapseDatabase, SYNAPSE_BACKED_ITEM_TYPES } from '@/app/api/items/_lib/synapse-item-scope';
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
  const denied = await refusalOf(async () => { at = await admitStorageRead(`${container}/${path}`, session, { write }); });
  return denied ? { denied } : { at: at! };
}

/** True when `session` can open an item that works on this Synapse SQL database. */
async function mayReadSynapseDatabase(session: SessionPayload, database: string): Promise<boolean> {
  const { resources } = await (await itemsContainer()).items
    .query<WorkspaceItem>({
      query: 'SELECT c.id, c.workspaceId, c.itemType, c.state FROM c WHERE ARRAY_CONTAINS(@types, c.itemType)',
      parameters: [{ name: '@types', value: [...SYNAPSE_BACKED_ITEM_TYPES] }],
    })
    .fetchAll();
  const workspaces = new Set(resources.filter((i) => i.workspaceId && resolveItemSynapseDatabase(i) === database).map((i) => i.workspaceId));
  for (const w of workspaces) if (!(await authorizeWorkspace(session, w, { allowReadRoles: true }))) return true;
  return false;
}

async function denySynapseDatabase(session: SessionPayload, opts: DqRunOptions): Promise<NextResponse | null> {
  const database = opts.synapsePool === 'dedicated' ? (process.env.LOOM_SYNAPSE_DEDICATED_POOL || '').trim() : (opts.database || 'master').trim();
  // A catalog, or a schema with a dot, names another database of the same server.
  const other = (!!opts.catalog && opts.catalog !== database) || !!opts.schema?.includes('.');
  if (!other && await mayReadSynapseDatabase(session, database)) return null;
  return requireTenantAdmin(session, {
    reason: other
      ? 'Only a tenant admin can run rules on another database than the one that was chosen.'
      : `The Synapse database "${database}" does not belong to a warehouse, lakehouse or semantic model you can open, so only a tenant admin can run rules on it.`,
    remediation: 'Choose the database of an item you can open, or ask a tenant admin.',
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
