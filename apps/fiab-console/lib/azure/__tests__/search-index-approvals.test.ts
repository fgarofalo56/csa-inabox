/**
 * The admin-approved search index list: the one gate, and every grounding path
 * through it. Each path test asserts that NO search call is made for a refused
 * index, next to a positive arm that does search.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const state = {
    session: null as any,
    listReadFails: false,
    indexes: ['sales', 'hr', 'idx-mylake-abc123', 'loom-docs'] as string[],
    aliases: [] as Array<{ name: string; indexes: string[] }>,
    ownerOf: {} as Record<string, string[]>,
    kbSources: [] as Array<{ name: string; searchIndexName?: string }>,
    agentState: { sources: [] as any[] },
  };
  const calls: Array<{ fn: string; args: any[] }> = [];
  const call = (fn: string, value: (...a: any[]) => unknown = () => ({})) => async (...args: any[]) => {
    calls.push({ fn, args });
    return value(...args);
  };
  let version = 0;
  const etag = () => `v${version += 1}`;
  return { docs, state, calls, call, etag };
});

vi.mock('@/lib/auth/session', () => ({ getSession: () => h.state.session }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  tenantSettingsContainer: async () => ({
    item: (id: string, pk: string) => ({
      read: async () => {
        if (h.state.listReadFails) throw Object.assign(new Error('cosmos is down'), { code: 503 });
        return { resource: h.docs.get(`${pk}|${id}`) };
      },
      // Like Cosmos: IfMatch is honoured, and a write without it just wins.
      replace: async (doc: any, options?: any) => {
        const current = h.docs.get(`${pk}|${id}`);
        const condition = options?.accessCondition?.condition;
        if (condition && condition !== current?._etag) throw Object.assign(new Error('precondition'), { code: 412 });
        h.docs.set(`${pk}|${id}`, { ...doc, _etag: h.etag() });
      },
    }),
    items: {
      create: async (doc: any) => {
        const key = `${doc.tenantId}|${doc.id}`;
        if (h.docs.has(key)) throw Object.assign(new Error('conflict'), { code: 409 });
        h.docs.set(key, { ...doc, _etag: h.etag() });
      },
    },
  }),
  itemsContainer: async () => ({
    items: {
      query: () => ({
        fetchAll: async () => ({
          resources: [{ id: 'abc123de-0000', itemType: 'lakehouse', displayName: 'mylake' }],
        }),
      }),
    },
  }),
}));
vi.mock('@/app/api/items/_lib/item-crud', () => ({
  loadOwnedItem: async (id: string, type: string, oid: string) =>
    (h.state.ownerOf[id] || []).includes(oid) && type === 'lakehouse' ? { id, displayName: 'mylake' } : null,
}));
vi.mock('@/lib/azure/search-index-client', async (orig) => ({
  ...(await orig<any>()),
  searchConfigGate: () => null,
  isSearchConfigured: () => true,
  resolveServiceName: () => 'svc',
  searchServiceEndpoint: () => 'endpoint',
  getIndex: h.call('getIndex', (name: string) =>
    h.state.indexes.includes(name) ? { name, fields: [{ name: 'id', type: 'Edm.String' }] } : null),
  listAliases: h.call('listAliases', () => h.state.aliases),
  searchDocuments: h.call('searchDocuments', () => ({ value: [{ id: '1' }] })),
}));
vi.mock('@/lib/azure/aisearch-knowledge', async (orig) => ({
  ...(await orig<any>()),
  getKnowledgeBase: h.call('getKnowledgeBase', () => ({ knowledgeSources: h.state.kbSources.map((s) => ({ name: s.name })) })),
  listKnowledgeSources: h.call('listKnowledgeSources', () => h.state.kbSources),
}));

import { checkKnowledgeBase, checkSearchIndex } from '../search-index-gate';
import {
  approveIndex, readApprovalList, readIndexUse, removeApproval, resetIndexUseThrottle, setEnforced,
} from '../search-index-approvals-store';
import { executeSourceQuery } from '../data-agent-execute';
import { fetchSourceSchema, listSourceObjects } from '@/lib/copilot/agent-config-tools';
import { pickableIndexes } from '../search-index-pickable';

const ADMIN = { claims: { oid: 'admin-oid', tid: 'tenant-1' } };
const USER = { claims: { oid: 'user-oid', tid: 'tenant-1' } };
const NOT_APPROVED = 'Index hr is not approved for agents. Ask a tenant admin to approve it.';

const searches = () => h.calls.filter((c) => c.fn === 'searchDocuments').map((c) => c.args[0]);
const source = (name: string) => ({ id: 's1', type: 'ai-search' as const, name });
const approve = (index: string) =>
  approveIndex({ service: 'svc', index, approvedBy: 'admin-oid', approvedAt: '2026-01-01T00:00:00Z' });

beforeEach(() => {
  h.docs.clear();
  h.calls.length = 0;
  h.state.session = USER;
  h.state.listReadFails = false;
  h.state.aliases = [];
  h.state.ownerOf = {};
  h.state.kbSources = [];
  delete process.env.AZURE_TENANT_ID;
  delete process.env.LOOM_TENANT_ID;
  resetIndexUseThrottle();
});

describe('the approval list', () => {
  // Breaks on: scoping the document by the writer's or reader's object id.
  it('is read by another user from the partition the admin wrote', async () => {
    h.state.session = ADMIN;
    await approve('sales');
    await setEnforced(true, 'admin-oid');
    expect([...h.docs.keys()]).toEqual(['tenant-1|approved-search-indexes:tenant-1']);

    h.state.session = USER;
    await expect(readApprovalList()).resolves.toMatchObject({ enforced: true, approved: [{ index: 'sales' }] });
  });

  // Breaks on: the session tenant winning over the deployment's (a background
  // caller with no session would then read a different partition).
  it('uses the deployment tenant when it is named', async () => {
    process.env.AZURE_TENANT_ID = 'deploy-tenant';
    h.state.session = ADMIN;
    await approve('sales');
    h.state.session = null;
    expect((await readApprovalList()).approved.map((a) => a.index)).toEqual(['sales']);
  });

  // Breaks on: replacing without IfMatch (the second write drops the first), or
  // giving up on the conflict instead of reading again (the call rejects).
  it('keeps both of two approvals made at once, on a new and on an existing list', async () => {
    const names = async () => (await readApprovalList()).approved.map((a) => a.index).sort();
    await Promise.all([approve('sales'), approve('hr')]);
    expect(await names()).toEqual(['hr', 'sales']);
    await Promise.all([approve('a'), approve('b')]);
    expect(await names()).toEqual(['a', 'b', 'hr', 'sales']);
  });

  it('removes an approval', async () => {
    await approve('sales');
    await approve('hr');
    await removeApproval('svc', 'hr');
    expect((await readApprovalList()).approved.map((a) => a.index)).toEqual(['sales']);
  });
});

describe('report only', () => {
  // Breaks on: refusing before Enforce, or approving what was used.
  it('lets an unapproved index through, records it and approves nothing', async () => {
    const check = await checkSearchIndex({ name: 'hr', via: 'data-agent', itemId: 'agent-1' });
    expect(check).toMatchObject({ ok: true, index: 'hr', approval: 'report-only' });
    expect(await readIndexUse()).toMatchObject([{ index: 'hr', via: 'data-agent', itemId: 'agent-1', refused: false }]);
    expect((await readApprovalList()).approved).toEqual([]);
  });

  it('records nothing for a status lookup', async () => {
    await checkSearchIndex({ name: 'hr', via: 'picker', record: false });
    expect(await readIndexUse()).toEqual([]);
  });

  // Breaks on: applying the internal rule to the asked name only.
  it('still refuses an alias that leads to an internal index', async () => {
    h.state.aliases = [{ name: 'friendly', indexes: ['loom-docs'] }];
    await expect(checkSearchIndex({ name: 'friendly', via: 'data-agent' }))
      .resolves.toMatchObject({ ok: false, code: 'loom_internal_index' });
  });
});

describe('enforced', () => {
  beforeEach(async () => {
    await approve('sales');
    await setEnforced(true, 'admin-oid');
  });

  // Breaks on: checking the alias name against the list instead of its target.
  it('judges an alias by the index it resolves to', async () => {
    h.state.aliases = [{ name: 'sales-alias', indexes: ['hr'] }, { name: 'current', indexes: ['sales'] }];
    await expect(checkSearchIndex({ name: 'sales-alias', via: 'chat' }))
      .resolves.toMatchObject({ ok: false, code: 'index_not_approved' });
    await expect(checkSearchIndex({ name: 'current', via: 'chat' }))
      .resolves.toMatchObject({ ok: true, index: 'sales', approval: 'approved' });
  });

  // Breaks on: treating an unreadable list as empty-and-report-only.
  it('refuses with a true message when the list cannot be read', async () => {
    h.state.listReadFails = true;
    const exec = await executeSourceQuery(source('sales'), 'q');
    expect(exec.executed).toBe(false);
    expect(exec.gate).toContain('could not read the list of approved search indexes');
    expect(searches()).toEqual([]);
  });

  // Breaks on: an own-source rule that does not ask whether THIS user can read the item.
  it('lets a reader of the source item use its index, and only a reader', async () => {
    h.state.ownerOf = { 'abc123de-0000': ['user-oid'] };
    await expect(checkSearchIndex({ name: 'idx-mylake-abc123', via: 'data-agent', userOid: 'user-oid' }))
      .resolves.toMatchObject({ ok: true, approval: 'own-source' });
    await expect(checkSearchIndex({ name: 'idx-mylake-abc123', via: 'data-agent', userOid: 'other-oid' }))
      .resolves.toMatchObject({ ok: false, code: 'index_not_approved' });
  });

  // Data agents (chat, MCP, A2A, mesh, flows and the rest run through this).
  it('data-agent execute searches the approved index and never the refused one', async () => {
    const refused = await executeSourceQuery(source('hr'), 'q');
    expect(refused).toMatchObject({ executed: false, gate: NOT_APPROVED, notice: NOT_APPROVED });
    expect(searches()).toEqual([]);

    await expect(executeSourceQuery(source('sales'), 'q')).resolves.toMatchObject({ executed: true });
    expect(searches()).toEqual(['sales']);
  });

  it('data-agent execute searches the resolved name, not the alias', async () => {
    h.state.aliases = [{ name: 'current', indexes: ['sales'] }];
    await executeSourceQuery(source('current'), 'q');
    expect(searches()).toEqual(['sales']);
  });

  it('agent-config schema and objects return nothing for a refused index', async () => {
    await expect(fetchSourceSchema(source('hr'))).resolves.toEqual({ schemaText: '', gate: NOT_APPROVED });
    await expect(listSourceObjects(source('hr'))).resolves.toEqual({ objects: [], gate: NOT_APPROVED });
    expect(searches()).toEqual([]);

    expect((await fetchSourceSchema(source('sales'))).schemaText).toContain('index "sales"');
    expect((await listSourceObjects(source('sales'))).objects.map((o) => o.name)).toEqual(['id']);
  });

  // Breaks on: checking the knowledge base's name, or only its first source.
  it('refuses a knowledge base with any unapproved or unnamed source', async () => {
    h.state.kbSources = [{ name: 'a', searchIndexName: 'sales' }, { name: 'b', searchIndexName: 'hr' }];
    await expect(checkKnowledgeBase('kb', {})).resolves.toMatchObject({ ok: false, code: 'index_not_approved' });
    h.state.kbSources = [{ name: 'a', searchIndexName: 'sales' }, { name: 'web' }];
    await expect(checkKnowledgeBase('kb', {})).resolves.toMatchObject({ ok: false, code: 'index_not_approved' });
    h.state.kbSources = [{ name: 'a', searchIndexName: 'sales' }];
    await expect(checkKnowledgeBase('kb', {})).resolves.toEqual({ ok: true });
  });

  it('offers approved and own-source indexes to a picker', async () => {
    h.state.ownerOf = { 'abc123de-0000': ['user-oid'] };
    const all = [{ name: 'sales' }, { name: 'hr' }, { name: 'idx-mylake-abc123' }];
    await expect(pickableIndexes(all, 'user-oid'))
      .resolves.toEqual({ offered: [{ name: 'sales' }, { name: 'idx-mylake-abc123' }], hidden: 1 });
  });

  it('records a refusal for the admin page', async () => {
    await checkSearchIndex({ name: 'hr', via: 'chat' });
    expect(await readIndexUse()).toMatchObject([{ index: 'hr', via: 'chat', refused: true }]);
  });
});
