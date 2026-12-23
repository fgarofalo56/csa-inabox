/**
 * Server paths that take an index name from stored configuration: data agent
 * grounding, chat grounding, install and delete. None of them uses an index
 * Loom builds for itself; they serve other names.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { searchDocuments, getIndex, deleteIndex, chatCompletion, fetchSpy } = vi.hoisted(() => ({
  searchDocuments: vi.fn(async () => ({ value: [{ id: '1' }] })),
  getIndex: vi.fn(async () => ({ fields: [{ name: 'id', type: 'Edm.String' }] })),
  deleteIndex: vi.fn(async () => undefined),
  chatCompletion: vi.fn(async () => ({ content: 'ok' })),
  fetchSpy: vi.fn(),
}));

vi.mock('@/lib/azure/search-index-client', async (orig) => ({
  ...(await orig<any>()),
  searchConfigGate: () => null,
  resolveServiceName: () => 'svc',
  searchServiceEndpoint: () => 'https://svc.search.windows.net',
  searchDocuments,
  getIndex,
  deleteIndex,
}));
vi.mock('@/lib/azure/fetch-with-timeout', async (orig) => ({ ...(await orig<any>()), fetchWithTimeout: fetchSpy }));
vi.mock('@/lib/auth/session', () => ({ getSession: () => ({ claims: { oid: 'user' }, exp: 9e9 }) }));
vi.mock('@/lib/azure/foundry-cs-client', async (orig) => ({ ...(await orig<any>()), chatCompletion }));

vi.mock('@/lib/azure/search-index-approvals-store', async (orig) => ({
  ...(await orig<any>()),
  // Report only, nothing approved: the state of a deployment before Enforce.
  readApprovalList: async () => ({ enforced: false, approved: [] }),
  recordIndexUse: async () => undefined,
}));

import { executeSourceQuery } from '../data-agent-execute';
import { fetchSourceSchema, listSourceObjects } from '@/lib/copilot/agent-config-tools';
import { teardownItemBackend } from '../resource-teardown';
import { aiSearchProvisioner } from '@/lib/install/provisioners/ai-search';
import { LOOM_INTERNAL_INDEX_REFUSAL } from '../loom-internal-indexes';

const source = (name: string) => ({ id: 's', type: 'ai-search', name }) as any;

beforeEach(() => vi.clearAllMocks());

describe('data agent grounding', () => {
  // Breaks on: dropping the name check in the executor, schema read or object list.
  it('does not use an index Loom builds for itself', async () => {
    expect(await executeSourceQuery(source('loom-items'), 'q')).toEqual({ executed: false, gate: LOOM_INTERNAL_INDEX_REFUSAL });
    expect((await fetchSourceSchema(source('loom-docs'))).gate).toBe(LOOM_INTERNAL_INDEX_REFUSAL);
    expect((await listSourceObjects(source('Loom-Items'))).gate).toBe(LOOM_INTERNAL_INDEX_REFUSAL);
    expect(searchDocuments).not.toHaveBeenCalled();
    expect(getIndex).not.toHaveBeenCalled();
  });

  // Breaks on: requiring a tenant admin, or refusing every name.
  it('grounds any user on another index', async () => {
    expect((await executeSourceQuery(source('sales'), 'q')).executed).toBe(true);
    expect((await listSourceObjects(source('sales'))).objects.length).toBe(1);
    expect(searchDocuments).toHaveBeenCalledTimes(1);
  });
});

describe('chat grounding', () => {
  const chat = async (indexName: string) => {
    const { POST } = await import('@/app/api/foundry/chat/route');
    return POST({
      json: async () => ({ deployment: 'd', messages: [{ role: 'user', content: 'q' }], dataSources: [{ indexName }] }),
      nextUrl: { pathname: '/x', searchParams: new URLSearchParams() },
    } as any, {} as any);
  };

  // Breaks on: removing the check in the chat route (200, completion called).
  it('refuses an index Loom builds for itself and serves another', async () => {
    expect((await chat('loom-items')).status).toBe(403);
    expect(chatCompletion).not.toHaveBeenCalled();
    const served = await chat('sales');
    expect((await served.json()).ok).toBe(true);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});

describe('install and delete', () => {
  // Breaks on: removing the install check (the PUT goes out under the item's name).
  it('install does not write over an index Loom builds for itself', async () => {
    const r = await aiSearchProvisioner({
      session: { claims: { oid: 'user' } },
      target: { aiSearchService: 'svc' },
      displayName: 'Loom Items',
      content: { schema: { fields: [{ name: 'id', type: 'Edm.String', key: true }] } },
    } as any);
    expect(r).toMatchObject({ status: 'failed', error: LOOM_INTERNAL_INDEX_REFUSAL });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  const item = (resourceId: string) => ({
    id: 'i', workspaceId: 'w', itemType: 'ai-search-index', state: { provisioning: { resourceId } },
  });

  // Breaks on: removing the delete check (deleteIndex called with loom-items).
  it('delete leaves an index Loom builds for itself and removes another', async () => {
    await teardownItemBackend(item('loom-items'));
    expect(deleteIndex).not.toHaveBeenCalled();
    await teardownItemBackend(item('sales'));
    expect(deleteIndex).toHaveBeenCalledWith('sales', undefined);
  });
});
