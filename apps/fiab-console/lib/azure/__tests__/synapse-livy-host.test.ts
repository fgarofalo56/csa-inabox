/** The Livy client must reach the Synapse host, and ask for the token, of the cloud it runs in. */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

const scopes: string[] = [];
vi.mock('../spark-identity', () => ({ sparkCredential: { getToken: async (s: string) => { scopes.push(s); return { token: 't', expiresOnTimestamp: 1 }; } } }));
const prior = { ...process.env };
const realFetch = global.fetch;
beforeEach(() => { vi.resetModules(); scopes.length = 0; delete process.env.LOOM_SYNAPSE_DEV_SUFFIX; delete process.env.AZURE_SYNAPSE_DEV_HOST_SUFFIX; process.env.LOOM_SYNAPSE_WORKSPACE = 'ws'; });
afterEach(() => { process.env = { ...prior }; global.fetch = realFetch; });

// BREAKS IF the host or the audience is a constant again: the two rows would be equal.
it.each([
  ['AzureUSGovernment', 'dev.azuresynapse.usgovcloudapi.net'],
  ['AzureCloud', 'dev.azuresynapse.net'],
])('%s uses %s', async (cloud, host) => {
  process.env.AZURE_CLOUD = cloud;
  process.env.LOOM_CLOUD = cloud === 'AzureCloud' ? 'Commercial' : 'GCC-High';
  const urls: string[] = [];
  global.fetch = vi.fn(async (u: any) => { urls.push(String(u)); return Response.json({ id: 1, state: 'idle', log: [] }); }) as any;
  const { getLivySessionLog } = await import('../synapse-livy-client');
  await getLivySessionLog('pool', 1, 0, 10);
  expect(new URL(urls[0]).hostname).toBe(`ws.${host}`);
  expect(scopes[0]).toBe(`https://${host}/.default`);
});
