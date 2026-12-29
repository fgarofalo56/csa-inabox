/**
 * What sign-in asks Entra for. In a tenant where users may not consent to Azure access, asking
 * for it stops the whole sign-in with "Approval required", so a deployment can leave it out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const asked = vi.hoisted(() => [] as string[][]);
vi.mock('@/lib/auth/msal', () => ({
  getMsalClient: () => ({
    getAuthCodeUrl: async (opts: { scopes: string[] }) => { asked.push(opts.scopes); return 'https://login.example.test/authorize'; },
  }),
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimitForKey: async () => null, clientIp: () => '203.0.113.7' }));
vi.mock('next/headers', () => ({ cookies: () => ({ get: () => undefined }) }));

import { GET } from '@/app/auth/sign-in/route';

const BASE = ['openid', 'profile', 'email', 'offline_access', 'User.Read'];
const scopesFor = async (setting: string): Promise<string[]> => {
  vi.stubEnv('LOOM_SIGN_IN_AZURE_ACCESS', setting);
  await GET(new NextRequest('https://loom.example.test/auth/sign-in'));
  return asked[asked.length - 1];
};

describe('sign-in scopes', () => {
  beforeEach(() => {
    asked.length = 0;
    vi.stubEnv('SESSION_SECRET', 'test-secret-test-secret-test-secret-0123456789');
    vi.stubEnv('LOOM_MSAL_CLIENT_ID', 'test-client-id');
    vi.stubEnv('LOOM_MSAL_CLIENT_SECRET', 'test-client-secret');
    vi.stubEnv('AZURE_TENANT_ID', 'test-tenant-id');
  });
  afterEach(() => vi.unstubAllEnvs());

  // Fails if an Azure scope is still requested, or if a base scope is lost with them.
  it('asks only for the basic profile when Azure access is disabled', async () => {
    expect(await scopesFor('disabled')).toEqual(BASE);
    expect(await scopesFor(' Disabled ')).toEqual(BASE);
  });

  // Fails if the setting starts to remove the Azure scopes from deployments that never set it.
  it('asks for both Azure scopes by default', async () => {
    for (const setting of ['', 'enabled']) {
      const scopes = await scopesFor(setting);
      expect(scopes.slice(0, BASE.length)).toEqual(BASE);
      expect(scopes.slice(BASE.length)).toHaveLength(2);
      expect(scopes.slice(BASE.length).every((s) => s.endsWith('/user_impersonation'))).toBe(true);
    }
  });
});
