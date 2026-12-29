/** Spark code is never submitted as the Console. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const used = vi.fn();
vi.mock('../aca-managed-identity', () => ({
  AcaManagedIdentityCredential: class {
    constructor(private o: { clientId?: string }) {}
    async getToken() { used(this.o.clientId); return { token: 't', expiresOnTimestamp: 1 }; }
  },
}));
import { sparkCredential } from '../spark-identity';

const prior = { ...process.env };
beforeEach(() => {
  used.mockClear();
  Object.assign(process.env, { IDENTITY_ENDPOINT: 'http://localhost/msi', LOOM_UAMI_CLIENT_ID: 'console-id', LOOM_SPARK_UAMI_CLIENT_ID: 'spark-id' });
});
afterEach(() => { process.env = { ...prior }; });

describe('sparkCredential', () => {
  it('uses the Spark identity', async () => {
    await sparkCredential.getToken('s');
    expect(used).toHaveBeenCalledWith('spark-id');
  });
  it.each([undefined, '', 'console-id', 'CONSOLE-ID'])('refuses to submit when it is %j', async (v) => {
    if (v === undefined) delete process.env.LOOM_SPARK_UAMI_CLIENT_ID; else process.env.LOOM_SPARK_UAMI_CLIENT_ID = v;
    await expect(sparkCredential.getToken('s')).rejects.toThrow(/other than the Console identity/);
    expect(used).not.toHaveBeenCalled();
  });
});
