/**
 * POST /api/synapse/kqlscripts/[name]/run: the pool name and the KQL text are
 * checked before a token is requested. The real client and KQL guard run.
 *
 * What breaks these: a pool name put in the host unchecked (from the request or
 * from the saved script), text sent without `assertKqlSources`, a refusal
 * reported as a gateway error, or a caller who is not a tenant admin.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ oid: 'admin', token: vi.fn(), net: vi.fn() }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => ({ claims: { oid: h.oid, tid: 't1', upn: 'u' } }) }));
// Every caller here may edit the script; who may is covered by shared-service-access.test.ts.
vi.mock('@/lib/api/synapse-access', async (orig) => ({ ...(await orig<any>()), denySynapseObject: async () => null }));
vi.mock('@azure/identity', async (orig) => {
  class Fake { getToken = h.token; }
  return { ...(await orig<any>()), DefaultAzureCredential: Fake, ManagedIdentityCredential: Fake, ChainedTokenCredential: Fake };
});
vi.mock('@/lib/azure/fetch-with-timeout', async (orig) => ({ ...(await orig<any>()), fetchWithTimeout: h.net }));

import { POST } from '../route';

const run = (body: unknown) => POST(
  new Request('https://x', { method: 'POST', body: JSON.stringify(body) }) as any,
  { params: Promise.resolve({ name: 'script1' }) } as any,
);
const table = (rows: unknown[]) => new Response(JSON.stringify({ Tables: [{ Columns: [{ ColumnName: 'a' }], Rows: rows }] }), { status: 200 });

beforeEach(() => {
  process.env.LOOM_SYNAPSE_WORKSPACE = 'ws1';
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  h.oid = 'admin';
  h.token.mockReset().mockResolvedValue({ token: 'k', expiresOnTimestamp: Date.now() + 3_600_000 });
  h.net.mockReset().mockImplementation(async () => table([['1']]));
});

describe('kqlscripts run', () => {
  it('runs on a pool of the workspace', async () => {
    expect((await run({ pool: 'pool1', database: 'db', query: 'T | take 1' })).status).toBe(200);
    expect(h.net.mock.calls.map((c) => [new URL(c[0]).host, JSON.parse(c[1].body).csl])).toEqual([['pool1.ws1.kusto.azuresynapse.net', 'T | take 1']]);
  });

  // Breaks if any signed-in user may run it, with a pool named or the saved one.
  it.each([[{ pool: 'pool1', database: 'db', query: 'T' }], [{}]])('is for tenant admins: %j', async (body) => {
    h.oid = 'member';
    const res = await run(body);
    expect(res.status).toBe(403);
    // Breaks if a surface that shows `reason` for this code gets no text.
    expect(await res.json()).toMatchObject({ code: 'admin_only', reason: expect.stringContaining('for tenant admins'), remediation: expect.stringContaining('KQL database') });
    expect(h.token).not.toHaveBeenCalled();
    expect(h.net).not.toHaveBeenCalled();
  });

  it.each(['example.com/', 'example.com#', 'a@example.com', 'a.b', 'a:1', 'a-b', '1a', 'a\\b', '\u00e4b'])('refuses the pool name %s', async (pool) => {
    const res = await run({ pool, database: 'db', query: 'T' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('pool name');
    expect(h.token).not.toHaveBeenCalled();
    expect(h.net).not.toHaveBeenCalled();
  });

  it('checks the pool name of the saved script too', async () => {
    h.net.mockImplementation(async () => new Response(JSON.stringify({
      name: 'script1', properties: { content: { query: 'T', currentConnection: { poolName: 'example.com/', databaseName: 'db' } } },
    }), { status: 200 }));
    expect((await run({})).status).toBe(400);
    // The one request reads the script from the workspace.
    expect(h.net.mock.calls.map((c) => new URL(c[0]).host)).toEqual(['ws1.dev.azuresynapse.net']);
  });

  it.each([
    ["evaluate http_request('https://example.com')", 403],
    ["externaldata(a:string)['https://example.com/a.csv']", 400],
    ["print datetime(') | evaluate http_request('https://example.com')", 400],
    ['.show queries', 403],
  ])('refuses %s, for an admin too', async (query, status) => {
    expect((await run({ pool: 'pool1', database: 'db', query })).status).toBe(status);
    expect(h.token).not.toHaveBeenCalled();
    expect(h.net).not.toHaveBeenCalled();
  });
});
