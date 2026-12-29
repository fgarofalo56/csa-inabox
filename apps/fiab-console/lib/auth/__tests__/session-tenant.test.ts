/**
 * A session or access token that NAMES another tenant is refused, however it was
 * made. The home-tenant cases are the control: without them a decoder that
 * refuses everything would pass.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const docs = new Map<string, any>();
vi.mock('@/lib/azure/cosmos-client', () => ({
  loomPatTokensContainer: async () => ({
    items: { create: async (d: any) => { docs.set(d.id, d); return { resource: d }; } },
    item: (id: string) => ({ read: async () => ({ resource: docs.get(id) }), patch: async () => ({}) }),
  }),
}));
const audit = vi.fn();
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: (e: unknown) => audit(e) }));
vi.mock('@/lib/auth/feature-gate', () => ({ isTenantAdmin: () => false }));

import { decodeSessionCookie, encodeSessionCookie } from '../session';
import { createPatToken, resolvePat } from '../pat';

const HOME = '44444444-4444-4444-4444-444444444444';
const OTHER = '33333333-3333-3333-3333-333333333333';
const prior = { ...process.env };

beforeEach(() => {
  process.env.SESSION_SECRET = 'x'.repeat(32);
  process.env.AZURE_TENANT_ID = HOME;
  docs.clear();
  audit.mockClear();
});
afterEach(() => { process.env = { ...prior }; });

const claims = (tid?: string) => ({ oid: 'o-1', name: 'n', upn: 'u', tid });
const cookie = (tid?: string) =>
  encodeSessionCookie({ claims: claims(tid), exp: Math.floor(Date.now() / 1000) + 600 } as any);

describe('session cookie', () => {
  it('reads a session of this tenant, whatever the letter case', () => {
    expect(decodeSessionCookie(cookie(HOME))?.claims.oid).toBe('o-1');
    expect(decodeSessionCookie(cookie(HOME.toUpperCase()))?.claims.oid).toBe('o-1');
  });
  it('refuses a session of another tenant', () => {
    expect(decodeSessionCookie(cookie(OTHER))).toBeNull();
  });
});

describe('access token', () => {
  it('accepts one made in this tenant and refuses one made in another', async () => {
    const home = await createPatToken({ name: 'a', scope: 'read-only', creator: claims(HOME) as any });
    const other = await createPatToken({ name: 'b', scope: 'read-only', creator: claims(OTHER) as any });
    expect((await resolvePat(`Bearer ${home.token}`))?.claims.tid).toBe(HOME);
    expect(audit).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'pat.use-denied' }));
    expect(await resolvePat(`Bearer ${other.token}`)).toBeNull();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'pat.use-denied', detail: expect.objectContaining({ reason: 'other-tenant' }) }),
    );
  });
});
