/**
 * The routes and tools around the approved search index list: who may change
 * it, what is audited, and that the chat, Copilot-tool and builder paths make
 * no search call for an index that is not approved.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const audit: any[] = [];
  const calls: string[] = [];
  const state = {
    session: null as any,
    itemsFail: false,
    itemRows: [] as any[],
    sources: [] as any[],
    extraIndexes: [] as string[],
  };
  return { docs, audit, calls, state };
});

vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => h.state.session }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  tenantSettingsContainer: async () => ({
    item: (id: string, pk: string) => ({
      read: async () => ({ resource: h.docs.get(`${pk}|${id}`) }),
      replace: async (doc: any) => { h.docs.set(`${pk}|${id}`, { ...doc, _etag: 'e' }); },
    }),
    items: { create: async (doc: any) => { h.docs.set(`${doc.tenantId}|${doc.id}`, { ...doc, _etag: 'e' }); } },
  }),
  auditLogContainer: async () => ({ items: { create: async (row: any) => { h.audit.push(row); } } }),
  itemsContainer: async () => ({
    items: {
      query: () => ({
        fetchAll: async () => {
          if (h.state.itemsFail) throw new Error('items unreadable');
          return { resources: h.state.itemRows };
        },
      }),
    },
  }),
  copilotConfigContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
}));
vi.mock('@/lib/azure/search-index-client', async (orig) => ({
  ...(await orig<any>()),
  searchConfigGate: () => null,
  resolveServiceName: () => 'svc',
  searchServiceEndpoint: () => 'endpoint',
  getIndex: async (name: string) => (['sales', 'hr'].includes(name) ? { name, fields: [] } : null),
  listIndexes: async () => [
    { name: 'sales', vectorEnabled: false, fieldCount: 1 },
    { name: 'hr', vectorEnabled: false, fieldCount: 1 },
    { name: 'loom-docs', vectorEnabled: false, fieldCount: 1 },
    ...h.state.extraIndexes.map((name) => ({ name, vectorEnabled: false, fieldCount: 1 })),
  ],
  listAliases: async () => [{ name: 'current', indexes: ['sales'] }],
}));
vi.mock('@/lib/azure/aisearch-knowledge', async (orig) => ({
  ...(await orig<any>()),
  isSearchConfigured: () => true,
  knowledgeGovGate: () => null,
  listKnowledgeBases: async () => [],
  listKnowledgeSources: async () => h.state.sources,
  getKnowledgeBase: async () => ({ knowledgeSources: h.state.sources.map((s) => ({ name: s.name })) }),
  retrieveKnowledge: async () => { h.calls.push('retrieveKnowledge'); return { citations: [] }; },
}));
vi.mock('@/lib/azure/foundry-cs-client', async (orig) => ({
  ...(await orig<any>()),
  chatCompletion: async (_d: string, _m: unknown, params: any) => {
    h.calls.push(`chatCompletion:${params.dataSources?.map((d: any) => d.parameters.index_name).join(',')}`);
    return { content: 'ok' };
  },
}));
const owned = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<any>()),
  loadOwnedItem: async (id: string, type: string) =>
    type === 'ai-search-index'
      ? { id, displayName: 'hr', workspaceId: 'w' }
      : type === 'data-agent' ? { id, displayName: 'agent', state: { sources: [] } } : null,
  updateOwnedItem: owned.update,
  createOwnedItem: vi.fn(),
}));
vi.mock('@/lib/thread/thread-edges', () => ({ recordThreadEdge: vi.fn() }));

import { GET, POST } from '../route';
import { GET as STATUS } from '../../../search-indexes/status/route';
import { GET as PICKER } from '../../../foundry/data-sources/route';
import { POST as CHAT } from '../../../foundry/chat/route';
import { POST as ADD_SOURCE } from '../../../thread/add-data-agent-source/route';
import { LoomToolRegistry } from '@/lib/azure/copilot-orchestrator';
import { registerKnowledgeTools } from '@/lib/copilot/knowledge-tools';
import { indexNamesOfItem, searchIndexInventory } from '@/lib/azure/search-index-discovery';
import { deriveArtifactNames } from '@/lib/azure/index-my-data';
import { withSourceNotices } from '@/lib/azure/data-agent-notices';

const ADMIN = { claims: { oid: 'admin-oid', tid: 'tenant-1', upn: 'admin' }, exp: 4_102_444_800 };
const USER = { claims: { oid: 'user-oid', tid: 'tenant-1', upn: 'user' }, exp: 4_102_444_800 };

const req = (url: string, body?: unknown) =>
  new NextRequest(new URL(url, 'http://localhost'), body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) });
const ctx = { params: Promise.resolve({}) } as any;
const post = (body: unknown) => POST(req('/api/admin/search-indexes', body), ctx);

async function enforce(...approved: string[]) {
  h.state.session = ADMIN;
  for (const index of approved) await post({ action: 'approve', index });
  await post({ action: 'enforce' });
  h.state.session = USER;
}

beforeEach(() => {
  h.docs.clear();
  h.audit.length = 0;
  h.calls.length = 0;
  h.state.session = USER;
  h.state.itemsFail = false;
  h.state.itemRows = [];
  h.state.sources = [];
  owned.update.mockReset().mockResolvedValue({ id: 'a' });
  process.env.LOOM_TENANT_ADMIN_OID = 'admin-oid';
  delete process.env.AZURE_TENANT_ID;
  delete process.env.LOOM_TENANT_ID;
});

describe('the admin route', () => {
  // Breaks on: withSession in place of withTenantAdmin.
  it('refuses a signed-in user who is not a tenant admin, and writes nothing', async () => {
    expect((await post({ action: 'enforce' })).status).toBe(403);
    expect((await GET(req('/api/admin/search-indexes'), ctx)).status).toBe(403);
    expect(h.docs.size).toBe(0);
  });

  it('approves, removes and enforces, with an audit row for each', async () => {
    h.state.session = ADMIN;
    expect((await post({ action: 'approve', index: 'sales' })).status).toBe(200);
    expect((await post({ action: 'remove', index: 'sales' })).status).toBe(200);
    expect((await post({ action: 'enforce' })).status).toBe(200);
    expect(h.audit.map((a) => [a.action, a.target, a.actorOid])).toEqual([
      ['approve', 'svc/sales', 'admin-oid'],
      ['remove', 'svc/sales', 'admin-oid'],
      ['enforce', 'all', 'admin-oid'],
    ]);
  });

  // Breaks on: approving whatever name was sent (an alias can be repointed).
  it('approves neither an alias, an internal index nor a missing one', async () => {
    h.state.session = ADMIN;
    expect((await post({ action: 'approve', index: 'current' })).status).toBe(404);
    expect((await post({ action: 'approve', index: 'loom-docs' })).status).toBe(403);
    expect((await post({ action: 'approve', index: 'nope' })).status).toBe(404);
    expect(h.audit).toEqual([]);
  });

  // Breaks on: a failed scan reported as an empty one.
  it('names the part of the scan that failed', async () => {
    h.state.session = ADMIN;
    h.state.itemsFail = true;
    const body = await (await GET(req('/api/admin/search-indexes'), ctx)).json();
    expect(body.incomplete).toContain('data agents and agent flows');
    expect(body.indexes.map((i: any) => i.name)).toEqual(['hr', 'sales']);
  });

  it('lists who uses an unapproved index, through an alias too', async () => {
    h.state.session = ADMIN;
    h.state.itemRows = [{
      id: 'agent-1', itemType: 'data-agent', displayName: 'Finance', createdBy: 'owner@x',
      sources: [{ type: 'ai-search', name: 'current' }],
    }];
    const body = await (await GET(req('/api/admin/search-indexes'), ctx)).json();
    const sales = body.indexes.find((i: any) => i.name === 'sales');
    expect(sales.approval).toBeNull();
    expect(sales.users).toEqual([{ kind: 'data-agent', name: 'Finance', itemId: 'agent-1', owner: 'owner@x' }]);
    expect(body.incomplete).toEqual([]);
  });

  it('reads index names from sources, published snapshots and flow tools', () => {
    expect(indexNamesOfItem({
      sources: [{ type: 'ai-search', name: 'a' }, { type: 'warehouse', name: 'w' }],
      published: [{ type: 'ai-search', name: '', tables: 'b,c' }],
      tools: [{ kind: 'search-index', itemName: 'd' }, { kind: 'mcp', itemName: 'm' }],
    })).toEqual(['a', 'b', 'd']);
  });
});

describe('chat playground (On Your Data)', () => {
  const ask = (indexName: string) => CHAT(req('/api/foundry/chat', {
    deployment: 'd', messages: [{ role: 'user', content: 'q' }], dataSources: [{ indexName }],
  }), ctx);

  // Breaks on: dropping the gate from the route.
  it('makes no completion call for a refused index', async () => {
    await enforce('sales');
    const res = await ask('hr');
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Index hr is not approved for agents. Ask a tenant admin to approve it.');
    expect(h.calls).toEqual([]);
  });

  it('grounds on the resolved name of an approved alias', async () => {
    await enforce('sales');
    expect((await ask('current')).status).toBe(200);
    expect(h.calls).toEqual(['chatCompletion:sales']);
  });

  it('offers only approved indexes once enforced, and says how many were left out', async () => {
    expect((await (await PICKER(req('/api/foundry/data-sources'), ctx)).json()).indexes).toHaveLength(2);
    await enforce('sales');
    const body = await (await PICKER(req('/api/foundry/data-sources'), ctx)).json();
    expect(body.indexes.map((i: any) => i.name)).toEqual(['sales']);
    expect(body.unapprovedHidden).toBe(1);
  });
});

describe('Copilot knowledge tool', () => {
  const retrieve = async () => {
    const registry = new LoomToolRegistry();
    registerKnowledgeTools(registry);
    const tool = registry.get('knowledge_base_retrieve')!;
    return tool.handler({ knowledgeBase: 'kb', query: 'q' }, { userOid: 'admin-oid' } as any) as Promise<any>;
  };

  // Breaks on: dropping checkKnowledgeBase from the handler.
  it('runs no retrieval over an unapproved index', async () => {
    await enforce('sales');
    h.state.session = ADMIN;
    h.state.sources = [{ name: 'k', searchIndexName: 'hr' }];
    await expect(retrieve()).resolves.toMatchObject({ grounded: false });
    expect(h.calls).toEqual([]);

    h.state.sources = [{ name: 'k', searchIndexName: 'sales' }];
    await expect(retrieve()).resolves.toMatchObject({ grounded: true });
    expect(h.calls).toEqual(['retrieveKnowledge']);
  });
});

describe('builders', () => {
  const add = () => ADD_SOURCE(req('/api/thread/add-data-agent-source', {
    from: { id: 'i1', type: 'ai-search-index', name: 'hr' }, values: { agentId: 'a1' },
  }), ctx);

  it('does not add an unapproved index to an agent once enforced', async () => {
    await enforce('sales');
    expect((await add()).status).toBe(403);
    expect(owned.update).not.toHaveBeenCalled();
  });

  it('adds it while report only', async () => {
    expect((await add()).status).toBe(200);
    expect(owned.update).toHaveBeenCalledTimes(1);
  });

  it('says which of the caller\'s names are approved, and nothing about others', async () => {
    await enforce('sales');
    const body = await (await STATUS(req('/api/search-indexes/status?name=sales&name=hr&name=ghost'), ctx)).json();
    expect(body).toEqual({ ok: true, enforced: true, statuses: { sales: 'approved', hr: 'not-approved', ghost: 'not-approved' } });
  });
});

describe('the answer', () => {
  // Breaks on: leaving it to the model to mention the skipped source.
  it('carries the skip notice once', () => {
    const notice = 'Index hr is not approved for agents. Ask a tenant admin to approve it.';
    const out = withSourceNotices({ answer: 'Revenue rose.', tools: [{ notice }, { notice }, {}] });
    expect(out.answer).toBe(`Revenue rose.\n\n${notice}`);
    expect(withSourceNotices(out).answer).toBe(out.answer);
  });
});

describe('what the page reports', () => {
  beforeEach(() => {
    h.state.session = ADMIN;
    h.state.itemsFail = false;
    h.state.extraIndexes = [];
    h.state.itemRows = [];
    h.docs.clear();
  });

  // Breaks on: matching the id fragment alone, which the gate does not accept.
  it('calls an index built from an item only under the name the gate would derive', async () => {
    const index = deriveArtifactNames('lakehouse', 'mylake', 'abc123de-0000').indexName;
    h.state.extraIndexes = [index];
    const item = { id: 'abc123de-0000', itemType: 'lakehouse' };
    const rowOf = async () => (await searchIndexInventory()).indexes.find((r) => r.name === index)!;

    h.state.itemRows = [{ ...item, displayName: 'mylake' }];
    const own = await rowOf();
    expect(own.builtFrom?.name).toBe('mylake');
    expect(own.formerSource).toBeUndefined();

    h.state.itemRows = [{ ...item, displayName: 'renamed' }];
    const renamed = await rowOf();
    expect(renamed.builtFrom).toBeUndefined();
    expect(renamed.formerSource?.name).toBe('renamed');
  });

  // Breaks on: leaving hosted or published agents out of the page's exception list.
  it('lists hosted and published agents', async () => {
    h.state.itemRows = [
      { id: 'a', itemType: 'data-agent', displayName: 'Hosted', sources: [{ type: 'agent', name: 'app' }] },
      { id: 'b', itemType: 'data-agent', displayName: 'Pub', foundryAgentId: 'x', m365: true },
      { id: 'c', itemType: 'data-agent', displayName: 'Plain', sources: [{ type: 'ai-search', name: 'hr' }] },
    ];
    expect((await searchIndexInventory()).outside.map((o) => `${o.name}:${o.how}`)).toEqual([
      'Hosted:hosted agent app',
      'Pub:published to Azure AI Foundry',
      'Pub:published to Microsoft 365 Copilot',
    ]);
  });
});
