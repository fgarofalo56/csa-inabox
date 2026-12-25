/**
 * The access rule of everything that changes or runs an object in the shared
 * Databricks workspace, in one place. Lists are open to any signed-in user.
 *
 * A job, pipeline, notebook, experiment, model, schema, table or volume belongs
 * to the item that Loom recorded as its creator: write access to that item is
 * needed to run, change or delete it. A job or pipeline also belongs to the item
 * named in its own owner mark. Every other object needs a tenant admin. A new
 * object needs write access to the item it is created from, which then owns it.
 *
 * Compute (clusters, warehouses, serving endpoints) follows the Scale role, and
 * workspace-wide settings (catalogs, connections, credentials, policies, Git
 * folders) need a tenant admin.
 */
import type { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { isTenantAdmin, requireTenantAdmin, type TenantAdminRefusal } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { pageItemAccess } from '@/lib/api/page-item-access';
import { apiError } from '@/lib/api/respond';
import { mayUseRecordedObject, readableRecords } from '@/lib/api/recorded-object-access';
import { forgetObject, objectRef, recordCreatedObject } from '@/lib/azure/created-objects';
import { dbxFetch, getDltPipeline, getJob, listWarehouses } from '@/lib/azure/databricks-client';
import { jobOwnerMarker } from '@/app/api/items/databricks-job/_lib/job-scope';
import { pipelineOwnerMarker } from '@/app/api/items/databricks-pipeline/_lib/pipeline-scope';
import { authorizeWarehouseTarget, isDeploymentSharedWarehouse, resolveWarehouseItem } from '@/app/api/items/_lib/warehouse-item-binding';

/** Each kind with its name in messages. */
const KINDS = {
  job: 'job',
  pipeline: 'pipeline',
  path: 'workspace object',
  experiment: 'experiment',
  model: 'registered model',
  schema: 'schema',
  table: 'table or view',
  volume: 'volume',
} as const;
export type DatabricksKind = keyof typeof KINDS;

/** Items whose editors author objects in the shared Databricks workspace. */
const DATABRICKS_ITEM_TYPES: ReadonlySet<string> = new Set([
  'databricks-cluster', 'databricks-job', 'databricks-notebook', 'databricks-pipeline', 'databricks-sql-warehouse',
  'feature-table', 'ml-experiment', 'ml-model', 'notebook',
]);
/** Metric views are also built in the semantic model editor. */
export const METRIC_VIEW_ITEM_TYPES: ReadonlySet<string> = new Set([...DATABRICKS_ITEM_TYPES, 'semantic-model']);

const adminOnly = (what: string): TenantAdminRefusal => ({
  reason: `${what} apply to the whole Databricks workspace, so only a tenant admin can change them.`,
  remediation: 'Ask a tenant admin to do this.',
});
export const CATALOGS_ADMIN_ONLY = adminOnly('Catalogs and their workspace bindings');
export const SHARING_ADMIN_ONLY = adminOnly('Clean rooms, connections and foreign catalogs');
export const SHARE_SUBSCRIPTIONS_ADMIN_ONLY = adminOnly('Share providers and the catalogs of subscribed shares');
export const STORAGE_ADMIN_ONLY = adminOnly('External locations and storage credentials');
export const POLICIES_ADMIN_ONLY = adminOnly('Governed tags and access policies');
export const GIT_FOLDERS_ADMIN_ONLY = adminOnly('Git folders');
export const CATALOG_TAGS_ADMIN_ONLY = adminOnly('Tags on a catalog or schema');
export const FUNCTIONS_ADMIN_ONLY = adminOnly('Unity Catalog functions');
export const STORAGE_TOKENS_ADMIN_ONLY = {
  reason: 'Temporary storage credentials are restricted to tenant admins.',
  remediation: 'Query the data through a SQL warehouse or notebook item, or ask a tenant admin.',
};
export const OWNER_AND_NAME_ADMIN_ONLY = {
  reason: 'Changing the owner or the name of a schema or table is restricted to tenant admins.',
  remediation: 'Ask a tenant admin to do this.',
};
export const OWN_STORAGE_ADMIN_ONLY = {
  reason: 'Only a tenant admin can choose the storage location of a schema, table or volume.',
  remediation: 'Create a managed one without a storage location, or ask a tenant admin.',
};
export const FORCE_DELETE_ADMIN_ONLY = {
  reason: 'Deleting a schema or folder together with everything in it is restricted to tenant admins.',
  remediation: 'Delete the objects in it first, or ask a tenant admin.',
};
const ITEM_NEEDED = {
  reason: 'This needs edit access to the Databricks item you are working in.',
  remediation: 'Open a saved Databricks item you can edit (for a metric view, a semantic model also works) and try again, or ask a tenant admin.',
};

const refOf = (kind: DatabricksKind, name: string) => objectRef(`dbx-${kind}`, name);

/** The item named in a job's or pipeline's own owner mark. Absent when the object does not exist. */
async function markedOwner(kind: DatabricksKind, id: string): Promise<{ id?: string; type: string } | null> {
  try {
    if (kind === 'job') return { id: jobOwnerMarker((await getJob(Number(id))).settings), type: 'databricks-job' };
    if (kind === 'pipeline') return { id: pipelineOwnerMarker(await getDltPipeline(id)), type: 'databricks-pipeline' };
  } catch (e) {
    if ((e as { status?: number })?.status !== 404) throw e;
  }
  return null;
}

/** True for a tenant admin, and for write access to the item that owns the object. */
export async function mayChangeDatabricksObject(session: SessionPayload, kind: DatabricksKind, name: string): Promise<boolean> {
  if (isTenantAdmin(session)) return true;
  if (await mayUseRecordedObject(session, refOf(kind, name), 'write')) return true;
  const owner = await markedOwner(kind, name);
  return !!owner?.id && !!(await resolveItemAccessByOid(session, owner.id, owner.type))?.canWrite;
}

/** A refusal, or null when `session` may run, change or delete the object. */
export async function denyDatabricksObject(session: SessionPayload, kind: DatabricksKind, name: string): Promise<NextResponse | null> {
  if (await mayChangeDatabricksObject(session, kind, name)) return null;
  return requireTenantAdmin(session, {
    reason: `Loom has no record that an item you can edit created the Databricks ${KINDS[kind]} "${name}", so only a tenant admin can change or run it.`,
    remediation: 'Use one that your item created, or ask a tenant admin.',
  });
}

/** The name Databricks resolves when a form gives the catalog and schema beside the table. */
export const fullTableName = (table: string, catalog?: string, schema?: string): string =>
  (table.includes('.') ? table : [catalog, schema, table].filter(Boolean).join('.'));

/**
 * A refusal, or null when an item `session` can open (`read`) or edit (`write`)
 * created each table, or the schema it is in.
 */
export async function denyTables(session: SessionPayload, tables: readonly string[], mode: 'read' | 'write'): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  for (const table of tables) {
    const parts = table.split('.');
    const schema = parts.length === 3 ? parts.slice(0, 2).join('.') : null;
    if (await mayUseRecordedObject(session, refOf('table', table), mode)) continue;
    if (schema && (await mayUseRecordedObject(session, refOf('schema', schema), mode))) continue;
    return requireTenantAdmin(session, {
      reason: `Loom has no record that an item you can ${mode === 'read' ? 'open' : 'edit'} created the table "${table}" or its schema, so only a tenant admin can use it here.`,
      remediation: 'Use the full name (catalog.schema.table) of a table that your item created, or ask a tenant admin.',
    });
  }
  return null;
}

/** Those of `tables` (full names) that an item `session` can open created, itself or its schema. All for a tenant admin. */
export async function readableTables(session: SessionPayload, tables: readonly string[]): Promise<Set<string>> {
  if (isTenantAdmin(session)) return new Set(tables);
  const refs = (table: string) => [refOf('table', table), refOf('schema', table.split('.').slice(0, 2).join('.'))];
  const open = tables.length ? await readableRecords(session, [...new Set(tables.flatMap(refs))]) : new Set<string>();
  return new Set(tables.filter((t) => refs(t).some((r) => open.has(r))));
}

/** `denyDatabricksObject` for a workspace path that may not exist yet. */
export async function denyExistingPath(session: SessionPayload, path: string): Promise<NextResponse | null> {
  const res = await dbxFetch(`/api/2.0/workspace/get-status?path=${encodeURIComponent(path)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Databricks could not look up "${path}" (HTTP ${res.status}).`);
  return denyDatabricksObject(session, 'path', path);
}

/** A refusal, or null when the request comes from an item of these types that `session` can edit. */
export async function denyDatabricksWork(
  req: NextRequest, session: SessionPayload, types: ReadonlySet<string> = DATABRICKS_ITEM_TYPES,
): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  return (await pageItemAccess(req, session, types))?.canWrite ? null : requireTenantAdmin(session, ITEM_NEEDED);
}

/**
 * Create an object from the item the request names, and record it there. When a
 * tenant admin creates it without an item, older records of the name are dropped.
 * `create` must fail when the name is in use, or `replaces` be set, which keeps
 * the records; `name` may come from its result.
 */
export async function createDatabricksObject<T>(
  req: NextRequest, session: SessionPayload, kind: DatabricksKind, name: string | ((made: T) => string), create: () => Promise<T>,
  { types = DATABRICKS_ITEM_TYPES, replaces = false }: { types?: ReadonlySet<string>; replaces?: boolean } = {},
): Promise<{ made: T } | { denied: NextResponse }> {
  const access = await pageItemAccess(req, session, types);
  const item = access?.canWrite ? access.item : null;
  const denied = item ? null : requireTenantAdmin(session, ITEM_NEEDED);
  if (denied) return { denied };
  const made = await create();
  const ref = refOf(kind, typeof name === 'string' ? name : name(made));
  if (item) await recordCreatedObject(item, ref);
  else if (!replaces) await forgetObject(ref);
  return { made };
}

/** Delete an object, then drop its records. */
export async function deleteDatabricksObject<T>(kind: DatabricksKind, name: string, remove: () => Promise<T>): Promise<T> {
  const result = await remove();
  await forgetObject(refOf(kind, name));
  return result;
}

/**
 * A refusal, or null when `session` may run a query on the SQL warehouse: the
 * one the deployment shares, or one linked to an item they can open.
 */
export async function denyWarehouseUse(session: SessionPayload, warehouseId: string): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  const linked = await resolveWarehouseItem(warehouseId);
  if ('warehouse' in linked && isDeploymentSharedWarehouse(linked.warehouse)) return null;
  const use = await authorizeWarehouseTarget(session, warehouseId);
  return use.ok ? null : use.res;
}

/**
 * The SQL warehouse to run on: the one asked for, else the first that `session`
 * may use, a running one before a stopped one and a shared one before an item's.
 * Null when the workspace has none.
 */
export async function usableWarehouse(
  session: SessionPayload, requested?: string,
): Promise<{ id: string; denied?: undefined } | { denied: NextResponse } | null> {
  if (requested) {
    const denied = await denyWarehouseUse(session, requested);
    return denied ? { denied } : { id: requested };
  }
  const rank = (w: { id: string; name: string; state?: string }) => (w.state === 'RUNNING' ? 0 : 2) + (isDeploymentSharedWarehouse(w) ? 0 : 1);
  const all = (await listWarehouses()).sort((a, b) => rank(a) - rank(b));
  for (const w of all) {
    if (isDeploymentSharedWarehouse(w) || !(await denyWarehouseUse(session, w.id))) return { id: w.id };
  }
  if (!all.length) return null;
  return {
    denied: apiError(
      'No SQL warehouse here is shared with everyone or linked to an item you can open. Create a Databricks SQL warehouse item, or ask a tenant admin for access to one.',
      403, { code: 'no_usable_warehouse' },
    ),
  };
}

/**
 * A refusal, or null when `session` may start, stop, resize or delete the SQL
 * warehouse: write access to the item it is linked to, or the Scale role.
 */
export async function denyWarehouseChange(session: SessionPayload, warehouseId: string): Promise<NextResponse | null> {
  const denied = await denyIfNoDlzAccess(session, 'scaling');
  if (!denied) return null;
  const linked = await resolveWarehouseItem(warehouseId);
  if (linked.kind !== 'bound' || isDeploymentSharedWarehouse(linked.warehouse)) return denied;
  return (await resolveItemAccessByOid(session, linked.item.id, linked.item.itemType))?.canWrite ? null : denied;
}
