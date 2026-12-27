/**
 * A tenant admin connects a database on another Azure Data Explorer cluster to
 * an item, and the queries that item runs use the record.
 *
 * The real route, record, database check and rule runner run over an in-memory
 * store. Replaced: the session, item access, ARM and the Kusto client's query.
 *
 * What breaks these: a record written for an editor or taken from a body, one
 * matched on the host alone, or a caller that does not pass its item.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: null as any, docs: new Map<string, any>(), audits: [] as any[], run: vi.fn(),
}));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => h.session }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: () => undefined }));
vi.mock('@/lib/azure/endpoint-host-inventory', () => ({ listEndpointHosts: async () => ({ hosts: ['https://listed.eastus2.kusto.windows.net'], incomplete: '' }) }));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<any>()),
  auditLogContainer: async () => ({ items: { create: async (d: any) => { h.audits.push(d); } } }),
  attachedServicesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
  itemsContainer: async () => ({
    item: (id: string) => ({
      read: async () => ({ resource: structuredClone(h.docs.get(id)) }),
      replace: async (d: any) => { h.docs.set(id, structuredClone(d)); return { resource: d }; },
    }),
  }),
}));
// Readers may load the item for reading only; a stranger may not load it.
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<any>()),
  loadOwnedItem: async (id: string, _t: string, oid: string, o?: { allowReadRoles?: boolean }) =>
    (oid === 'stranger' || (oid === 'reader' && !o?.allowReadRoles) ? null : structuredClone(h.docs.get(id) ?? null)),
}));
vi.mock('@/lib/azure/kusto-client', async (orig) => ({ ...(await orig<any>()), executeQuery: h.run }));

import { DELETE, GET, POST } from '@/app/api/items/[type]/[id]/adx-connection/route';
import { admitCallerDatabase } from '@/app/api/items/_lib/adx-caller-databases';
import { triggerMonitorActivatorRule } from '@/lib/azure/activator-monitor';
import { resetEndpointCache } from '@/lib/azure/endpoint-host-policy';

const CLUSTER = 'https://listed.eastus2.kusto.windows.net';
const HOST = 'listed.eastus2.kusto.windows.net';
const ENV = ['LOOM_TENANT_ADMIN_OID', 'LOOM_SUBSCRIPTION_ID', 'LOOM_CLOUD'];
let saved: Record<string, string | undefined>;
const as = (oid: string) => { h.session = { claims: { oid, tid: 't1', upn: `${oid}@x` } }; };
const ctx = { params: Promise.resolve({ type: 'activator', id: 'i1' }) } as any;
const call = async (fn: any, method: string, body?: unknown, qs = '') => {
  const res = await fn(new Request(`https://loom.example/x${qs}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }) as any, ctx);
  return { status: res.status, body: await res.json() };
};
const target = { cluster: CLUSTER, database: 'Sales' };
const state = () => h.docs.get('i1').state;
const rule = { sourceKind: 'adx', query: 'T | take 1', adxDatabase: 'Sales', adxClusterUri: CLUSTER };

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  process.env.LOOM_SUBSCRIPTION_ID = 'sub';
  h.docs = new Map([['i1', { id: 'i1', workspaceId: 'w', itemType: 'activator', state: { note: 'kept' } }]]);
  h.audits = [];
  h.run.mockReset().mockResolvedValue({ columns: ['a'], rows: [[1]], rowCount: 1 });
  resetEndpointCache();
  as('writer');
});
afterEach(() => { for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

describe('connecting a database', () => {
  it('is for tenant admins who can edit the item', async () => {
    expect(await call(POST, 'POST', target)).toMatchObject({ status: 403, body: { code: 'admin_only' } });
    as('stranger');
    expect((await call(POST, 'POST', target)).status).toBe(404);
    expect(state()).toEqual({ note: 'kept' });
  });
  it('records it from the session once, audits it, and an editor can remove it', async () => {
    as('admin');
    expect((await call(POST, 'POST', { ...target, setByOid: 'x' })).status).toBe(200);
    await call(POST, 'POST', target);
    expect(state()).toEqual({ note: 'kept', adxBinding: { connected: [expect.objectContaining({ host: HOST, database: 'Sales', setByOid: 'admin' })] } });
    expect(h.audits[0]).toMatchObject({ action: 'adx-database.connect', actorOid: 'admin', detail: { cluster: HOST, database: 'Sales' } });
    as('reader');
    const q = `?cluster=${encodeURIComponent(CLUSTER)}&database=Sales`;
    expect((await call(GET, 'GET', undefined, q)).body).toMatchObject({ allowed: true, canConnect: false });
    expect((await call(DELETE, 'DELETE', target)).status).toBe(404);
    as('writer');
    expect((await call(DELETE, 'DELETE', { ...target, database: 'Other' })).status).toBe(404);
    expect((await call(DELETE, 'DELETE', target)).status).toBe(200);
    expect((await call(GET, 'GET', undefined, q)).body).toMatchObject({ allowed: false });
  });
  it.each([
    ['a cluster Loom does not list', 'https://other.eastus2.kusto.windows.net', 'Sales', 403],
    ['a host that is not a cluster', 'https://example.com', 'Sales', 403],
    ['a workspace database', CLUSTER, 'loomws_abc', 403],
    ['no database', CLUSTER, '', 400],
  ])('refuses %s, for an admin too', async (_n, cluster, database, status) => {
    as('admin');
    expect((await call(POST, 'POST', { cluster, database })).status).toBe(status);
    expect(state()).toEqual({ note: 'kept' });
  });
});

describe('using it', () => {
  // Breaks if the rule runner does not pass the item, or reads a record without comparing the database.
  it("lets a member run the item's rule on that database only", async () => {
    await expect(triggerMonitorActivatorRule(rule, { item: h.docs.get('i1') })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('connect it to this item') });
    expect(h.run).not.toHaveBeenCalled();
    as('admin');
    await call(POST, 'POST', target);
    as('writer');
    expect((await triggerMonitorActivatorRule(rule, { item: h.docs.get('i1') })).fired).toBe(true);
    expect(h.run).toHaveBeenCalledWith('Sales', expect.any(String), { clusterUri: CLUSTER });
    await expect(triggerMonitorActivatorRule({ ...rule, adxDatabase: 'Hr' }, { item: h.docs.get('i1') })).rejects.toMatchObject({ status: 403 });
    expect(h.run).toHaveBeenCalledTimes(1);
  });
  it('matches the cluster too, and does not promise an item where there is none', async () => {
    const item = { state: { adxBinding: { connected: [{ host: 'elsewhere.eastus2.kusto.windows.net', database: 'Sales' }] } } };
    await expect(admitCallerDatabase({ database: 'Sales', clusterUri: CLUSTER, item })).rejects.toMatchObject({ status: 403 });
    const alone = await admitCallerDatabase({ database: 'Sales', clusterUri: CLUSTER }).catch((e) => e.message);
    expect(alone).toContain('needs a tenant admin');
    expect(alone).not.toContain('this item');
  });
});
