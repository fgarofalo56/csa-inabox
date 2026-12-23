/**
 * Who the AI Search routes serve, and which index names they take.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { calls, fn, state } = vi.hoisted(() => {
  const calls: string[] = [];
  const state = {
    indexerTarget: 'sales',
    sources: [] as Array<{ name: string; searchIndexName: string }>,
    bound: 'sales',
    ownItem: null as null | { id: string; displayName: string },
  };
  const fn = (name: string, value: () => unknown = () => ({})) => async () => { calls.push(name); return value(); };
  return { calls, fn, state };
});

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
vi.mock('@/lib/azure/search-index-client', async (orig) => ({
  ...(await orig<any>()),
  searchConfigGate: () => null,
  isSearchConfigured: () => true,
  listIndexes: fn('listIndexes', () => []),
  getIndex: fn('getIndex', () => ({ name: 'sales', fields: [] })),
  getIndexStats: fn('getIndexStats'),
  createIndex: fn('createIndex'),
  updateIndex: fn('updateIndex'),
  deleteIndex: fn('deleteIndex'),
  searchDocuments: fn('searchDocuments', () => ({ value: [] })),
  analyzeText: fn('analyzeText'),
  listAliases: fn('listAliases', () => []),
  createAlias: fn('createAlias'),
  deleteAlias: fn('deleteAlias'),
  listIndexers: fn('listIndexers', () => []),
  getIndexer: fn('getIndexer', () => ({ targetIndexName: state.indexerTarget })),
  createIndexer: fn('createIndexer'),
  deleteIndexer: fn('deleteIndexer'),
  runIndexer: fn('runIndexer'),
  resetIndexer: fn('resetIndexer'),
  listDataSources: fn('listDataSources', () => []),
  createDataSource: fn('createDataSource'),
  deleteDataSource: fn('deleteDataSource'),
  listSkillsets: fn('listSkillsets', () => []),
  createSkillset: fn('createSkillset'),
  deleteSkillset: fn('deleteSkillset'),
  listSynonymMaps: fn('listSynonymMaps', () => []),
  createSynonymMap: fn('createSynonymMap'),
  deleteSynonymMap: fn('deleteSynonymMap'),
}));
vi.mock('@/lib/azure/aisearch-knowledge', async (orig) => ({
  ...(await orig<any>()),
  searchConfigGate: () => null,
  knowledgeGovGate: () => null,
  listKnowledgeBases: fn('listKnowledgeBases', () => []),
  getKnowledgeBase: fn('getKnowledgeBase', () => ({ knowledgeSources: [{ name: 'ks1' }] })),
  createKnowledgeBase: fn('createKnowledgeBase'),
  deleteKnowledgeBase: fn('deleteKnowledgeBase'),
  retrieveKnowledge: fn('retrieveKnowledge'),
  listKnowledgeSources: fn('listKnowledgeSources', () => state.sources),
  createKnowledgeSource: fn('createKnowledgeSource'),
  deleteKnowledgeSource: fn('deleteKnowledgeSource'),
}));
vi.mock('@/lib/azure/aisearch-client', async (orig) => ({
  ...(await orig<any>()),
  readSearchConfig: () => ({}),
  debugSessionsPortalUrl: () => '',
  listDebugSessions: fn('listDebugSessions', () => []),
  createDebugSession: fn('createDebugSession'),
  deleteDebugSession: fn('deleteDebugSession'),
}));
vi.mock('@/lib/azure/search-binding', async (orig) => ({
  ...(await orig<any>()),
  resolveSearchBinding: async () => ({ indexName: state.bound }),
  loadSearchItem: fn('loadSearchItem', () => ({ state: {} })),
  persistSearchBinding: fn('persistSearchBinding'),
}));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<any>()),
  loadOwnedItem: async () => state.ownItem,
}));

import { getSession } from '@/lib/auth/session';
import { deriveArtifactNames } from '@/lib/azure/index-my-data';
import * as indexes from '../indexes/route';
import * as byName from '../indexes/[name]/route';
import * as search from '../indexes/[name]/search/route';
import * as analyze from '../indexes/[name]/analyze/route';
import * as aliases from '../aliases/route';
import * as datasources from '../datasources/route';
import * as debug from '../debug-sessions/route';
import * as indexers from '../indexers/route';
import * as skillsets from '../skillsets/route';
import * as synonyms from '../synonymmaps/route';
import * as bases from '../knowledge-bases/route';
import * as base from '../knowledge-bases/[name]/route';
import * as retrieve from '../knowledge-bases/[name]/retrieve/route';
import * as sources from '../knowledge-sources/route';
import * as items from '../../items/ai-search-index/route';
import * as item from '../../items/ai-search-index/[id]/route';
import * as itemSearch from '../../items/ai-search-index/[id]/search/route';
import * as itemAnalyze from '../../items/ai-search-index/[id]/analyze/route';
import * as itemStats from '../../items/ai-search-index/[id]/stats/route';
import * as itemBind from '../../items/ai-search-index/[id]/bind/route';
import * as itemIndexers from '../../items/ai-search-index/[id]/indexers/route';

function req(body: unknown = {}, query = '') {
  return { json: async () => body, nextUrl: { searchParams: new URLSearchParams(query), pathname: '/x' } } as any;
}
const ctx = (p: Record<string, string>) => ({ params: Promise.resolve(p) }) as any;
const as = (oid: string | null) =>
  vi.mocked(getSession).mockReturnValue(oid ? ({ claims: { oid }, exp: 9e9 } as any) : null);

type Row = [string, (name: string) => Promise<Response>];

/** Handlers that take no index name. */
const unnamed: Row[] = [
  ['list indexes', () => indexes.GET(req(), ctx({}))],
  ['list indexes of another service', () => indexes.GET(req({}, 'service=other'), ctx({}))],
  ['list aliases', () => aliases.GET(req(), ctx({}))],
  ['list data sources', () => datasources.GET(req(), ctx({}))],
  ['create data source', () => datasources.POST(req({ name: 'd', type: 'azureblob', connectionString: 'x', container: 'c' }), ctx({}))],
  ['delete data source', () => datasources.DELETE(req({}, 'name=d'), ctx({}))],
  ['list debug sessions', () => debug.GET(req(), ctx({}))],
  ['delete debug session', () => debug.DELETE(req({}, 'name=d'), ctx({}))],
  ['list indexers', () => indexers.GET(req(), ctx({}))],
  ['list skillsets', () => skillsets.GET(req(), ctx({}))],
  ['delete skillset', () => skillsets.DELETE(req({}, 'name=s'), ctx({}))],
  ['list synonym maps', () => synonyms.GET(req(), ctx({}))],
  ['create synonym map', () => synonyms.POST(req({ name: 's', synonyms: 'a,b' }), ctx({}))],
  ['delete synonym map', () => synonyms.DELETE(req({}, 'name=s'), ctx({}))],
  ['list knowledge bases', () => bases.GET(req(), ctx({}))],
  ['delete knowledge base', () => bases.DELETE(req({}, 'name=k'), ctx({}))],
  ['read knowledge base', () => base.GET(req(), ctx({ name: 'k' }))],
  ['list knowledge sources', () => sources.GET(req(), ctx({}))],
  ['delete knowledge source', () => sources.DELETE(req({}, 'name=k'), ctx({}))],
  ['item list', () => items.GET(req(), ctx({}))],
];

/** Handlers that reach an index, given by the caller or bound on the item. */
const named: Row[] = [
  ['create index', (n) => indexes.POST(req({ name: n }), ctx({}))],
  ['delete index', (n) => indexes.DELETE(req({}, `name=${n}`), ctx({}))],
  ['read index', (n) => byName.GET(req(), ctx({ name: n }))],
  ['write index', (n) => byName.PUT(req({ definition: { fields: [] } }), ctx({ name: n }))],
  ['search', (n) => search.POST(req({ search: '*' }), ctx({ name: n }))],
  ['analyze', (n) => analyze.POST(req({ text: 't' }), ctx({ name: n }))],
  ['alias to index', (n) => aliases.POST(req({ name: 'a', index: n }), ctx({}))],
  ['alias named', (n) => aliases.POST(req({ name: n, index: 'sales' }), ctx({}))],
  ['delete alias', (n) => aliases.DELETE(req({}, `name=${n}`), ctx({}))],
  ['create indexer', (n) => indexers.POST(req({ name: 'x', dataSourceName: 'd', targetIndexName: n }), ctx({}))],
  ['knowledge source', (n) => sources.POST(req({ name: 'k', searchIndexName: n }), ctx({}))],
  ['item list create', (n) => items.POST(req({ name: n, fields: [] }), ctx({}))],
  ['item read', (n) => { state.bound = n; return item.GET(req(), ctx({ id: 'i' })); }],
  ['item write', (n) => { state.bound = n; return item.PUT(req({ fields: [] }), ctx({ id: 'i' })); }],
  ['item delete', (n) => { state.bound = n; return item.DELETE(req(), ctx({ id: 'i' })); }],
  ['item search', (n) => { state.bound = n; return itemSearch.POST(req(), ctx({ id: 'i' })); }],
  ['item analyze', (n) => { state.bound = n; return itemAnalyze.POST(req({ text: 't' }), ctx({ id: 'i' })); }],
  ['item stats', (n) => { state.bound = n; return itemStats.GET(req(), ctx({ id: 'i' })); }],
  ['item bind', (n) => itemBind.POST(req({ indexName: n }), ctx({ id: 'i' }))],
  ['item bind create', (n) => itemBind.POST(req({ indexName: n, create: true }), ctx({ id: 'i' }))],
  ['item indexers', (n) => { state.bound = n; return itemIndexers.GET(req(), ctx({ id: 'i' })); }],
  ['item indexer run', (n) => { state.bound = n; return itemIndexers.POST(req({ action: 'run', indexer: 'x' }), ctx({ id: 'i' })); }],
];

/** Writes that reach an index through another object. */
const indirect: Array<[string, () => Promise<Response>]> = [
  ['run indexer', () => indexers.POST(req({ action: 'run', indexer: 'x' }), ctx({}))],
  ['reset indexer', () => indexers.POST(req({ action: 'reset', indexer: 'x' }), ctx({}))],
  ['delete indexer', () => indexers.DELETE(req({}, 'name=x'), ctx({}))],
  ['replace indexer', () => indexers.POST(req({ name: 'x', dataSourceName: 'd', targetIndexName: 'sales' }), ctx({}))],
  ['debug session', () => debug.POST(req({ name: 'd', indexerName: 'x', storageConnStr: 's' }), ctx({}))],
  ['item run indexer', () => itemIndexers.POST(req({ action: 'run', indexer: 'x' }), ctx({ id: 'i' }))],
  ['skillset projection', () => skillsets.POST(req({ name: 's', skills: [{}], indexProjections: { selectors: [{ targetIndexName: state.indexerTarget }] } }), ctx({}))],
  ['knowledge base', () => bases.POST(req({ name: 'k', knowledgeSources: ['ks1'] }), ctx({}))],
  ['retrieve', () => retrieve.POST(req({ query: 'q' }), ctx({ name: 'k' }))],
];

beforeEach(() => {
  vi.mocked(getSession).mockReset();
  calls.length = 0;
  Object.assign(state, { indexerTarget: 'sales', sources: [], bound: 'sales', ownItem: null });
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  process.env.LOOM_AI_SEARCH_SERVICE = 'search-test';
});

const every: Row[] = [
  ...unnamed,
  ...named,
  ...indirect.map(([l, call]): Row => [l, () => call()]),
];

describe('who is served', () => {
  // Breaks on: a handler without the admin rule (status is not 403, or a client call is recorded).
  it.each(every)('%s: refused to a user who is not a tenant admin, before any call', async (_l, call) => {
    as('user');
    const res = await call('sales');
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('admin_only');
    expect(calls).toEqual([]);
  });

  // Breaks on: a handler that refuses everyone, or one that answers without reaching its backend.
  it.each(every)('%s: serves a tenant admin', async (_l, call) => {
    as('admin');
    const res = await call('sales');
    expect(res.status).toBe(200);
    expect(calls.length).toBeGreaterThan(0);
  });

  // Breaks on: a handler that serves a request with no session.
  it.each(every)('%s: 401 with no session', async (_l, call) => {
    as(null);
    expect((await call('sales')).status).toBe(401);
    expect(calls).toEqual([]);
  });
});

describe('index names Loom builds for itself', () => {
  // Breaks on: removing that handler's name check (200 and a recorded call), or an exact-case compare.
  it.each(named)('%s: refused to a tenant admin, before any call', async (_l, call) => {
    as('admin');
    for (const name of ['loom-items', 'Loom-Docs']) {
      // The bind route takes lowercase names only.
      if (_l.startsWith('item bind') && name !== 'loom-items') continue;
      const res = await call(name);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('loom_internal_index');
    }
    expect(calls).toEqual([]);
  });

  // Breaks on: checking only the object's own name and not the index it leads to.
  it.each(indirect)('%s: refused when it leads to one, with no write', async (_l, call) => {
    as('admin');
    state.indexerTarget = 'loom-items';
    state.sources = [{ name: 'ks1', searchIndexName: 'loom-docs' }];
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('loom_internal_index');
    expect(calls.filter((c) => !c.startsWith('get') && !c.startsWith('list'))).toEqual([]);
  });
});

describe("the index-my-data wizard's test query", () => {
  const ITEM = 'abc123-0000';
  const mine = deriveArtifactNames('lakehouse', 'Sales', ITEM).indexName;
  const query = (name: string) =>
    search.POST(req({ search: '*', sourceType: 'lakehouse', itemId: ITEM }), ctx({ name }));

  // Breaks on: requiring admin here (the wizard's last step stops working for its user).
  it('serves the index derived from a source item the caller can open', async () => {
    as('user');
    state.ownItem = { id: ITEM, displayName: 'Sales' };
    expect((await query(mine)).status).toBe(200);
    expect(calls).toEqual(['searchDocuments']);
  });

  // Breaks on: trusting the item id alone (any name would then be served).
  it('refuses another name, and an item the caller cannot open', async () => {
    as('user');
    state.ownItem = { id: ITEM, displayName: 'Sales' };
    expect((await query('payroll')).status).toBe(403);
    state.ownItem = null;
    expect((await query(mine)).status).toBe(403);
    expect(calls).toEqual([]);
  });

  // Breaks on: applying the length limit only after the id fragment is appended.
  it('keeps the id fragment in the name however long the item name is', () => {
    const long = 'a'.repeat(200);
    expect(deriveArtifactNames('lakehouse', long, ITEM).indexName.endsWith('-abc123')).toBe(true);
  });
});
