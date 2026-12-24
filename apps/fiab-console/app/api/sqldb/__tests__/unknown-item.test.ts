/**
 * The object navigator (`/api/sqldb/*`) with an id that names no item: 404,
 * and no connection to any database. What breaks these: the deployment's
 * default server used for an id that was not found.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  token: vi.fn(), net: vi.fn(), listTables: vi.fn(async () => []), item: null as any, denied: vi.fn(async () => null),
  conn: vi.fn(async (): Promise<any> => null), fabric: '',
}));
vi.mock('@azure/identity', async (orig) => {
  class Fake { getToken = h.token; }
  return { ...(await orig<any>()), DefaultAzureCredential: Fake, ManagedIdentityCredential: Fake, ChainedTokenCredential: Fake };
});
vi.mock('@/lib/azure/fetch-with-timeout', async (orig) => ({ ...(await orig<any>()), fetchWithTimeout: h.net }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => ({ claims: { oid: 'u', tid: 't', upn: 'u' } }) }));
vi.mock('@/lib/auth/workspace-guard', async (orig) => ({ ...(await orig<any>()), authorizeWorkspace: async () => null }));
vi.mock('@/lib/auth/workspace-access', async (orig) => ({ ...(await orig<any>()), readWorkspaceById: async () => ({ id: 'w' }) }));
vi.mock('@/lib/auth/fabric-workspace-target', () => ({ consoleFabricTarget: () => ({ id: h.fabric }), denyFabricTarget: () => null }));
vi.mock('@/lib/azure/fabric-client', async (orig) => ({ ...(await orig<any>()), getFabricSqlDatabaseConnection: h.conn }));
vi.mock('@/lib/api/sql-refusal', async (orig) => ({ ...(await orig<any>()), denyItemSqlTarget: h.denied }));
vi.mock('@/app/api/items/_lib/sql-server-scope', () => ({
  SQL_EDITOR_ITEM_TYPES: [], boundConnection: () => ({ server: '', database: '' }), loadOwnedSqlItem: async () => h.item,
}));
vi.mock('@/lib/azure/sql-objects-client', async (orig) => ({ ...(await orig<any>()), listTables: h.listTables }));

import { GET } from '../tables/route';

const ENV = ['LOOM_AZURE_SQL_DEFAULT_SERVER', 'LOOM_AZURE_SQL_DEFAULT_DB', 'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER', 'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const get = (query: string) => GET(new NextRequest(`http://localhost/api/sqldb/tables?${query}`));

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_AZURE_SQL_DEFAULT_SERVER = 'default.database.windows.net';
  process.env.LOOM_AZURE_SQL_DEFAULT_DB = 'defaultdb';
  vi.clearAllMocks();
  h.item = null;
  h.fabric = '';
});
afterEach(() => { for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

describe('an id that names no item', () => {
  it.each([
    ['without a workspace', 'id=nope', ''],
    ['in a workspace without a Fabric mapping', 'id=nope&workspaceId=w', ''],
    ['in a workspace whose Fabric workspace has no such database', 'id=nope&workspaceId=w', 'fab'],
    ['with a server named in the request', 'id=nope&workspaceId=w&server=other&database=d', ''],
  ])('is 404 %s', async (_n, query, fabric) => {
    h.fabric = fabric;
    const res = await get(query);
    expect(res.status).toBe(404);
    expect(h.listTables).not.toHaveBeenCalled();
    expect(h.token).not.toHaveBeenCalled();
    expect(h.net).not.toHaveBeenCalled();
  });
  // Breaks if the 404 also covers a saved item that has no connection yet.
  it('a saved item without a connection still uses the default, after the check of the item', async () => {
    h.item = { id: 'i', state: {} };
    expect((await get('id=i&workspaceId=w')).status).toBe(200);
    expect(h.denied).toHaveBeenCalledWith(expect.anything(), h.item, 'default.database.windows.net', 'defaultdb');
    expect(h.listTables).toHaveBeenCalledTimes(1);
  });
});
