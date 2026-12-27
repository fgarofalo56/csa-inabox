/**
 * The access rule of the dedicated SQL pool that every warehouse item shares.
 *
 * The Console runs statements there with its own rights, so SQL that a caller
 * writes, and loading files, need the Scale role. A statement that Loom writes for
 * one table runs for a caller who can open (or, to change it, edit) the item that
 * recorded creating the table, and for the Scale role. A run as the signed-in user
 * has that user's own rights, so none of these checks apply to it.
 *
 * The serverless endpoint of the same workspace reads every lake the Console can
 * read, so SQL of one's own there needs a tenant admin, unless its text is confined
 * to the lakehouses the caller can open (`lib/report/console-read.ts`).
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { mayUseRecordedObject, readableRecords } from '@/lib/api/recorded-object-access';
import { objectRef } from '@/lib/azure/created-objects';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { deploymentSynapseHosts, sqlHostKey } from '@/lib/azure/sql-host-policy';
import { bracket } from '@/lib/sql/quoting';

/** The record of a table in the shared pool. A dot in a part cannot make two names look the same. */
export const poolTableRef = (database: string, schema: string, table: string): string =>
  objectRef('pool-table', `${bracket(database)}.${bracket(schema)}.${bracket(table)}`);

export const POOL_SQL_REFUSED = 'Running SQL on the shared pool needs the Scale role';
const ASK = 'Ask a tenant admin or someone with the Scale role to run it.';

/** True for the Scale role, which tenant admins hold. */
export const mayRunPoolSql = async (session: SessionPayload | null): Promise<boolean> =>
  !!session && !(await denyIfNoDlzAccess(session, 'scaling'));

/** The endpoint of the deployment's own Synapse workspace that `server` names, or null for any other server. */
export function synapseEndpoint(server: string): 'pool' | 'serverless' | null {
  const at = deploymentSynapseHosts().indexOf(sqlHostKey(server));
  return at < 0 ? null : at === 0 ? 'pool' : 'serverless';
}

/** True when `session` may run any SQL as the Console on that endpoint. */
export const mayRunAnySqlAt = async (endpoint: 'pool' | 'serverless', session: SessionPayload | null): Promise<boolean> =>
  (endpoint === 'pool' ? mayRunPoolSql(session) : !!session && isTenantAdmin(session));

/** The canonical refusal, with the sentence also in `error`, so that every page that shows `error` shows it. */
const refusal = (reason: string): NextResponse =>
  NextResponse.json({ ok: false, error: `${reason} ${ASK}`, code: 'admin_only', reason, remediation: ASK }, { status: 403 });

/** A refusal, or null when `session` may run its own SQL on the shared pool as the Console. */
export async function denyPoolSql(session: SessionPayload): Promise<NextResponse | null> {
  return (await mayRunPoolSql(session)) ? null : refusal(`${POOL_SQL_REFUSED}.`);
}

/** `denyPoolSql` that throws, for code outside a route. */
export async function admitPoolSql(session: SessionPayload | null): Promise<void> {
  if (!(await mayRunPoolSql(session))) throw new EndpointRefusedError(`${POOL_SQL_REFUSED}. ${ASK}`);
}

/** True when `session` may read (or change) one table with a statement that Loom writes. */
async function mayUsePoolTable(session: SessionPayload | null, database: string, schema: string, table: string, mode: 'read' | 'write'): Promise<boolean> {
  if (!session) return false;
  return (await mayUseRecordedObject(session, poolTableRef(database, schema, table), mode)) || (await mayRunPoolSql(session));
}

const noRecord = (schema: string, table: string, mode: 'read' | 'write'): string =>
  `Loom has no record that an item you can ${mode === 'read' ? 'open' : 'edit'} created the table "${schema}.${table}" in the shared SQL pool, so only a tenant admin or someone with the Scale role can use it here.`;

/** A refusal, or null when `session` may read (or change) one table with a statement that Loom writes. */
export async function denyPoolTable(
  session: SessionPayload, database: string, schema: string, table: string, mode: 'read' | 'write',
): Promise<NextResponse | null> {
  return (await mayUsePoolTable(session, database, schema, table, mode))
    ? null
    : refusal(noRecord(schema, table, mode));
}

export const POOL_LIST_NOTE = 'Only what an item you can open created is listed. The Scale role shows the whole shared pool.';

/**
 * Which of `objects` a list for `session` may name: everything with the Scale role,
 * else what an item that the caller can open recorded. `all` tells which of the two.
 */
export async function openPoolTables(
  session: SessionPayload | null, database: string, objects: readonly { schema: string; name: string }[],
): Promise<{ all: boolean; has: (schema: string, name: string) => boolean }> {
  if (await mayRunPoolSql(session)) return { all: true, has: () => true };
  const open = session && objects.length
    ? await readableRecords(session, objects.map((o) => poolTableRef(database, o.schema, o.name)))
    : new Set<string>();
  return { all: false, has: (schema, name) => open.has(poolTableRef(database, schema, name)) };
}

/** `denyPoolTable` that throws, for code outside a route. */
export async function admitPoolTable(
  session: SessionPayload | null, database: string, schema: string, table: string, mode: 'read' | 'write',
): Promise<void> {
  if (!(await mayUsePoolTable(session, database, schema, table, mode))) throw new EndpointRefusedError(`${noRecord(schema, table, mode)} ${ASK}`);
}
