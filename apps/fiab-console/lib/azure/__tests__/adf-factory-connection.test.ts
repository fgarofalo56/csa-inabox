/**
 * An item reaches a Data Factory other than the deployment's only after a tenant
 * admin connected it. `state.factory*` alone is a claim; `adfFactoryBinding` is
 * the server's record.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: 'sub-a', LOOM_DLZ_RG: 'rg-dlz', LOOM_ADF_NAME: 'adf-default', LOOM_TENANT_ADMIN_OID: 'admin',
  });
  for (const k of ['LOOM_ADF_SUB', 'LOOM_ADF_RG', 'LOOM_ADF_FACTORY', 'LOOM_TENANT_ADMIN_GROUP_ID']) delete process.env[k];
  return { oid: 'user', canWrite: true, doc: null as any, saved: [] as any[], created: [] as any[], found: null as any };
});

vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => ({ claims: { oid: h.oid, tid: 't', upn: 'u' }, exp: 9e9 }) }));
vi.mock('@/lib/auth/workspace-access', () => ({
  resolveWorkspaceAccessByOid: async () => ({ role: 'x', canWrite: h.canWrite }), ambientAccessOptsFor: async () => ({}),
}));
vi.mock('@/lib/auth/workspace-guard', () => ({ authorizeItemWorkspace: async () => null, authorizeWorkspace: async () => null }));
vi.mock('@/lib/azure/resource-graph-coords', () => ({ discoverFirstResourceOfType: async () => h.found }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: h.doc ? [h.doc] : [] }) }), create: async (d: any) => { h.created.push(d); return { resource: d }; } },
    item: () => ({ read: async () => ({ resource: h.doc }), replace: async (d: any) => { h.saved.push(d); return { resource: d }; } }),
  }),
  workspacesContainer: async () => ({ item: () => ({ read: async () => ({ resource: { id: 'w', tenantId: h.oid } }) }) }),
  tenantSettingsContainer: async () => ({ item: () => ({ read: async () => ({}), delete: async () => ({}) }) }),
}));
const adf = vi.hoisted(() => ({
  listPipelines: vi.fn(async () => [{ name: 'p' }]), upsertPipeline: vi.fn(async () => ({ name: 'p' })), getPipeline: vi.fn(async () => ({ name: 'p', properties: { activities: [{}] } })),
  listMountedFactoryPipelines: vi.fn(async () => []), listMountedFactoryTriggers: vi.fn(async () => []), listMountedFactoryRuns: vi.fn(async () => []),
  runMountedFactoryPipeline: vi.fn(async () => ({ runId: 'r' })),
}));
vi.mock('@/lib/azure/object-claims', () => ({ withObjectClaim: async (_ref: string, work: (held: () => Promise<void>) => Promise<unknown>) => ({ busy: false, value: await work(async () => undefined) }) }));
vi.mock('@/lib/azure/adf-client', async (orig) => ({ ...(await orig<object>()), ...adf }));

import { factoryKey, isConnectedFactory, isDeploymentFactory } from '../adf-factory-context';
import { resolveBinding, FactoryNotConnectedError } from '../pipeline-binding';
import { adfPipelineAutoBind } from '../auto-bind-providers';
import { assertNoServerDerivedScopeChange } from '@/app/api/items/_lib/server-derived-scope';
import { stripCreateState } from '../auto-bind';
import * as bind from '@/app/api/items/adf-pipeline/[id]/bind/route';
import * as mount from '@/app/api/items/mounted-adf/[id]/route';
import * as mountRun from '@/app/api/items/mounted-adf/[id]/run/route';
import * as mounts from '@/app/api/items/mounted-adf/route';

const OTHER = { subscriptionId: 'sub-a', resourceGroup: 'rg-other', factoryName: 'adf-other' };
const KEY = 'sub-a/rg-other/adf-other';
const CLAIM = { pipelineName: 'p', factory: 'adf-other', factorySubscriptionId: 'sub-a', factoryResourceGroup: 'rg-other' };
const QS = 'factorySubscriptionId=sub-a&factoryResourceGroup=rg-other&factoryName=adf-other';
const doc = (itemType: string, state: object) => ({ id: 'i', workspaceId: 'w', itemType, displayName: 'P', state });
const req = (method: string, qs = '', body?: unknown) =>
  new NextRequest(`https://loom.test/x?${qs}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const P = { params: Promise.resolve({ id: 'i' }) };
const adfCalls = () => Object.values(adf).reduce((n, f) => n + f.mock.calls.length, 0);

beforeEach(() => { Object.assign(h, { oid: 'user', canWrite: true, doc: null, saved: [], created: [], found: null }); Object.values(adf).forEach((f) => f.mockClear()); });
afterEach(() => { process.env.LOOM_ADF_NAME = 'adf-default'; });

describe('which factory is the deployment\'s, or connected', () => {
  it('fills absent coordinates from the deployment and ignores case', () => {
    expect(isDeploymentFactory(undefined)).toBe(true);
    expect(isDeploymentFactory({ factoryName: 'ADF-Default' })).toBe(true);
    expect(isDeploymentFactory({ resourceGroup: 'rg-other' })).toBe(false); // breaks if only the name is compared
    expect(factoryKey(OTHER)).toBe(KEY);
  });
  it('an incomplete key never matches', () => {
    delete process.env.LOOM_ADF_NAME;
    expect(factoryKey({ resourceGroup: 'rg-dlz' })).toBe('');
    expect(isDeploymentFactory({ resourceGroup: 'rg-dlz' })).toBe(false); // breaks if '' === '' counts
    expect(isConnectedFactory({ resourceGroup: 'x' }, { adfFactoryBinding: '' })).toBe(false);
  });
  it('only the server record connects an item', () => {
    expect(isConnectedFactory(OTHER, CLAIM)).toBe(false);
    expect(isConnectedFactory(OTHER, { adfFactoryBinding: KEY })).toBe(true);
    expect(isConnectedFactory({ ...OTHER, factoryName: 'z' }, { adfFactoryBinding: KEY })).toBe(false);
  });
  it('the record is server-owned and does not survive a create', () => {
    expect(() => assertNoServerDerivedScopeChange({ adfFactoryBinding: KEY }, {})).toThrow(/adfFactoryBinding/);
    expect(stripCreateState('adf-pipeline', { adfFactoryBinding: KEY, a: 1 })).toEqual({ a: 1 });
  });
});

describe('resolveBinding', () => {
  const types = ['adf-pipeline', 'data-pipeline'];
  it('refuses a claimed factory and accepts a recorded or default one', async () => {
    h.doc = doc('data-pipeline', CLAIM);
    await expect(resolveBinding('i', types, 'user')).rejects.toBeInstanceOf(FactoryNotConnectedError);
    h.doc = doc('data-pipeline', { ...CLAIM, adfFactoryBinding: KEY });
    expect((await resolveBinding('i', types, 'user')).factory).toBe('adf-other');
    h.doc = doc('data-pipeline', { pipelineName: 'p' });
    expect((await resolveBinding('i', types, 'user')).pipelineName).toBe('p');
  });
});

describe('the bind route', () => {
  it('POST: a claimed factory needs a tenant admin, and creates nothing when refused', async () => {
    h.doc = doc('data-pipeline', CLAIM);
    const r = await bind.POST(req('POST', QS, { pipelineName: 'p', create: true }), P);
    expect([r.status, adfCalls(), h.saved.length]).toEqual([403, 0, 0]);
  });
  it('POST: a caller without edit access creates nothing', async () => {
    h.doc = doc('data-pipeline', {}); h.canWrite = false;
    const r = await bind.POST(req('POST', '', { pipelineName: 'p', create: true }), P);
    expect([r.status, adfCalls(), h.saved.length]).toEqual([404, 0, 0]);
  });
  it('POST: a tenant admin connects it, and a return to the default clears the record', async () => {
    h.oid = 'admin'; h.doc = doc('data-pipeline', {});
    expect((await bind.POST(req('POST', QS, { pipelineName: 'p', create: true }), P)).status).toBe(200);
    expect(h.saved[0].state.adfFactoryBinding).toBe(KEY);
    h.doc = h.saved[0];
    await bind.POST(req('POST', '', { pipelineName: 'p' }), P);
    expect(h.saved[1].state).toEqual({ pipelineName: 'p' });
  });
  it('POST: an editor binds within the deployment factory', async () => {
    h.doc = doc('data-pipeline', {});
    expect((await bind.POST(req('POST', '', { pipelineName: 'p' }), P)).status).toBe(200);
    expect(h.saved).toHaveLength(1);
  });
  it('GET: listing another factory needs a tenant admin and connects nothing', async () => {
    h.doc = doc('data-pipeline', { pipelineName: 'p' });
    expect([(await bind.GET(req('GET', QS), P)).status, adfCalls()]).toEqual([403, 0]);
    h.oid = 'admin';
    expect((await bind.GET(req('GET', QS), P)).status).toBe(200);
    expect(adf.listPipelines).toHaveBeenCalledTimes(1);
    expect(h.saved).toEqual([]); // breaks if a GET connects the item
  });
});

describe('auto-bind preflight', () => {
  const pre = (state: object) => adfPipelineAutoBind.preflight({ itemId: 'i', itemType: 'data-pipeline', displayName: 'P', state } as any);
  it('does not adopt a claimed factory', async () => {
    expect(await pre(CLAIM)).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(await pre({ ...CLAIM, adfFactoryBinding: KEY })).toMatchObject({ ok: true, coords: OTHER });
    expect(await pre({})).toMatchObject({ ok: true, coords: { factoryName: 'adf-default' } });
  });
  it('records a discovered factory, and keeps an item already on it', async () => {
    delete process.env.LOOM_ADF_NAME;
    h.found = { name: 'adf-other', subscriptionId: 'sub-a', resourceGroup: 'rg-other' };
    expect(await pre(CLAIM)).toMatchObject({ ok: true, coords: OTHER });
    expect(await pre({ ...CLAIM, factory: 'adf-third' })).toMatchObject({ ok: false });
    expect(adfPipelineAutoBind.stateKeys('p', OTHER)).toMatchObject({ adfFactoryBinding: KEY });
  });
});

describe('mounted factories', () => {
  const body = { displayName: 'M', ...OTHER };
  it('mounting another factory needs a tenant admin, who records it', async () => {
    const r = await mounts.POST(req('POST', 'workspaceId=w', body));
    expect([r.status, h.created.length]).toEqual([403, 0]);
    h.oid = 'admin';
    expect((await mounts.POST(req('POST', 'workspaceId=w', body))).status).toBe(200);
    expect(h.created[0].state).toEqual({ ...OTHER, adfFactoryBinding: KEY });
  });
  it('an unrecorded mount neither reads nor runs; a recorded one does both', async () => {
    h.doc = doc('mounted-adf', OTHER);
    const get = () => mount.GET(req('GET', 'workspaceId=w'), P);
    const run = () => mountRun.POST(req('POST', 'workspaceId=w', { pipelineName: 'p' }), P);
    expect([(await get()).status, (await run()).status, adfCalls()]).toEqual([403, 403, 0]);
    h.doc = doc('mounted-adf', { ...OTHER, adfFactoryBinding: KEY });
    expect([(await get()).status, (await run()).status]).toEqual([200, 200]);
    expect(adf.runMountedFactoryPipeline).toHaveBeenCalledTimes(1);
  });
});
