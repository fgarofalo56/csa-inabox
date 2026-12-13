/**
 * #5614 item 6b-DB - workspace-delete cascade for the SHARED per-workspace ADX
 * database (`loomws_<workspaceId>`, see `kql-workspace-db.ts`).
 *
 * Item teardown RETAINS that database (siblings share it), so nothing else ever
 * drops it. Deleting the WORKSPACE does.
 *
 * Safety contract:
 *  - The ONLY database this module can delete is `workspaceDatabaseName(<the id of
 *    the workspace being deleted>)`, derived server-side. No name is read from
 *    item state, receipts or the request, so `loomdb_*`, `LOOM_KUSTO_DEFAULT_DB`,
 *    the monitor DB and dedicated/legacy per-item DBs are unreachable by
 *    construction (they follow their own item teardown).
 *  - Retain when unsure: a KQL item whose teardown errored (or has no outcome),
 *    or a failed existence read, keeps the database and says exactly what was
 *    not established. A missing database is success (idempotent).
 *  - No ADX cluster wired -> a clean skip, never a failure.
 *
 * Never throws; every outcome is a row. Server-only.
 */
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';
import { kustoConfigGate, listDatabases } from '@/lib/azure/kusto-client';
import { deleteKustoDatabase } from '@/lib/azure/kusto-arm-client';

export interface KqlDbTeardownRow {
  kind: 'adx-database';
  ref: string;
  result: 'deleted' | 'not_found' | 'skipped' | 'error';
  error?: string;
}

/** The slice of an item / its teardown outcome this module reads. */
export interface KqlTeardownItemLite { id: string; itemType: string }
export interface KqlTeardownOutcomeLite { itemId: string; resources: Array<{ result: string }> }

export interface WorkspaceKqlDbDeps {
  /** `{ missing }` when no ADX cluster is wired (kusto-client `kustoConfigGate`). */
  gate: () => { missing: string } | null;
  listDatabases: () => Promise<Array<{ name: string }>>;
  deleteDatabase: (name: string) => Promise<unknown>;
}

const defaultDeps: WorkspaceKqlDbDeps = {
  gate: kustoConfigGate,
  listDatabases: () => listDatabases(),
  deleteDatabase: (name) => deleteKustoDatabase(name),
};

const KQL_TYPES = new Set(['kql-database', 'eventhouse']);
const short = (e: unknown) => (((e as any)?.message || String(e)) as string).slice(0, 160);

export async function teardownWorkspaceSharedKqlDb(
  workspaceId: string,
  items: KqlTeardownItemLite[],
  outcomes: KqlTeardownOutcomeLite[],
  deps: WorkspaceKqlDbDeps = defaultDeps,
): Promise<KqlDbTeardownRow[]> {
  let db: string;
  try {
    db = workspaceDatabaseName(workspaceId);
  } catch (e) {
    return [{ kind: 'adx-database', ref: String(workspaceId || '(none)'), result: 'skipped', error: `No shared KQL database name can be derived for this workspace id (${short(e)}); nothing deleted.` }];
  }
  let gate: { missing: string } | null;
  try {
    gate = deps.gate();
  } catch (e) {
    return [{ kind: 'adx-database', ref: db, result: 'error', error: `Whether an ADX cluster is configured could not be established (${short(e)}); database ${db} not deleted.` }];
  }
  if (gate) {
    return [{ kind: 'adx-database', ref: db, result: 'skipped', error: `No ADX cluster is configured (${gate.missing} is not set), so there is no shared KQL database to delete; nothing deleted.` }];
  }

  // A KQL item survives item teardown when it has no outcome or any errored resource row.
  const byItem = new Map(outcomes.map((o) => [o.itemId, o]));
  const survivors = items.filter((i) => {
    if (!KQL_TYPES.has(i.itemType)) return false;
    const o = byItem.get(i.id);
    return !o || o.resources.some((r) => r.result === 'error');
  });
  if (survivors.length) {
    return [{ kind: 'adx-database', ref: db, result: 'skipped', error: `${survivors.length} KQL item(s) in this workspace were not cleanly torn down (${survivors.map((s) => s.id).slice(0, 5).join(', ')}); database ${db} retained so their data is not lost.` }];
  }

  let present: boolean;
  try {
    const names = await deps.listDatabases();
    present = names.some((d) => String(d?.name || '').toLowerCase() === db.toLowerCase());
  } catch (e) {
    return [{ kind: 'adx-database', ref: db, result: 'error', error: `Could not list the cluster's databases (${short(e)}); whether ${db} exists was not established, so it was not deleted.` }];
  }
  if (!present) return [{ kind: 'adx-database', ref: db, result: 'not_found' }];

  try {
    await deps.deleteDatabase(db);
    return [{ kind: 'adx-database', ref: db, result: 'deleted' }];
  } catch (e: any) {
    const msg = e?.message || String(e);
    if (e?.status === 404 || /\b404\b|not[\s_-]?found/i.test(msg)) return [{ kind: 'adx-database', ref: db, result: 'not_found' }];
    return [{ kind: 'adx-database', ref: db, result: 'error', error: `Deleting database ${db} failed: ${msg.slice(0, 300)}` }];
  }
}
