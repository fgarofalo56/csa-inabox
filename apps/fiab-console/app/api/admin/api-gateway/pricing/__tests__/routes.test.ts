/**
 * Route contract for /api/admin/api-gateway/pricing/**. Breaking values: a recorded version overwritten on repeat
 * (must be 409); the Unpriced route listing a Commercial price for a Government host; a 403 caller reaching the store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { InMemoryApiplaneRepo } from '@/lib/api-gateway/__tests__/repos/in-memory-repo';
import type { PricingDoc, PricingStore } from '@/lib/api-gateway/pricing/types';

const state = vi.hoisted(() => ({ session: null as unknown, admin: true, deps: null as unknown, facts: [] as unknown[] }));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => state.session,
  tenantScopeId: (s: { claims: { tid?: string; oid: string } }) => s.claims.tid || s.claims.oid,
}));
vi.mock('@/lib/auth/feature-gate', () => ({
  enforceCapability: async () => (state.admin ? null : NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })),
  isTenantAdmin: () => state.admin,
}));
vi.mock('@/lib/api-gateway/pricing/deps', () => ({ getPricingDeps: () => state.deps, listDeployments: async () => state.facts }));

import * as root from '../route';
import * as versions from '../versions/route';
import * as unpriced from '../unpriced/route';
import * as clouds from '../clouds/route';

type Loose = (req?: unknown, ctx?: unknown) => Promise<Response>;
const h = (x: unknown) => x as Loose;
const ctx = { params: Promise.resolve({}) };
const send = (method: string, body?: unknown) => new Request('http://x/api', { method, body: body === undefined ? undefined : JSON.stringify(body) });
const out = async (r: Promise<Response>) => { const res = await r; return { status: res.status, body: await res.json() }; };

beforeEach(() => {
  state.session = { claims: { oid: 'oid-1', tid: 't-1', upn: 'admin@contoso.com' } };
  state.admin = true; state.facts = [];
  const repo = new InMemoryApiplaneRepo<PricingDoc>();
  const store: PricingStore = {
    list: (t, d) => repo.list(t, d), get: (t, id) => repo.get(t, id),
    create: async (doc) => { if (await repo.get(doc.tenantId, doc.id)) return false; await repo.upsert(doc); return true; },
    upsert: async (doc) => { await repo.upsert(doc); },
  };
  state.deps = { store, writeAudit: async () => undefined };
});

describe('pricing routes', () => {
  it('403 without the capability', async () => {
    state.admin = false;
    expect((await out(h(root.GET)(send('GET'), ctx))).status).toBe(403);
  });
  it('GET returns the dated, source-cited seed', async () => {
    const r = await out(h(root.GET)(send('GET'), ctx));
    expect(r.body.data.readDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.body.data.sources.length).toBeGreaterThan(0);
    expect(r.body.data.prices.some((p: { model: string }) => p.model === 'gpt-4o')).toBe(true);
  });
  it('POST versions records (201) then refuses the same id (409)', async () => {
    const body = { cloud: 'AzureUSGovernment', model: 'gpt-4o', deploymentType: 'GlobalStandard', effectiveFrom: '2026-12-01', inputPer1M: 3, outputPer1M: 12 };
    expect((await out(h(versions.POST)(send('POST', body), ctx))).status).toBe(201);
    expect(await out(h(versions.POST)(send('POST', { ...body, inputPer1M: 4 }), ctx))).toMatchObject({ status: 409, body: { code: 'version_exists' } });
    const all = await out(h(root.GET)(send('GET'), ctx));
    expect(all.body.data.prices.filter((p: { layer: string }) => p.layer === 'admin')).toHaveLength(1);
  });
  it('unpriced: Commercial host priced, Government host and unknown model are No price', async () => {
    const base = { endpointId: 'e', endpointName: 'E', endpointCloud: 'AzureCloud', deployment: 'd' };
    state.facts = [
      { ...base, host: 'a.openai.azure.com', model: 'gpt-4o', deploymentType: 'GlobalStandard' },
      { ...base, host: 'g.openai.azure.us', model: 'gpt-4o', deploymentType: 'GlobalStandard' },
      { ...base, host: 'a.openai.azure.com', model: 'mystery', deploymentType: 'GlobalStandard' },
    ];
    const r = await out(h(unpriced.GET)(send('GET'), ctx));
    const d = r.body.data.deployments as Array<{ price: { inputPer1M?: number } | null }>;
    expect(d[0]?.price?.inputPer1M).toBe(2.5);
    expect(d[1]?.price).toBeNull();
    expect(d[2]?.price).toBeNull();
  });
  it('clouds PUT stores an override that changes the Unpriced result', async () => {
    state.facts = [{ endpointId: 'e', endpointName: 'E', endpointCloud: 'AzureCloud', deployment: 'd', host: 'vanity.example.org', model: 'gpt-4o', deploymentType: 'GlobalStandard' }];
    const before = await out(h(unpriced.GET)(send('GET'), ctx));
    expect(before.body.data.deployments[0].price).toBeNull();
    expect((await out(h(clouds.PUT)(send('PUT', { overrides: { 'vanity.example.org': 'AzureCloud' } }), ctx))).status).toBe(200);
    const after = await out(h(unpriced.GET)(send('GET'), ctx));
    expect(after.body.data.deployments[0].price.inputPer1M).toBe(2.5);
    expect((await out(h(clouds.PUT)(send('PUT', { overrides: { h: 'Mars' } }), ctx))).status).toBe(400);
  });
});
