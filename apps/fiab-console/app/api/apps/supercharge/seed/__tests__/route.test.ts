/**
 * POST /api/apps/supercharge/seed - workspace authorization + pool resolution.
 *
 * The route is MUTATING (it writes sample data to the workspace's lakehouse), so
 * it must go through the canonical workspace ladder WITHOUT `allowReadRoles`:
 * a read-only role (canWrite=false) is refused. The old owner-only point read
 * also refused tenant admins / shared-ACL writers (#2947); the ladder admits them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  getSession: vi.fn(),
  access: vi.fn(),
  seed: vi.fn(async () => ({ ok: true, status: 'done' })),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: h.getSession }));
vi.mock('@/lib/auth/workspace-access', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveWorkspaceAccessByOid: h.access,
}));
vi.mock('@/lib/apps/supercharge-seed', () => ({ runSuperchargeSeed: h.seed }));
vi.mock('@/lib/azure/spark-pool-resolver', () => ({
  SparkPoolUnresolvedError: class extends Error {},
  resolveSparkPoolOrThrow: async (requested?: string | null) => ({ ok: true, pool: requested || 'loompool2' }),
}));

import { NextRequest } from 'next/server';
import { POST } from '../route';

const SESSION = { claims: { oid: 'oid-caller', tid: 't-1', groups: [] } };
const post = (body: unknown) =>
  new NextRequest('http://localhost/api/apps/supercharge/seed', { method: 'POST', body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  h.getSession.mockReturnValue(SESSION);
});

describe('POST /api/apps/supercharge/seed', () => {
  it('401 without a session', async () => {
    h.getSession.mockReturnValue(null);
    expect((await POST(post({ workspaceId: 'ws1' }))).status).toBe(401);
  });

  it('REFUSES a read-only role (canWrite=false) with 404 and never starts the seed', async () => {
    // Breaks if the route passes { allowReadRoles: true } (a Viewer would then get 202),
    // or goes back to an owner-only read that ignores roles.
    h.access.mockResolvedValue({ workspace: { id: 'ws1' }, role: 'Viewer', via: 'acl', canWrite: false });
    const res = await POST(post({ workspaceId: 'ws1' }));
    expect(res.status).toBe(404);
    expect(h.seed).not.toHaveBeenCalled();
  });

  it('admits a write-capable role: 202 and the seed runs on the resolved pool (positive pair)', async () => {
    h.access.mockResolvedValue({ workspace: { id: 'ws1' }, role: 'Member', via: 'acl', canWrite: true });
    const res = await POST(post({ workspaceId: 'ws1' }));
    const j = await res.json();
    expect(res.status).toBe(202);
    expect(j.pool).toBe('loompool2');
    expect(h.seed).toHaveBeenCalledWith('loompool2');
  });

  it('404 for a workspace the caller cannot see at all', async () => {
    h.access.mockResolvedValue(null);
    expect((await POST(post({ workspaceId: 'ws1' }))).status).toBe(404);
    expect(h.seed).not.toHaveBeenCalled();
  });
});
