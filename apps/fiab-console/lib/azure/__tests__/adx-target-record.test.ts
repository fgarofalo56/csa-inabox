/**
 * The record of a tenant admin's save on an Azure Data Explorer connection.
 *
 * What breaks these: a record taken from the request body, one written for a
 * caller who is not a tenant admin, or one kept after the host or database changed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ session: null as any, docs: new Map<string, any>() }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => h.session }));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<any>()),
  connectionsContainer: async () => ({
    items: {
      create: async (d: any) => { h.docs.set(d.id, d); return { resource: d }; },
      upsert: async (d: any) => { h.docs.set(d.id, d); return { resource: d }; },
    },
    item: (id: string) => ({
      read: async () => ({ resource: h.docs.get(id) }),
      replace: async (d: any) => { h.docs.set(id, d); return { resource: d }; },
    }),
  }),
}));

import { POST } from '@/app/api/connections/route';
import { PATCH } from '@/app/api/connections/[id]/route';

const HOST = 'https://listed.eastus2.kusto.windows.net';
const admin = { claims: { oid: 'admin', tid: 't1', upn: 'a@x' } };
const member = { claims: { oid: 'member', tid: 't1', upn: 'm@x' } };
const FORGED = { host: 'listed.eastus2.kusto.windows.net', database: 'd', setBy: 'x', setByOid: 'admin', at: 'x' };
const req = (method: string, body: unknown) => new Request('https://loom.example/x', {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}) as any;
const create = async (over: object = {}) => {
  const res = await POST(req('POST', { name: 'n', type: 'adx', authMethod: 'entra-mi', host: HOST, database: 'd', adxTarget: FORGED, ...over }), {} as any);
  expect(res.status).toBe(201);
  return [...h.docs.values()].at(-1);
};
const patch = async (id: string, body: object) => {
  const res = await PATCH(req('PATCH', body), { params: Promise.resolve({ id }) } as any);
  expect(res.status).toBe(200);
  return h.docs.get(id);
};

let before: string | undefined;
beforeEach(() => { before = process.env.LOOM_TENANT_ADMIN_OID; process.env.LOOM_TENANT_ADMIN_OID = 'admin'; h.docs.clear(); });
afterEach(() => { if (before === undefined) delete process.env.LOOM_TENANT_ADMIN_OID; else process.env.LOOM_TENANT_ADMIN_OID = before; });

describe('adxTarget', () => {
  it("records a tenant admin's save, and ignores the body", async () => {
    h.session = admin;
    expect((await create()).adxTarget).toMatchObject({ host: FORGED.host, database: 'd', setBy: 'a@x', setByOid: 'admin' });
    h.session = member;
    expect((await create()).adxTarget).toBeUndefined();
  });
  it('is written when a tenant admin saves an older connection', async () => {
    h.session = member;
    const { id } = await create();
    expect((await patch(id, { name: 'n2', adxTarget: FORGED })).adxTarget).toBeUndefined();
    h.session = admin;
    // A connection belongs to the person who made it, so the test moves the row.
    h.docs.get(id).tenantId = 'admin';
    expect((await patch(id, { name: 'n3' })).adxTarget).toMatchObject({ setByOid: 'admin' });
  });
  it.each([['database', 'other'], ['host', 'https://two.eastus2.kusto.windows.net']])('is dropped when someone else changes the %s', async (k, v) => {
    h.session = member;
    const { id } = await create();
    h.docs.get(id).adxTarget = FORGED;
    expect((await patch(id, { name: 'renamed' })).adxTarget).toEqual(FORGED);
    expect((await patch(id, { [k]: v })).adxTarget).toBeUndefined();
  });
});
