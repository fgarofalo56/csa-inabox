/**
 * #5614 6b-DB - workspace delete drops ONLY its own shared ADX database.
 * Each test names the input that breaks it.
 */
import { describe, it, expect, vi } from 'vitest';
import { teardownWorkspaceSharedKqlDb, type WorkspaceKqlDbDeps } from '../shared-kql-db-teardown';
import { workspaceDatabaseName } from '../kql-workspace-db';

const A = '11111111-aaaa-bbbb-cccc-000000000001';
const B = '22222222-aaaa-bbbb-cccc-000000000002';
const DB_A = workspaceDatabaseName(A);
const DB_B = workspaceDatabaseName(B);

const mk = (over: Partial<WorkspaceKqlDbDeps> = {}) => {
  const deleteDatabase = vi.fn(async (_n: string) => ({}));
  const deps: WorkspaceKqlDbDeps = {
    gate: () => null,
    listDatabases: async () => [{ name: DB_A }, { name: DB_B }, { name: 'loomdb_x' }, { name: 'loomdb_workspace_monitor' }],
    deleteDatabase,
    ...over,
  };
  return { deps, deleteDatabase };
};
const ok = (id: string) => ({ itemId: id, resources: [{ result: 'skipped' }, { result: 'deleted' }] });

describe('teardownWorkspaceSharedKqlDb (#5614 6b-DB)', () => {
  it('(a) deletes exactly once, with the name derived from the workspace id - never from item state', async () => {
    // Breaks if the name came from item state/receipts: the item below names loomws_B and loomdb_x.
    const { deps, deleteDatabase } = mk();
    const items = [{ id: 'i1', itemType: 'kql-database', state: { provisioning: { secondaryIds: { database: DB_B, db2: 'loomdb_x' } }, database: DB_B } }];
    const rows = await teardownWorkspaceSharedKqlDb(A, items, [ok('i1')], deps);
    expect(deleteDatabase).toHaveBeenCalledTimes(1);
    expect(deleteDatabase).toHaveBeenCalledWith(DB_A);
    expect(DB_A).not.toBe(DB_B);
    expect(rows).toEqual([{ kind: 'adx-database', ref: DB_A, result: 'deleted' }]);
  });

  it('(b) a KQL item with an errored teardown -> 0 deletes, retained with the reason', async () => {
    // Breaks if survivors are not consulted: the delete would run once.
    const { deps, deleteDatabase } = mk();
    const items = [{ id: 'i1', itemType: 'eventhouse' }];
    const rows = await teardownWorkspaceSharedKqlDb(A, items, [{ itemId: 'i1', resources: [{ result: 'error' }] }], deps);
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(rows[0].result).toBe('skipped');
    expect(rows[0].ref).toBe(DB_A);
    expect(rows[0].error).toMatch(/retained/);
    expect(rows[0].error).toContain('i1');
  });

  it('(b2) a KQL item with NO teardown outcome counts as surviving; a non-KQL item error does not', async () => {
    // Breaks if a missing outcome is treated as clean (delete runs) or if non-KQL errors block (case 2 asserts delete ran).
    const a = mk();
    await teardownWorkspaceSharedKqlDb(A, [{ id: 'i1', itemType: 'kql-database' }], [], a.deps);
    expect(a.deleteDatabase).not.toHaveBeenCalled();
    const b = mk();
    await teardownWorkspaceSharedKqlDb(A, [{ id: 'n1', itemType: 'notebook' }], [{ itemId: 'n1', resources: [{ result: 'error' }] }], b.deps);
    expect(b.deleteDatabase).toHaveBeenCalledTimes(1);
  });

  it('(c) the list read throws -> 0 deletes, error row that states what was not established', async () => {
    // Breaks if a failed read is treated as "absent" (not_found) or "present" (delete).
    const { deps, deleteDatabase } = mk({ listDatabases: async () => { throw new Error('adx 503 busy'); } });
    const rows = await teardownWorkspaceSharedKqlDb(A, [], [], deps);
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0].result).toBe('error');
    expect(rows[0].error).toContain('adx 503 busy');
    expect(rows[0].error).toMatch(/not established/);
  });

  it('(d) DB absent from the list -> not_found, 0 deletes; a DB present only for another workspace is not ours', async () => {
    // Breaks if the match is by prefix / the wrong workspace's DB is deleted.
    const { deps, deleteDatabase } = mk({ listDatabases: async () => [{ name: DB_B }, { name: 'loomdb_x' }] });
    const rows = await teardownWorkspaceSharedKqlDb(A, [], [], deps);
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(rows).toEqual([{ kind: 'adx-database', ref: DB_A, result: 'not_found' }]);
  });

  it('(d2) a 404 on delete (raced away) is success, other failures are errors', async () => {
    // Breaks if a 404 is reported as error, or a 403 swallowed as not_found.
    const gone = mk({ deleteDatabase: async () => { throw Object.assign(new Error('x'), { status: 404 }); } });
    expect((await teardownWorkspaceSharedKqlDb(A, [], [], gone.deps))[0].result).toBe('not_found');
    const denied = mk({ deleteDatabase: async () => { throw Object.assign(new Error('deleteKustoDatabase failed 403'), { status: 403 }); } });
    const r = (await teardownWorkspaceSharedKqlDb(A, [], [], denied.deps))[0];
    expect(r.result).toBe('error');
    expect(r.error).toContain('403');
  });

  it('(e) no ADX wired -> skipped with a true message, nothing listed or deleted, no throw', async () => {
    // Breaks if the gate is ignored (list is called) or reported as an error (would orphan-warn).
    const list = vi.fn(async () => [{ name: DB_A }]);
    const { deps, deleteDatabase } = mk({ gate: () => ({ missing: 'LOOM_KUSTO_CLUSTER_URI' }), listDatabases: list });
    const rows = await teardownWorkspaceSharedKqlDb(A, [], [], deps);
    expect(rows[0].result).toBe('skipped');
    expect(rows[0].error).toContain('LOOM_KUSTO_CLUSTER_URI');
    expect(list).not.toHaveBeenCalled();
    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  it('an empty workspace id derives no name -> skipped, nothing deleted', async () => {
    // Breaks if a fallback name were used (would merge id-less workspaces into one DB).
    const { deps, deleteDatabase } = mk();
    const rows = await teardownWorkspaceSharedKqlDb('', [], [], deps);
    expect(rows[0].result).toBe('skipped');
    expect(deleteDatabase).not.toHaveBeenCalled();
  });
});
