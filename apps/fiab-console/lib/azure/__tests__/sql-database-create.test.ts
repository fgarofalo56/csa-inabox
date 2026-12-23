/** What ARM says about a create: whether it made a new database, and its identity. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/azure/arm-counted-fetch', () => ({ armCountedFetch: h.fetch }));
vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 'T', expiresOnTimestamp: Date.now() + 3_600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});

import { createDatabase, getDatabase, startPointInTimeRestore } from '../azure-sql-client';

const SRV = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Sql/servers/srv';
const reply = (status: number, body: unknown) => h.fetch.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const sent = () => JSON.parse(h.fetch.mock.calls.at(-1)![1].body);

const START = { server: SRV, targetDatabase: 'copy', sourceDatabase: 'db', restorePointInTime: '2026-01-01T00:00:00Z' };
const MAKE: Array<[string, (tags?: Record<string, string>) => Promise<any>]> = [
  ['create', (tags) => createDatabase({ server: SRV, name: 'db', location: 'eastus2', tags })],
  ['restore', (tags) => startPointInTimeRestore({ ...START, tags })],
];

beforeEach(() => h.fetch.mockReset());

// `.` and `..` are not encoded, and a URL resolves them to the parent resource.
it.each(['.', '..'])('sends nothing for the database name %j', async (name) => {
  await expect(getDatabase(SRV, name)).rejects.toMatchObject({ status: 400 });
  expect((await createDatabase({ server: SRV, name, location: 'eastus2' }).catch((e) => ({ ok: false, e }))).ok).toBe(false);
  expect(h.fetch).not.toHaveBeenCalled();
});

describe.each(MAKE)('%s', (_n, go) => {
  // Breaks if every successful PUT counts as a new database.
  it.each([
    [201, { id: 'x' }, true],
    [202, { operation: 'CreateLogicalDatabase' }, true],
    [202, {}, true],
    [200, { id: 'x' }, false],
    [202, { operation: 'UpdateLogicalDatabase' }, false],
  ])('HTTP %i with %j: created is %s', async (status, body, created) => {
    reply(status, body);
    expect(await go()).toMatchObject({ ok: true, created, serverId: SRV });
  });

  it('sends the tags', async () => {
    reply(202, {});
    await go({ a: 'b' });
    expect(sent().tags).toEqual({ a: 'b' });
  });
});

it('getDatabase returns the creation date and tags', async () => {
  reply(200, { name: 'db', tags: { a: 'b' }, properties: { creationDate: '2026-01-01T00:00:00Z' } });
  expect(await getDatabase(SRV, 'db')).toMatchObject({ creationDate: '2026-01-01T00:00:00Z', tags: { a: 'b' } });
});
