/** The SQL hosts read from Azure Resource Manager, and what a partial read reports. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), token: vi.fn() }));
vi.mock('@/lib/azure/arm-counted-fetch', () => ({ armCountedFetch: h.fetch }));
vi.mock('@/lib/azure/arm-credential', () => ({ uamiArmCredential: () => ({ getToken: h.token }) }));

import { armBase } from '../cloud-endpoints';
import { listSqlHosts } from '../sql-host-inventory';

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const server = (fqdn: string) => ({ properties: { fullyQualifiedDomainName: fqdn } });
/** Answers by resource type; anything unnamed is an empty page. */
const answer = (byType: Record<string, unknown>) => h.fetch.mockImplementation(async (url: string) => {
  const hit = Object.entries(byType).find(([t]) => new URL(url).pathname.endsWith(t));
  return hit ? hit[1] : ok({ value: [] });
});

beforeEach(() => {
  h.fetch.mockReset();
  h.token.mockReset().mockResolvedValue({ token: 'T' });
});

describe('listSqlHosts', () => {
  // Breaks if a type, or either Synapse endpoint, is dropped from TYPES.
  it('returns servers, managed instances and both Synapse endpoints', async () => {
    answer({
      '/Microsoft.Sql/servers': ok({ value: [server('a.example'), { properties: {} }] }),
      '/Microsoft.Sql/managedInstances': ok({ value: [server('mi.example')] }),
      '/Microsoft.Synapse/workspaces': ok({ value: [{ properties: { connectivityEndpoints: { sql: 'ws.example', sqlOnDemand: 'ws-od.example' } } }] }),
    });
    expect(await listSqlHosts('sub')).toEqual({ hosts: ['a.example', 'mi.example', 'ws.example', 'ws-od.example'], incomplete: '' });
  });

  it('follows a next page on the ARM host', async () => {
    h.fetch.mockImplementation(async (url: string) => {
      const u = new URL(url);
      if (!u.pathname.endsWith('/Microsoft.Sql/servers')) return ok({ value: [] });
      return u.searchParams.has('p') ? ok({ value: [server('b')] }) : ok({ value: [server('a')], nextLink: `${armBase()}/subscriptions/sub/providers/Microsoft.Sql/servers?p=2` });
    });
    expect(await listSqlHosts('sub')).toEqual({ hosts: ['a', 'b'], incomplete: '' });
  });

  // Breaks if the origin check goes: the fourth fetch would carry the ARM token there.
  it('does not follow a next page on another host', async () => {
    answer({ '/Microsoft.Sql/servers': ok({ value: [server('a')], nextLink: 'https://elsewhere.example/next' }) });
    const r = await listSqlHosts('sub');
    expect(r.hosts).toEqual(['a']);
    expect(r.incomplete).toContain('another host');
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  // Breaks if a failure is returned as a complete, shorter list.
  it('reports an HTTP failure, a network failure and a missing token', async () => {
    answer({ '/Microsoft.Sql/managedInstances': { ok: false, status: 403 }, '/Microsoft.Sql/servers': ok({ value: [server('a')] }) });
    expect(await listSqlHosts('sub')).toEqual({ hosts: ['a'], incomplete: 'listing Microsoft.Sql/managedInstances returned HTTP 403' });
    h.fetch.mockReset().mockRejectedValue(new Error('socket'));
    expect((await listSqlHosts('sub')).incomplete).toContain('socket');
    h.token.mockResolvedValue(null);
    expect((await listSqlHosts('sub')).incomplete).toContain('no Azure Resource Manager token');
  });

  it('stops a listing that never ends, and says it was cut short', async () => {
    h.fetch.mockImplementation(async (url: string) => ok({ value: [], nextLink: url }));
    expect((await listSqlHosts('sub')).incomplete).toContain('cut short');
  });
});
