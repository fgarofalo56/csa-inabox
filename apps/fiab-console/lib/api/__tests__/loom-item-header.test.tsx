/** The item id that `clientFetch` sends with Data Factory requests. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EventTestDrawer } from '@/lib/components/realtime-hub/event-test-drawer';
import { clientFetch } from '@/lib/client-fetch';
import { itemOfRequest } from '../loom-item-header';

const sent: (string | null)[] = [];
beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => { sent.push(new Headers(init?.headers).get('x-loom-item')); return new Response('{}'); }));
});
afterEach(() => { vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

describe('clientFetch on an item page', () => {
  it('names the open item on every API route', async () => {
    window.history.replaceState({}, '', '/items/data-pipeline/abc-1?tab=x');
    await clientFetch('/api/adf/triggers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await clientFetch('/api/items/adf-trigger');
    await clientFetch(`/api/items/adf-dataset/${'d1'}`);
    await clientFetch(`/api/items/mapping-dataflow/${'f1'}/debug/session`);
    await clientFetch('/api/eventhubs/data-explorer');
    expect(sent).toEqual(Array(5).fill('data-pipeline/abc-1'));
    const init = vi.mocked(fetch).mock.calls[0][1]!;
    expect({ method: init.method, body: init.body, type: new Headers(init.headers).get('content-type') })
      .toEqual({ method: 'POST', body: '{}', type: 'application/json' });
  });
  it('sends nothing for an item that is not saved yet, or away from an item page', async () => {
    window.history.replaceState({}, '', '/items/data-pipeline/new');
    await clientFetch('/api/adf/triggers');
    window.history.replaceState({}, '', '/admin/scaling');
    await clientFetch('/api/adf/triggers');
    expect(sent).toEqual([null, null]);
  });
});

describe('the event test drawer', () => {
  it('names the open item on peek and send', async () => {
    // Breaking input: a plain `fetch` for either request.
    window.history.replaceState({}, '', '/items/event-hubs-namespace/ns1');
    render(
      <FluentProvider theme={webLightTheme}>
        <EventTestDrawer open onClose={() => undefined} title="h" target={{ kind: 'eventhub', hub: 'h' }} />
      </FluentProvider>,
    );
    for (const name of [/peek/i, /send/i]) {
      sent.length = 0;
      fireEvent.click(screen.getAllByRole('button', { name, hidden: true })[0]);
      await waitFor(() => expect(sent).toEqual(['event-hubs-namespace/ns1']));
    }
  });
});

describe('itemOfRequest', () => {
  const page = 'https://loom.test/items/data-pipeline/p1';
  it.each([
    ['the header', { 'x-loom-item': 'copy-job/c1', referer: page }, { type: 'copy-job', id: 'c1' }],
    ['nothing when only the page names one', { referer: page }, null],
    ['nothing for a malformed header', { 'x-loom-item': 'copy-job/c1/x' }, null],
    ['nothing for a new item or a path', { 'x-loom-item': 'eventstream/new' }, null],
    ['a type with a digit', { 'x-loom-item': 'adls-gen2/a1' }, { type: 'adls-gen2', id: 'a1' }],
    ['nothing without either', {}, null],
  ])('uses %s', (_n, headers, want) => {
    expect(itemOfRequest(new Headers(headers as Record<string, string>))).toEqual(want);
  });
});
