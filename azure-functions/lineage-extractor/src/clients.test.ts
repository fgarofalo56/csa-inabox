import { afterEach, describe, expect, it, vi } from 'vitest';

const asked = vi.hoisted(() => [] as string[]);
vi.mock('@azure/identity', () => ({
  DefaultAzureCredential: class {
    async getToken(scope: string) {
      asked.push(scope);
      return { token: 't', expiresOnTimestamp: 0 };
    }
  },
}));
import { runSources } from './clients';

afterEach(() => vi.unstubAllEnvs());

describe('runSources', () => {
  it('asks for the Synapse service token, not one for the workspace host', async () => {
    // A workspace host in the scope turns this red. The managed identity endpoint refuses that audience.
    vi.stubEnv('LOOM_ADF_NAME', '');
    vi.stubEnv('LOOM_ADF_FACTORY', '');
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', 'syn-x');
    vi.stubEnv('LOOM_SYNAPSE_DEV_SUFFIX', 'dev.azuresynapse.usgovcloudapi.net');
    const sources = await runSources();
    expect(asked).toEqual(['https://dev.azuresynapse.usgovcloudapi.net/.default']);
    expect(sources[0].base).toBe('https://syn-x.dev.azuresynapse.usgovcloudapi.net');
  });
});
