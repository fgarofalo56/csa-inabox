/**
 * Route contract for /api/admin/api-gateway/cost-centers/**: gate, envelope, 409 refusals, removal with pending.
 * Breaking values: DELETE general returning 200; a 403 gate that still runs the handler; a member removal that
 * hides the pending count; backfill run twice creating twice.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { makeDeps } from '@/lib/api-gateway/cost-centers/__tests__/fixtures';

const state = vi.hoisted(() => ({ session: null as unknown, admin: true, deps: null as unknown, workspaces: [] as unknown[], system: false }));

vi.mock('@/lib/auth/session', () => ({
  getSession: () => state.session,
  tenantScopeId: (s: { claims: { tid?: string; oid: string } }) => s.claims.tid || s.claims.oid,
}));
vi.mock('@/lib/auth/feature-gate', () => ({
  enforceCapability: async () => (state.admin ? null : NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })),
  isTenantAdmin: () => state.admin,
}));
vi.mock('@/lib/api-gateway/cost-centers/deps', () => ({ getCostCenterDeps: () => state.deps }));
vi.mock('@/lib/access/sweep-auth', () => ({ isSweepSystemCaller: () => state.system }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  workspacesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: state.workspaces }) }) } }),
}));
vi.mock('@/lib/azure/workspace-roles-client', () => ({ listWorkspaceRoles: async () => [] }));

import * as root from '../route';
import * as one from '../[id]/route';
import * as members from '../[id]/members/route';
import * as recheck from '../[id]/recheck/route';
import * as backfill from '../backfill/route';

type Loose = (req?: unknown, ctx?: unknown) => Promise<Response>;
const h = (x: unknown) => x as Loose;
const ctxFor = (params: Record<string, string> = {}) => ({ params: Promise.resolve(params) });
const post = (body: unknown, url = 'http://x/api') => new Request(url, { method: 'POST', body: JSON.stringify(body) });
const out = async (r: Promise<Response>) => { const res = await r; return { status: res.status, body: await res.json() }; };

beforeEach(() => {
  state.session = { claims: { oid: 'oid-1', tid: 't-1', upn: 'admin@contoso.com' } };
  state.admin = true; state.system = false; state.workspaces = [];
  state.deps = makeDeps({ grants: { async countForCostCenter() { return 0; }, async revokeForMember() { return { revoked: 0, locked: 1 }; } } });
});

describe('cost-centers routes', () => {
  it('a caller without the capability gets 403 and nothing is read', async () => {
    state.admin = false;
    const r = await out(h(root.GET)(new Request('http://x/api'), ctxFor()));
    expect(r.status).toBe(403);
    expect((state.deps as { audits: unknown[] }).audits).toEqual([]);
  });
  it('GET seeds the built-in general as the tenant default', async () => {
    const r = await out(h(root.GET)(new Request('http://x/api'), ctxFor()));
    expect(r.status).toBe(200);
    expect(r.body.data.centers.map((c: { code: string }) => c.code)).toEqual(['general']);
    expect(r.body.data.defaultCostCenterId).toBe('cc-general');
  });
  it('POST creates (201); a duplicate code is 409 duplicate_code; a missing code is 400', async () => {
    expect((await out(h(root.POST)(post({ code: 'team-a' }), ctxFor()))).status).toBe(201);
    const dup = await out(h(root.POST)(post({ code: 'TEAM-A' }), ctxFor()));
    expect(dup).toMatchObject({ status: 409, body: { code: 'duplicate_code' } });
    expect((await out(h(root.POST)(post({}), ctxFor()))).status).toBe(400);
  });
  it('DELETE general is 409 builtIn', async () => {
    await out(h(root.GET)(new Request('http://x/api'), ctxFor()));
    const r = await out(h(one.DELETE)(new Request('http://x/api', { method: 'DELETE' }), ctxFor({ id: 'cc-general' })));
    expect(r).toMatchObject({ status: 409, body: { ok: false, code: 'builtIn', reasons: expect.arrayContaining(['builtIn']) } });
  });
  it('member removal reports the pending revoke, and recheck reports it still pending', async () => {
    const created = await out(h(root.POST)(post({ code: 'team-b', members: [{ id: 'u1', type: 'user' }] }), ctxFor()));
    const id = created.body.data.costCenter.id as string;
    const rm = await out(h(members.DELETE)(new Request(`http://x/api?principalId=u1`, { method: 'DELETE' }), ctxFor({ id })));
    expect(rm.status).toBe(200);
    expect(rm.body.data.revoke).toEqual({ revoked: 0, pending: 1, grantsAvailable: true });
    expect(rm.body.data.costCenter.recheckPending).toHaveLength(1);
    const re = await out(h(recheck.POST)(post({}), ctxFor({ id })));
    expect(re.body.data.stillPending).toBe(1);
    expect((await out(h(members.DELETE)(new Request('http://x/api', { method: 'DELETE' }), ctxFor({ id })))).status).toBe(400);
  });
  it('backfill creates once for a session caller and not again; the system caller path works without a session', async () => {
    state.workspaces = [{ id: 'ws-1', name: 'Alpha', tenantId: 'oid-1', tid: 't-1' }, { id: 'ws-2', name: 'Beta', tenantId: 'oid-1', tid: 't-1' }, { id: 'ws-3', name: 'Gone', tenantId: 'oid-1', tid: 't-1', state: 'Deleted' }];
    const first = await out(h(backfill.POST)(post({})));
    expect(first.body.data).toMatchObject({ workspaces: 2, created: 2, existing: 0 });
    state.session = null; state.system = true;
    const second = await out(h(backfill.POST)(post({})));
    expect(second.body.data).toMatchObject({ created: 0, existing: 2 });
  });
  it('backfill without the capability and without the system token is refused', async () => {
    state.admin = false;
    expect((await out(h(backfill.POST)(post({})))).status).toBe(403);
  });
});
