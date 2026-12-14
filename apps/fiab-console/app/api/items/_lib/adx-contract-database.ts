/**
 * #5614 (item 6e-b) - the ADX database a data contract / data product / data
 * quality check runs against, resolved from the workspace's recorded KQL items.
 *
 * A data contract's `state.databaseName` is the contract's OWN configuration: it
 * names the database whose table the contract describes. It is not a provisioning
 * receipt, so a name read from it (or from an introspect request body) is only
 * used when it is one the caller may use in THE CONTRACT'S WORKSPACE:
 *
 *   - empty                                -> the workspace's own `loomws_<ws>`;
 *   - the platform default database        -> 403 (it is not any workspace's);
 *   - the workspace's own `loomws_<ws>`    -> itself;
 *   - a database an AUTHORIZED KQL database / eventhouse item of the same
 *     workspace records (receipt, `adxCreatedDatabases`, entitled declared name)
 *                                          -> itself;
 *   - another workspace's `loomws_*`, or another platform database -> 403;
 *   - any other name no such item records  -> 409 `needsRepick`.
 *
 * Nothing here queries Kusto. A refusal is returned BEFORE any ADX call and names
 * the database the caller supplied, never one it did not.
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import {
  isForeignWorkspaceDatabase,
  isPlatformDatabase,
  workspaceDatabaseName,
} from '@/lib/azure/kql-workspace-db';
import { declaredDatabases, recordedItemDatabase } from './adx-item-scope';
import { resolveDataSourceItem, workspaceDataSourceItems } from './adx-data-source';

export type ContractDatabaseResolution =
  | { ok: true; database: string }
  | { ok: false; status: 403 | 409; error: string };

/** The workspace's own shared database name, or null when it cannot be named. */
function ownWorkspaceDb(workspaceId: string): string | null {
  try { return workspaceDatabaseName(workspaceId); } catch { return null; }
}

/**
 * Resolve the database named by a contract-ish `declared` value for a caller in
 * `workspaceId`. Does not call Kusto.
 */
export async function resolveContractDatabase(
  session: SessionPayload,
  workspaceId: string | undefined,
  declared: unknown,
): Promise<ContractDatabaseResolution> {
  const name = typeof declared === 'string' ? declared.trim() : '';
  const ws = (workspaceId || '').trim();
  if (!name) {
    const own = ws ? ownWorkspaceDb(ws) : null;
    if (own) return { ok: true, database: own };
    return {
      ok: false,
      status: 409,
      error: 'This item has no workspace recorded, so its own database cannot be resolved. Pick a KQL database from the list.',
    };
  }
  if (isForeignWorkspaceDatabase(name, ws)) {
    return {
      ok: false,
      status: 403,
      error: `The database "${name}" belongs to a different workspace; KQL databases are isolated per workspace, so the request was refused.`,
    };
  }
  if (isPlatformDatabase(name)) {
    return {
      ok: false,
      status: 403,
      error: `The database "${name}" is a platform database and cannot be used here.`,
    };
  }
  if (!ws) {
    return {
      ok: false,
      status: 409,
      error: `The database "${name}" cannot be verified: this item has no workspace recorded. Pick a KQL database from the list.`,
    };
  }
  if (name === ownWorkspaceDb(ws)) return { ok: true, database: name };

  let owners: Awaited<ReturnType<typeof workspaceDataSourceItems>> = [];
  try {
    owners = (await workspaceDataSourceItems(ws)).filter(
      (it) => recordedItemDatabase(it) === name || declaredDatabases(it).includes(name),
    );
  } catch {
    owners = [];
  }
  // Every refusal states its OWN cause: `resolveDataSourceItem` refuses with 403
  // (caller not authorized, or the item names another workspace's database) or
  // 409 (the item names a database it has no provisioning record for).
  let refusal: Extract<Awaited<ReturnType<typeof resolveDataSourceItem>>, { ok: false }> | null = null;
  for (const owner of owners) {
    const r = await resolveDataSourceItem(session, owner.id, { workspaceId: ws });
    if (r.ok) return { ok: true, database: name };
    if (!refusal) refusal = r;
  }
  if (refusal) {
    return {
      ok: false,
      status: refusal.status === 403 ? 403 : 409,
      error: `The KQL item that records the database "${name}" cannot be used for it: ${refusal.error}`,
    };
  }
  return {
    ok: false,
    status: 409,
    error: `The database "${name}" is not recorded by any KQL database or eventhouse in this workspace, so it cannot be verified as one this item may use. Pick a database from the list.`,
  };
}

/** The JSON refusal for a failed {@link resolveContractDatabase}. */
export function refuseContractDatabase(r: Extract<ContractDatabaseResolution, { ok: false }>): NextResponse {
  return NextResponse.json(
    { ok: false, error: r.error, ...(r.status === 409 ? { needsRepick: true } : {}) },
    { status: r.status },
  );
}

/**
 * The databases a contract in `workspaceId` may name, for the picker: the
 * workspace's own shared database plus every database recorded by an authorized
 * KQL item of the workspace. Names only; never another workspace's.
 */
export async function listContractDatabases(session: SessionPayload, workspaceId: string): Promise<string[]> {
  // The platform default is accepted by `resolveContractDatabase` for every
  // workspace, so the picker offers it (the caller labels it via `defaultDatabase()`).
  const out = new Set<string>();
  const own = ownWorkspaceDb(workspaceId);
  if (own) out.add(own);
  for (const it of await workspaceDataSourceItems(workspaceId)) {
    const r = await resolveDataSourceItem(session, it.id, { workspaceId });
    if (!r.ok) continue;
    out.add(r.database);
    for (const d of declaredDatabases(it)) out.add(d);
  }
  return [...out].sort();
}
