/**
 * POST /api/items/data-quality/[id]/diff: both tables are in a lakehouse the
 * caller can open. Breaks if either side skips `admitStorageRead`, or if the
 * comparison runs before the check.
 */
import { beforeEach, expect, it, vi } from 'vitest';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';

const h = vi.hoisted(() => ({ diff: vi.fn() }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => ({ claims: { oid: 'o', tid: 't', upn: 'u' } }) }));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({ ...(await orig<any>()), loadOwnedItem: async () => ({ id: 'i1', workspaceId: 'w1', state: {} }) }));
vi.mock('@/lib/admin/runtime-flags', () => ({ runtimeFlag: async () => true }));
vi.mock('@/lib/azure/dq-data-diff', async (orig) => ({ ...(await orig<any>()), computeDataDiff: h.diff }));
vi.mock('@/app/api/lakehouse/_lib/storage-read', () => ({
  admitStorageRead: async (raw: string) => {
    if (!raw.startsWith('gold/mine/')) throw new EndpointRefusedError('not a lakehouse you can open', 403);
    return { container: 'gold', path: raw.slice(5) };
  },
}));

import { POST } from '../route';

const run = (a: string, b: string) => POST(
  new Request('https://x', { method: 'POST', body: JSON.stringify({ a: { container: 'gold', path: a }, b: { container: 'gold', path: b }, keyColumns: ['id'] }) }) as any,
  { params: Promise.resolve({ id: 'i1' }) } as any,
);
beforeEach(() => { h.diff.mockReset().mockResolvedValue({ counts: { changed: 0, added: 0, removed: 0 }, scan: { a: {}, b: {} } }); });

it('compares two tables the caller can open', async () => {
  expect((await run('mine/t', 'mine/u')).status).toBe(200);
  expect(h.diff.mock.calls[0][0]).toMatchObject({ a: { path: 'mine/t' }, b: { path: 'mine/u' } });
});
it.each([['theirs/t', 'mine/u'], ['mine/t', 'theirs/u']])('refuses %s with %s', async (a, b) => {
  expect((await run(a, b)).status).toBe(403);
  expect(h.diff).not.toHaveBeenCalled();
});
