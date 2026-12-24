/** The item id that `clientFetch` sends with Data Factory requests. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clientFetch } from '@/lib/client-fetch';
import { itemOfRequest } from '../loom-item-header';

const sent: (string | null)[] = [];
beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => { sent.push(new Headers(init?.headers).get('x-loom-item')); return new Response('{}'); }));
});
afterEach(() => { vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

describe('clientFetch on an item page', () => {
  it('names the open item on every Data Factory route', async () => {
    window.history.replaceState({}, '', '/items/data-pipeline/abc-1?tab=x');
    await clientFetch('/api/adf/triggers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await clientFetch('/api/items/adf-trigger');
    await clientFetch(`/api/items/adf-dataset/${'d1'}`);
    await clientFetch(`/api/items/mapping-dataflow/${'f1'}/debug/session`);
    expect(sent).toEqual(Array(4).fill('data-pipeline/abc-1'));
    const init = vi.mocked(fetch).mock.calls[0][1]!;
    expect({ method: init.method, body: init.body, type: new Headers(init.headers).get('content-type') })
      .toEqual({ method: 'POST', body: '{}', type: 'application/json' });
  });
  it('sends nothing on other routes, or away from an item page', async () => {
    window.history.replaceState({}, '', '/items/data-pipeline/abc-1');
    await clientFetch('/api/foundry/accounts');
    window.history.replaceState({}, '', '/admin/scaling');
    await clientFetch('/api/adf/triggers');
    expect(sent).toEqual([null, null]);
  });
});

describe('itemOfRequest', () => {
  const page = 'https://loom.test/items/data-pipeline/p1';
  it.each([
    ['the header', { 'x-loom-item': 'copy-job/c1', referer: page }, { type: 'copy-job', id: 'c1' }],
    ['nothing when only the page names one', { referer: page }, null],
    ['nothing for a malformed header', { 'x-loom-item': 'copy-job/c1/x' }, null],
    ['nothing without either', {}, null],
  ])('uses %s', (_n, headers, want) => {
    expect(itemOfRequest(new Headers(headers as Record<string, string>))).toEqual(want);
  });
});
