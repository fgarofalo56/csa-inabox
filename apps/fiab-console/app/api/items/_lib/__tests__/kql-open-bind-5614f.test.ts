/**
 * #5614 item 6f - a KQL item with no record of its workspace database is bound
 * when it is opened, by a caller who may write to its workspace; and no item in
 * a workspace is ever answered with the platform default database.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - contributor test: a receipt-less item opened by a caller whose write-scoped
 *     authorization passes. Without the open-time hook `autoBindOnOpen` is called
 *     0 times and the answer is the unbound fallback; with a hook that ignores the
 *     bound result, `database` is not the receipt's database.
 *   - reader test: the write-scoped authorization is DENIED (a read role). A hook
 *     that binds without that check calls `autoBindOnOpen` once -> the 0-call
 *     assertion fails. The answer must still be the workspace database.
 *   - resolver tests: a receipt-less kql-database / eventhouse WITH a workspace id.
 *     The pre-fix resolver returned 'loomdb_default' for it. Paired with the
 *     positive controls: a recorded item keeps its record, and an item type that is
 *     not a KQL item (and an item with no workspace) still gets the default.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const auth = vi.hoisted(() => ({ calls: [] as Array<{ allowReadRoles?: boolean }>, denyWrite: false }));
vi.mock('@/lib/auth/workspace-guard', () => ({
  authorizeItemWorkspace: vi.fn(async (_s: unknown, o: { allowReadRoles?: boolean }) => {
    auth.calls.push({ allowReadRoles: o.allowReadRoles });
    if (!o.allowReadRoles && auth.denyWrite) return { status: 403 } as any;
    return null;
  }),
}));

const bind = vi.hoisted(() => ({ calls: 0, impl: null as null | ((item: any) => Promise<any>) }));
vi.mock('@/lib/azure/auto-bind', () => ({
  autoBindOnOpen: vi.fn(async (item: any) => { bind.calls += 1; return bind.impl!(item); }),
}));

const store = vi.hoisted(() => ({ item: null as any }));
vi.mock('@/lib/azure/kusto-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/azure/kusto-client')>()),
  loadKustoItemUnscoped: vi.fn(async () => store.item),
}));

import { loadKqlDatabaseForRead, adxDatabaseOfLoadedItem } from '../adx-loaded-item-db';
import { resolveItemDatabase, recordedItemDatabase } from '../adx-item-scope';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

const SESSION = { claims: { oid: 'o', tid: 't' } } as any;
const WS = 'ws-1';
const WSDB = workspaceDatabaseName(WS);
const RECEIPT = { status: 'created', secondaryIds: { database: WSDB, shared: 'true' } };

function receiptless(itemType = 'kql-database'): any {
  return { id: 'k1', itemType, workspaceId: WS, displayName: 'K', state: {} };
}

beforeEach(() => {
  auth.calls.length = 0;
  auth.denyWrite = false;
  bind.calls = 0;
  bind.impl = async (item: any) => {
    item.state = { ...item.state, kqlDatabase: WSDB, provisioning: RECEIPT };
    return { bound: WSDB, outcome: { status: 'bound' }, persisted: true };
  };
  store.item = receiptless();
});

describe('open-time bind', () => {
  it('a contributor opening a receipt-less item binds it once and the answer is the workspace database', async () => {
    const r = await loadKqlDatabaseForRead(SESSION, 'k1');
    expect(r.res).toBeUndefined();
    // Breaks if the hook is absent (0 calls) or called twice.
    expect(bind.calls).toBe(1);
    const db = adxDatabaseOfLoadedItem(r.item);
    expect(db).toEqual({ ok: true, database: WSDB });
    expect(recordedItemDatabase(r.item)).toBe(WSDB);
  });

  it('a read-role caller does NOT trigger the bind (0 calls) and still gets its workspace database, not the default', async () => {
    auth.denyWrite = true;
    const r = await loadKqlDatabaseForRead(SESSION, 'k1');
    expect(r.res).toBeUndefined();
    // Breaks if the bind is not behind the write-scoped authorization.
    expect(bind.calls).toBe(0);
    expect(auth.calls.some((c) => !c.allowReadRoles)).toBe(true);
    const db = adxDatabaseOfLoadedItem(r.item);
    expect(db).toEqual({ ok: true, database: WSDB });
    expect((db as any).database).not.toBe('loomdb_default');
  });

  it('an item that already has a receipt is not bound again (0 calls)', async () => {
    store.item = { ...receiptless(), state: { provisioning: RECEIPT, kqlDatabase: WSDB } };
    await loadKqlDatabaseForRead(SESSION, 'k1');
    expect(bind.calls).toBe(0);
  });

  it('a bind that throws leaves the item as loaded and the open still answers with the workspace database', async () => {
    bind.impl = async () => { throw new Error('arm down'); };
    const r = await loadKqlDatabaseForRead(SESSION, 'k1');
    expect(bind.calls).toBe(1);
    expect(adxDatabaseOfLoadedItem(r.item)).toEqual({ ok: true, database: WSDB });
  });

  it('a bind that does not complete (retry outcome) leaves the item as loaded', async () => {
    bind.impl = async () => ({ bound: null, outcome: { status: 'retry' }, persisted: false });
    const r = await loadKqlDatabaseForRead(SESSION, 'k1');
    expect(recordedItemDatabase(r.item)).toBeNull();
    expect(adxDatabaseOfLoadedItem(r.item)).toEqual({ ok: true, database: WSDB });
  });
});

describe('resolveItemDatabase never hands a workspace KQL item the platform default', () => {
  it.each(['kql-database', 'eventhouse'])('a receipt-less %s with a workspace id resolves its workspace database', (t) => {
    // Breaks on the pre-fix resolver: it returned 'loomdb_default'.
    expect(resolveItemDatabase(receiptless(t))).toBe(WSDB);
  });

  it('positive controls: a recorded database wins; a non-KQL item type now ALSO gets its workspace database (#5614g); only an item with no workspace keeps the default', () => {
    expect(resolveItemDatabase({ ...receiptless(), state: { provisioning: { status: 'created', secondaryIds: { database: 'ownerdb' } } } })).toBe('ownerdb');
    expect(resolveItemDatabase({ ...receiptless('graph-model') })).toBe(WSDB);
    expect(resolveItemDatabase({ ...receiptless(), workspaceId: undefined })).toBe('loomdb_default');
    expect(adxDatabaseOfLoadedItem(null)).toEqual({ ok: true, database: 'loomdb_default' });
  });

  it("another workspace's database named on the item is not resolved: the item gets its OWN workspace database", () => {
    const foreign = workspaceDatabaseName('ws-other');
    expect(foreign).not.toBe(WSDB);
    expect(resolveItemDatabase({ ...receiptless(), state: { provisioning: { status: 'created', secondaryIds: { database: foreign } } } })).toBe(WSDB);
  });
});
