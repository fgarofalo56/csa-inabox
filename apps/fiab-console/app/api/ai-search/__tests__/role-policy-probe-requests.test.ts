/**
 * The live role-policy probe (scripts/ci/role-policy-probe.mjs) claims its AI
 * Search, vector store and graph requests read and change no real data even if
 * the check they probe were missing. This runs each one twice against the real
 * handler: as a tenant admin (PAST the role check), recording every client call
 * it reaches, and as a caller with no role, recording the refusal.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ oid: 'admin-oid', calls: [] as Array<[string, unknown]> }));

vi.mock('@/lib/auth/session', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getSession: () => ({ claims: { oid: h.oid, groups: [] }, exp: 9_999_999_999 }),
}));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
vi.mock('@/lib/azure/cosmos-client', async (importActual) => {
  const empty = {
    items: {
      query: (spec: { parameters?: Array<{ value: unknown }> }) => ({
        fetchAll: async () => {
          h.calls.push(['itemQuery', spec.parameters?.[0]?.value]);
          return { resources: [] };
        },
      }),
    },
  };
  return {
    ...(await importActual<Record<string, unknown>>()),
    itemsContainer: async () => empty,
    workspacesContainer: async () => empty,
  };
});

/** Every client function records its first argument; "is it configured" answers yes. */
const recording = vi.hoisted(() => (actual: Record<string, unknown>) => {
  const config: Record<string, () => unknown> = {
    searchConfigGate: () => null,
    isSearchConfigured: () => true,
    readSearchConfig: () => ({}),
    knowledgeGovGate: () => null,
    pgVectorGate: () => null,
    cosmosVcoreGate: () => null,
    cosmosConfigGate: () => null,
  };
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    const isClass = typeof value === 'function' && /^class\s/.test(Function.prototype.toString.call(value));
    if (typeof value !== 'function' || isClass) out[name] = value;
    else out[name] = config[name] ?? (async (first: unknown) => { h.calls.push([name, first]); return null; });
  }
  return out;
});

type Actual = () => Promise<Record<string, unknown>>;
vi.mock('@/lib/azure/search-index-client', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/aisearch-client', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/aisearch-knowledge', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/aisearch-admin', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/foundry-client', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/pgvector-client', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/cosmos-vcore-vector-client', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/vector-delta-sync', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/gremlin-client', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/cosmos-account-client', async (a) => recording(await (a as Actual)()));
vi.mock('@/lib/azure/aoai-chat-client', async (a) => recording(await (a as Actual)()));

interface ProbeRequest {
  route: string;
  method: string;
  body?: unknown;
  query?: Record<string, string>;
  refusal?: 'forbidden' | 'item';
}

const probe: {
  ACCESS_REQUESTS: ProbeRequest[];
  FAMILY_CONTROLS: ProbeRequest[];
  RESOURCE_ROUTES: string[];
  SHARED_ROUTES: string[];
  DOMAIN_REQUESTS: ProbeRequest[];
  accessPath: (q: ProbeRequest, name: string) => string;
} = await import(/* @vite-ignore */ pathToFileURL(
  join(__dirname, '../../../../../../scripts/ci/role-policy-probe.mjs'),
).href);

const NAME = 'role-policy-probe-0a1b2c3d';

async function invoke(q: ProbeRequest) {
  const url = `http://localhost${probe.accessPath(q, NAME)}`;
  const req: any = new Request(url, q.body === undefined
    ? { method: q.method }
    : { method: q.method, body: JSON.stringify(q.body), headers: { 'content-type': 'application/json' } });
  req.nextUrl = new URL(url);
  const mod = await import(/* @vite-ignore */ `../../${q.route}/route`);
  const res: Response = await mod[q.method](req, { params: Promise.resolve({ id: NAME, name: NAME }) });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  h.calls = [];
  h.oid = 'admin-oid';
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
  vi.stubEnv('LOOM_AI_SEARCH_SERVICE', 'svc-configured');
});
afterEach(() => { vi.unstubAllEnvs(); });

const key = (q: ProbeRequest) => `${q.method} ${q.route}`;
const table = (list: ProbeRequest[]) => list.map((q): [string, ProbeRequest] => [key(q), q]);

/** The lookup of a random item id, which finds nothing. */
const ITEM_LOOKUP: Array<[string, unknown]> = [['itemQuery', NAME]];

/** Every call a request may reach past the role check. All name the random NAME. */
const REACHES: Record<string, Array<[string, unknown]>> = {
  'GET ai-search/indexes': [['listIndexes', NAME]],
  'GET ai-search/indexes/[name]': [['getIndex', NAME]],
  'POST ai-search/indexes/[name]/search': [['searchDocuments', NAME]],
  'GET ai-search/knowledge-bases/[name]': [['getKnowledgeBase', NAME]],
  'GET ai-search/skillsets': [['getSkillset', NAME]],
  'GET items/ai-search-index/[id]/bind': ITEM_LOOKUP,
  'GET items/ai-search-index/[id]/indexers': ITEM_LOOKUP,
  'GET items/ai-search-index/[id]': ITEM_LOOKUP,
  'DELETE items/ai-search-index/[id]': ITEM_LOOKUP,
  'POST items/ai-search-index/[id]/search': ITEM_LOOKUP,
  'GET items/ai-search-index/[id]/stats': ITEM_LOOKUP,
};

describe.each(table(probe.ACCESS_REQUESTS))('%s', (name, q) => {
  it('past the role check reaches only what names nothing real', async () => {
    const r = await invoke(q);
    expect(h.calls).toEqual(REACHES[name] ?? []);
    // A request that reaches no client stops at validation, not at a crash.
    if (!REACHES[name]) expect(r.status).toBe(400);
  });

  it('refuses a caller with no role in the way the probe expects', async () => {
    h.oid = 'someone-else';
    const r = await invoke(q);
    if (q.refusal === 'item') {
      expect([r.status, r.body.code, h.calls]).toEqual([404, 'not_found', ITEM_LOOKUP]);
    } else if (q.refusal === 'forbidden') {
      expect([r.status, r.body.error, r.body.code, h.calls]).toEqual([403, 'forbidden', undefined, []]);
    } else {
      expect([r.status, r.body.code, h.calls]).toEqual([403, 'admin_only', []]);
    }
  });
});

describe('the domain admin key writes', () => {
  it.each(probe.DOMAIN_REQUESTS.map((q): [string, ProbeRequest] => [JSON.stringify(q.body), q]))(
    '%s past the role check stops at validation and reaches no client',
    async (_name, q) => {
      const r = await invoke(q);
      expect([r.status, h.calls]).toEqual([400, []]);
    },
  );
});

describe('the admin family controls', () => {
  const CONTROL_REACHES: Record<string, Array<[string, unknown]>> = {
    'GET ai-search/indexes/[name]': [['getIndex', NAME]],
    'GET items/ai-search-index/[id]/stats': ITEM_LOOKUP,
    'GET items/vector-store/[id]/index': [['getIndex', NAME]],
    'POST items/cosmos-gremlin-graph/[id]/query': [],
  };

  // The controls of the resource routes run in app/api/adf/__tests__.
  it.each(table(probe.FAMILY_CONTROLS.filter((q) => ![...probe.RESOURCE_ROUTES, ...probe.SHARED_ROUTES].includes(q.route))))('%s gets past the role check on a read', async (name, q) => {
    const r = await invoke(q);
    expect([401, 403]).not.toContain(r.status);
    expect(h.calls).toEqual(CONTROL_REACHES[name]);
  });
});
