/**
 * #5614 (item 6g) - analysis-board and notepad runs execute in the item's OWN
 * workspace database, not the platform default.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - board / notepad run for an item `{workspaceId:'ws-n'}`: the database handed
 *     to executeQuery must be `loomws_...`. Pre-fix it was `loomdb_default`.
 *   - POSITIVE: an item that records a receipt database keeps it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'o', tid: 't', upn: 'u@loom.test', groups: [] } }),
}));
const items = vi.hoisted(() => ({ item: null as any }));
vi.mock('../item-crud', async (importOriginal) => ({
  ...(await importOriginal() as any),
  loadOwnedItem: vi.fn(async () => items.item),
}));
const kusto = vi.hoisted(() => ({
  kustoConfigGate: vi.fn(() => null as any),
  executeQuery: vi.fn(async (_db: string, _kql: string) => ({ columns: ['c'], columnTypes: ['long'], rows: [[1]], rowCount: 1, executionMs: 1, truncated: false })),
  defaultDatabase: vi.fn(() => 'loomdb_default'),
}));
vi.mock('@/lib/azure/kusto-client', () => kusto);

import { POST as notepadRun } from '../../notepad/[id]/run-block/route';
import { POST as boardRun } from '../../analysis-board/[id]/run/route';

const WS = 'ws-n';
const OWN = workspaceDatabaseName(WS);
const ctx = { params: Promise.resolve({ id: 'x-1' }) } as any;
const req = (body: any) => ({ url: 'http://x/', nextUrl: new URL('http://x/'), json: async () => body }) as any;
const BOARD = { board: { source: { kind: 'table', table: 'Events' }, steps: [] } };

beforeEach(() => {
  vi.clearAllMocks();
  kusto.kustoConfigGate.mockReturnValue(null);
});

describe('notepad run-block', () => {
  it('runs on the item workspace database, not the platform default', async () => {
    items.item = { id: 'x-1', itemType: 'notepad', workspaceId: WS, state: {} };
    const res = await notepadRun(req({ kql: 'T | take 1' }), ctx);
    expect(res.status).toBe(200);
    expect(kusto.executeQuery.mock.calls[0][0]).toBe(OWN);
    expect(kusto.executeQuery.mock.calls[0][0]).not.toBe('loomdb_default');
  });

  it('POSITIVE: a recorded receipt database is kept', async () => {
    items.item = {
      id: 'x-1', itemType: 'notepad', workspaceId: WS,
      state: { provisioning: { status: 'created', secondaryIds: { database: 'pad_db' } } },
    };
    await notepadRun(req({ kql: 'T | take 1' }), ctx);
    expect(kusto.executeQuery.mock.calls[0][0]).toBe('pad_db');
  });
});

describe('analysis-board run', () => {
  it('compiles and runs on the item workspace database, not the platform default', async () => {
    items.item = { id: 'x-1', itemType: 'analysis-board', workspaceId: WS, state: {} };
    const res = await boardRun(req(BOARD), ctx);
    expect(res.status).toBe(200);
    expect(kusto.executeQuery.mock.calls[0][0]).toBe(OWN);
  });
});
