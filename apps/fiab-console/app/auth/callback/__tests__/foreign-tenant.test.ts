/** An account of another tenant gets no session, and none of its tokens are kept. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HOME = '44444444-4444-4444-4444-444444444444';
const OTHER = '33333333-3333-3333-3333-333333333333';
const h = vi.hoisted(() => ({ tid: '', silent: vi.fn() }));

vi.mock('@azure/msal-node', async (original) => ({
  ...(await original<object>()),
  ConfidentialClientApplication: class {
    async acquireTokenByCode() {
      return { accessToken: 't', expiresOn: new Date(Date.now() + 3600_000), account: { homeAccountId: `o-1.${h.tid}`, tenantId: h.tid, username: 'u@x', name: 'U', idTokenClaims: { tid: h.tid } } };
    }
    async acquireTokenSilent(...a: unknown[]) { h.silent(...a); throw new Error('no token'); }
    getTokenCache() { return { getAllAccounts: async () => [], serialize: () => '{}', deserialize: () => undefined }; }
  },
}));

import { NextRequest } from 'next/server';
import { FOREIGN_TENANT_LOG } from '@/lib/auth/tenant-boundary';
import { GET } from '../route';

const prior = { ...process.env };
let errors: string[];
beforeEach(() => {
  Object.assign(process.env, { SESSION_SECRET: 'x'.repeat(32), AZURE_TENANT_ID: HOME, LOOM_MSAL_CLIENT_ID: 'c', LOOM_MSAL_CLIENT_SECRET: 'unit-test-only', LOOM_AUTH_CSRF_ENABLED: 'false' });
  errors = [];
  h.silent.mockClear();
  vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
});
afterEach(() => { process.env = { ...prior }; vi.restoreAllMocks(); });

async function signIn(tid: string) {
  h.tid = tid;
  const res = await GET(new NextRequest('https://loom.test/auth/callback?code=abc', { headers: { host: 'loom.test' } }));
  return { cookies: res.headers.get('set-cookie') || '', body: await res.text() };
}

describe('sign-in', () => {
  it('starts a session for an account of this tenant', async () => {
    expect((await signIn(HOME)).cookies).toMatch(/loom_session=[^;]+/);
    expect(errors.join()).not.toContain(FOREIGN_TENANT_LOG);
  });
  // BREAKS IF the check goes, or moves below the token capture.
  it('refuses an account of another tenant, keeps nothing, and writes the line the alert reads', async () => {
    const r = await signIn(OTHER);
    expect(r.cookies).not.toMatch(/loom_session=[^;]/);
    expect(r.body).toContain('/auth/blocked?cause=other_tenant');
    expect(h.silent).not.toHaveBeenCalled();
    expect(errors.join()).toContain(FOREIGN_TENANT_LOG);
  });
});
