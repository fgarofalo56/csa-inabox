/**
 * Copilot tools over Synapse, API Management, the lake and Databricks. The
 * check is in the tool, so every path that invokes it applies it, and each rule
 * is the one of the matching route: the caller's own item, the Scale role, or a
 * tenant admin. The item is the `item` argument (`<type>/<id>`) or the page the
 * request came from.
 */
import type { NextResponse } from 'next/server';
import type { ToolContext } from '@/lib/azure/copilot-orchestrator';
import type { SessionPayload } from '@/lib/auth/session';
import type { LoomItemRef } from '@/lib/api/loom-item-header';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { changeSynapseObject, runSynapsePipeline, type SynapseKind } from '@/lib/api/synapse-access';
import { denyApimObject } from '@/lib/api/apim-access';
import { askerSession, refuseTool, toolItem, toolRefusal, type ToolRefusal } from './asker-session';
import * as synapseDev from '@/lib/azure/synapse-dev-client';
import * as adls from '@/lib/azure/adls-client';
import { lakeWriteRefusal } from '@/lib/azure/delta-log-check';
import * as apim from '@/lib/azure/apim-client';
import * as databricks from '@/lib/azure/databricks-client';
import { dedicatedTarget, executeQuery, serverlessTarget, type SynapseTarget } from '@/lib/azure/synapse-sql-client';
import { normalizeAccessMode, resolveAccessMode } from '@/lib/azure/sql-access-mode';
import * as kusto from '@/lib/azure/kusto-client';
import { contextlessKqlError } from '@/lib/azure/kql-database-reference';
import { contextlessDatabaseRefusal } from '@/lib/azure/kql-workspace-db';
import { denyPoolSql } from '@/lib/api/shared-pool-access';
import { isKqlCommand } from '@/lib/azure/kql-external-sources';
import { admitCallerCommand } from '@/lib/azure/kql-source-guard';

export const ITEM_PARAM = {
  type: 'string',
  description: 'The Loom item this works in, as "<type>/<id>". Omit it on an item page.',
} as const;

const NO_USER = refuseTool('Sign in to use this tool.', 'unauthenticated');
/**
 * A tenant admin uses these services without an item. Everyone else works in an
 * item, through the guard of its route.
 */
async function byRole<T>(
  ctx: ToolContext | undefined, asAdmin: () => Promise<T>, inItem: (asker: SessionPayload) => Promise<T | ToolRefusal>,
): Promise<T | ToolRefusal> {
  const asker = askerSession(ctx);
  if (!asker) return NO_USER;
  return isTenantAdmin(asker) ? asAdmin() : inItem(asker);
}
const needItem = (what: string, types: string) =>
  refuseTool(`${what} needs a ${types} item you can use. Open it, or pass item as "<type>/<id>", or ask a tenant admin.`);
const OWN_IDENTITY = refuseTool(
  'This item runs queries under your own identity, which Copilot does not have. Run the query in the item editor.',
  'user_identity_mode',
);

async function gated<T>(
  ctx: ToolContext | undefined, deny: (asker: SessionPayload) => Promise<NextResponse | null>, run: () => Promise<T>,
): Promise<T | ToolRefusal> {
  const asker = askerSession(ctx);
  if (!asker) return NO_USER;
  const denied = await deny(asker);
  return denied ? toolRefusal(denied) : run();
}

/** Resuming the dedicated SQL pool, as the scaling route: the Scale role. */
export const withScaleRole = <T>(ctx: ToolContext | undefined, run: () => Promise<T>) =>
  gated(ctx, (asker) => denyIfNoDlzAccess(asker, 'scaling'), run);

/** SQL on the dedicated pool that every warehouse shares. */
export const withPoolSql = <T>(ctx: ToolContext | undefined, run: () => Promise<T>) => gated(ctx, denyPoolSql, run);

/** A change to the deployment itself: a tenant admin. */
export const withAdminRole = <T>(ctx: ToolContext | undefined, reason: string, run: () => Promise<T>) =>
  gated(ctx, async (asker) => requireTenantAdmin(asker, { reason, remediation: 'Ask a tenant admin to do this.' }), run);

/** A plain listing, as its route: any signed-in user. */
export const withUser = <T>(ctx: ToolContext | undefined, run: () => Promise<T>) => gated(ctx, async () => null, run);

const FABRIC_ADMIN_ONLY = 'Copilot changes and runs Microsoft Fabric and Power BI objects for tenant admins only.';
/** Fabric and Power BI objects have no Loom item that owns them. */
export const withFabricObject = <T>(ctx: ToolContext | undefined, run: () => Promise<T>) => withAdminRole(ctx, FABRIC_ADMIN_ONLY, run);

const KQL_ITEM_TYPES: ReadonlySet<string> = new Set(['kql-database', 'kql-queryset', 'kql-dashboard', 'eventhouse']);

type KqlArgs = { database: string; kql: string; item?: string };
type KqlResult = Awaited<ReturnType<typeof kusto.executeQuery>> | { ok: false; error: string };
type RunKql<T = KqlResult> = (database: string, kql: string) => Promise<T>;

/** KQL, as the KQL query route: the databases of the caller's item, except for a tenant admin. */
const kqlInItem = <T = KqlResult>({ database, kql, item }: KqlArgs, ctx: ToolContext | undefined, asAdmin: RunKql<T>, run: RunKql<T>) =>
  byRole<T>(ctx, () => asAdmin(database, kql), async () => {
    const ref = toolItem(item);
    if (!ref || !KQL_ITEM_TYPES.has(ref.type)) return needItem('Running KQL', 'KQL database');
    const { guardAdxItemRequest } = await import('@/app/api/items/_lib/adx-item-scope');
    const { scopeRequestedDatabase, refuseOtherDatabaseKql } = await import('@/app/api/items/_lib/adx-item-db');
    const guard = await guardAdxItemRequest({
      itemId: ref.id, itemType: ref.type, notFound: 'item not found', allowReadRoles: !isKqlCommand(kql),
    });
    if (guard.res) return toolRefusal(guard.res);
    if (normalizeAccessMode((guard.ctx.item.state as Record<string, unknown> | undefined)?.accessMode) === 'user') return OWN_IDENTITY;
    const scoped = await scopeRequestedDatabase(guard.ctx, database);
    if (scoped.res) return toolRefusal(scoped.res);
    const other = refuseOtherDatabaseKql(kql, scoped.database);
    return other ? toolRefusal(other) : run(scoped.database, kql);
  });

export const adxQueryTool = (args: KqlArgs, ctx: ToolContext | undefined) => kqlInItem(
  args, ctx,
  async (database, kql) => contextlessKqlError(database, kql) ?? kusto.executeQuery(database, kql),
  (database, kql) => kusto.executeQuery(database, kql),
);

/** `adxQueryTool` that also runs management commands, which need edit access to the item. */
export function kqlExecuteTool(args: KqlArgs, ctx: ToolContext | undefined) {
  const run: RunKql = async (database, kql) => {
    await admitCallerCommand(kql, askerSession(ctx));
    return isKqlCommand(kql) ? kusto.executeMgmtCommand(database, kql) : kusto.executeQuery(database, kql);
  };
  return kqlInItem({ ...args, kql: String(args.kql) }, ctx, async (database, kql) => contextlessKqlError(database, kql) ?? run(database, kql), run);
}

/** The tables or the schema of a database: the database of a KQL item the user can open. */
export const kqlLookupTool = <T>(args: { database: string; item?: string }, ctx: ToolContext | undefined, read: (database: string) => Promise<T>) =>
  kqlInItem<T | { ok: false; error: string }>(
    { database: String(args.database), item: args.item, kql: '' }, ctx,
    async (database) => {
      const refused = contextlessDatabaseRefusal(database);
      return refused ? { ok: false, error: refused } : read(database);
    },
    read,
  );

/** Changing a Synapse object, as its route. */
export const withSynapseObject = <T>(ctx: ToolContext | undefined, kind: SynapseKind, name: unknown, run: () => Promise<T>) => {
  let done: { value: T };
  return gated(ctx, (asker) => changeSynapseObject(asker, kind, String(name ?? '').trim(), async () => { done = { value: await run() }; }), async () => done.value);
};

/** Running a Synapse pipeline, as its route. */
export const withSynapseRun = <T>(ctx: ToolContext | undefined, name: unknown, run: () => Promise<T>) => {
  let started: { run: T };
  return gated(ctx, async (asker) => {
    const r = await runSynapsePipeline(asker, String(name ?? '').trim(), run);
    if ('denied' in r) return r.denied;
    started = r;
    return null;
  }, async () => started.run);
};

export const runSynapsePipelineTool = (args: { name: string; parameters?: Record<string, unknown> }, ctx: ToolContext | undefined) =>
  withSynapseRun(ctx, args.name, () => synapseDev.runPipeline(String(args.name).trim(), args.parameters));

/** Create or overwrite an API, as the API routes. */
export const publishApiTool = (
  { apiId, displayName, path, openapiSpec, protocols }:
  { apiId: string; displayName: string; path: string; openapiSpec?: string; protocols?: string[] },
  ctx: ToolContext | undefined,
) => gated(ctx, (asker) => denyApimObject(asker, 'api', String(apiId ?? '')), () => apim.upsertApi(apiId, {
  displayName,
  path,
  protocols: protocols || ['https'],
  ...(openapiSpec ? { value: openapiSpec, format: 'openapi+json' } : {}),
}));

/** The dedicated pool target of a warehouse item the caller can edit. The pool is shared, so it needs the Scale role too. */
async function warehouseTarget(ref: LoomItemRef | null): Promise<{ target: SynapseTarget } | ToolRefusal> {
  if (ref?.type !== 'warehouse' && ref?.type !== 'synapse-dedicated-sql-pool') {
    return needItem('Running SQL on the dedicated pool', 'warehouse or dedicated SQL pool');
  }
  const { guardSynapseItemRequest, scopeSynapseDatabase } = await import('@/app/api/items/_lib/synapse-item-scope');
  const guard = await guardSynapseItemRequest({ itemId: ref.id, itemType: ref.type, notFound: 'item not found' });
  if (guard.res) return toolRefusal(guard.res);
  if (await resolveAccessMode(ref.id, ref.type) === 'user') return OWN_IDENTITY;
  const scoped = await scopeSynapseDatabase(guard.ctx.item, undefined);
  if (!scoped.ok) return refuseTool(scoped.error);
  const { database } = scoped;
  const base = dedicatedTarget();
  return {
    target: database === base.database
      ? base
      : { ...base, database, cacheKey: `dedicated:${process.env.LOOM_SYNAPSE_WORKSPACE}:${database}` },
  };
}

/** The dedicated pool target for the caller's warehouse item, or the deployment's own pool for a tenant admin. */
export const dedicatedToolTarget = (item: unknown, ctx: ToolContext | undefined): Promise<{ target: SynapseTarget } | ToolRefusal> =>
  byRole(ctx, async () => ({ target: dedicatedTarget() }), async (asker) => {
    const denied = await denyPoolSql(asker);
    return denied ? toolRefusal(denied) : warehouseTarget(toolItem(item));
  });

/** T-SQL on the serverless pool, as the serverless query route: confined to the workspace's lakehouses, except for a tenant admin. */
export const serverlessQueryTool = (args: { sql: string; database?: string; item?: string }, ctx: ToolContext | undefined) =>
  byRole(ctx, () => executeQuery(serverlessTarget(args.database || 'master'), args.sql), () => serverlessInItem(args.sql, toolItem(args.item)));

async function serverlessInItem(sql: string, ref: LoomItemRef | null) {
  const { guardSqlPoolQueryItem, confineToWorkspaceLakehouses, SQL_POOL_QUERY_ITEM_TYPES, SQL_POOL_READER_POOL_PREFIX } =
    await import('@/app/api/items/synapse-serverless-sql-pool/_lib/query-scope');
  const { readerTarget, readerBatch } = await import('@/app/api/items/lakehouse/_lib/query-reader');
  if (!ref || !(SQL_POOL_QUERY_ITEM_TYPES as readonly string[]).includes(ref.type)) {
    return needItem('Running SQL on the serverless pool', 'serverless SQL pool');
  }
  const guard = await guardSqlPoolQueryItem(ref.id);
  if (guard.res) return toolRefusal(guard.res);
  if (await resolveAccessMode(ref.id, 'synapse-serverless-sql-pool') === 'user') return OWN_IDENTITY;
  const refused = await confineToWorkspaceLakehouses(sql, guard.ctx.item);
  if (refused) return toolRefusal(refused);
  return executeQuery(readerTarget(SQL_POOL_READER_POOL_PREFIX), readerBatch(sql));
}

interface LakePath { container: string; path: string; account?: string }

type LakeMode = 'list' | 'read' | 'write';

/** A path inside the caller's lakehouse, or any path for a tenant admin. */
const lakePath = (
  { container, path, item }: { container?: string; path?: string; item?: string }, ctx: ToolContext | undefined, mode: LakeMode,
): Promise<LakePath | ToolRefusal> => {
  const at = { container: String(container ?? '').trim(), path: String(path ?? '') };
  return byRole<LakePath>(ctx, async () => at, (asker) => inLakehouse(at, toolItem(item), asker, mode));
};

async function inLakehouse(at: LakePath, ref: LoomItemRef | null, asker: SessionPayload, mode: LakeMode): Promise<LakePath | ToolRefusal> {
  if (ref?.type !== 'lakehouse') return needItem('Working with lake files', 'lakehouse');
  const { authorizeAndBindItem, pathScopeRefusal } = await import('@/app/api/lakehouse/_lib/refusal-envelope');
  const { boundAccountOf, scopePathToRoot } = await import('@/app/api/lakehouse/_lib/item-scope');
  const own = await authorizeAndBindItem(asker, ref.id, { write: mode === 'write' });
  if ('status' in own) return toolRefusal(own);
  const scoped = scopePathToRoot(own.bound, at.container, at.path, mode !== 'list');
  if (!scoped.ok) return toolRefusal(pathScopeRefusal(scoped));
  const account = boundAccountOf(own.bound.abfss);
  return account
    ? { container: scoped.container, path: scoped.path, account }
    : refuseTool('Loom could not read a storage account from this lakehouse binding. Re-run the item provision.', 'no_binding');
}

export async function listLakeTool({ container, prefix, item }: { container: string; prefix?: string; item?: string }, ctx: ToolContext | undefined) {
  const at = await lakePath({ container, path: prefix, item }, ctx, 'list');
  return 'ok' in at ? at : adls.listPaths(at.container, at.path, 200, at.account);
}

export async function readLakeTool(args: { container: string; path: string; item?: string }, ctx: ToolContext | undefined) {
  const at = await lakePath(args, ctx, 'read');
  return 'ok' in at ? at : adls.getMetadata(at.container, at.path, at.account);
}

export async function writeLakeTool(
  { content, contentBase64, ...where }: { container: string; path: string; content: string; contentBase64?: boolean; item?: string },
  ctx: ToolContext | undefined,
) {
  const at = await lakePath(where, ctx, 'write');
  if ('ok' in at) return at;
  const refusal = lakeWriteRefusal(at.container, at.path);
  if (refusal) return refuseTool(refusal);
  const buf = Buffer.from(content, contentBase64 ? 'base64' : 'utf-8');
  await adls.uploadFile(at.container, at.path, buf, contentBase64 ? 'application/octet-stream' : 'text/plain; charset=utf-8', at.account);
  return { ok: true, bytes: buf.length, url: at.account ? adls.pathToHttpsUrlFor(at.account, at.container, at.path) : adls.pathToHttpsUrl(at.container, at.path) };
}

/** SQL on a Databricks warehouse, as its query route: write access to a SQL warehouse item. */
export const databricksQueryTool = (
  { warehouseId, sql, catalog, schema, item }: { warehouseId: string; sql: string; catalog?: string; schema?: string; item?: string },
  ctx: ToolContext | undefined,
) => {
  const query = () => databricks.executeStatement(warehouseId, sql, catalog, schema);
  return byRole(ctx, query, async () => {
    const ref = toolItem(item);
    if (ref?.type !== 'databricks-sql-warehouse') return needItem('Running Databricks SQL', 'databricks-sql-warehouse');
    const { guardSynapseItemRequest } = await import('@/app/api/items/_lib/synapse-item-scope');
    const guard = await guardSynapseItemRequest({ itemId: ref.id, itemType: ref.type, notFound: 'item not found' });
    return guard.res ? toolRefusal(guard.res) : query();
  });
};

/** A notebook run, as the notebook run route: a path inside the caller's notebook item, on a cluster Loom allows. */
export const databricksNotebookTool = (
  { path, clusterId, parameters, runName, item }:
  { path: string; clusterId: string; parameters?: Record<string, any>; runName?: string; item?: string },
  ctx: ToolContext | undefined,
) => {
  const run = (at: string, on: string) => databricks.runNotebook(at, on, parameters || {}, runName);
  return byRole(ctx, () => run(path, clusterId), async () => {
    const ref = toolItem(item);
    if (ref?.type !== 'databricks-notebook') return needItem('Running a Databricks notebook', 'databricks-notebook');
    const { authorizeNotebookItem, resolveAuthorizedClusterId } = await import('@/app/api/items/databricks-notebook/_lib/notebook-exec-scope');
    const { scopeDbxNotebookPath } = await import('@/app/api/items/databricks-notebook/_lib/notebook-path-scope');
    const own = await authorizeNotebookItem(ref.id);
    if (own.denied) return toolRefusal(own.denied);
    const scoped = scopeDbxNotebookPath(own.item, ref.id, path);
    if (!scoped.ok) return refuseTool(scoped.error);
    const cluster = await resolveAuthorizedClusterId(clusterId, { autoStart: false });
    if (!cluster.ok) return refuseTool(cluster.error);
    return run(scoped.path, cluster.clusterId);
  });
};
