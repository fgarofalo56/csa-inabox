/**
 * The admin page's claims about use, and the builder picker's filtering.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({ clientFetch: vi.fn() }));
vi.mock('@/lib/client-fetch', () => ({ clientFetch: h.clientFetch }));

import { AdminSearchIndexesPane, unapprovedInUse } from '../admin-search-indexes';
import { sourceCandidatePlaceholder, useSourceCandidates } from '@/lib/editors/phase4/data-agent-source-candidates';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const row = (name: string, users: any[] = []) => ({ name, live: true, approval: null, users });
const inventory = (over: Record<string, unknown> = {}) => ({
  ok: true, service: 'svc', enforced: false, indexes: [row('hr')], outside: [], incomplete: [], ...over,
});

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AdminSearchIndexesPane />
  </QueryClientProvider>,
);

beforeEach(() => { h.clientFetch.mockReset(); });
afterEach(cleanup);

describe('the admin page', () => {
  // Breaks on: rendering an empty user list as "none" when a scan failed.
  it('says the scan is incomplete and never that nothing uses an index', async () => {
    h.clientFetch.mockResolvedValue(json(inventory({ incomplete: ['data agents and agent flows'] })));
    show();
    expect(await screen.findByText('This scan is incomplete')).toBeTruthy();
    expect(screen.getByText('Unknown: the scan is incomplete')).toBeTruthy();
    expect(screen.queryByText('No use found')).toBeNull();
  });

  it('says no use was found after a complete scan', async () => {
    h.clientFetch.mockResolvedValue(json(inventory()));
    show();
    expect(await screen.findByText('No use found')).toBeTruthy();
  });

  // Breaks on: enforcing on the first click, without the review dialog.
  it('asks before enforcing and names what will be skipped', async () => {
    h.clientFetch.mockResolvedValue(json(inventory({
      indexes: [row('hr', [{ kind: 'data-agent', name: 'Finance', itemId: 'a1' }])],
    })));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Enforce' }));
    expect(await screen.findByText('hr (1 user of it)')).toBeTruthy();
    expect(h.clientFetch.mock.calls.filter((c) => c[1]?.method === 'POST')).toEqual([]);
  });

  // Breaks on: claiming the list covers every agent, or hiding the ones it does not.
  it('names what the list does not cover, on the page and before enforcing', async () => {
    h.clientFetch.mockResolvedValue(json(inventory({
      enforced: false,
      outside: [{ how: 'hosted agent app', name: 'Planner', itemId: 'a9', itemType: 'data-agent' }],
    })));
    show();
    expect(await screen.findByText('Planner')).toBeTruthy();
    expect(screen.getAllByText(/^Not covered by this list: hosted agent apps/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Enforce' }));
    await waitFor(() => expect(screen.getAllByText(/^Not covered by this list/)).toHaveLength(2));
  });

  // Breaks on: listing an index built from an item among those everyone loses.
  it('says readers of the source item keep their index', async () => {
    const own = { ...row('idx-lake-abc123', [{ kind: 'data-agent', name: 'F' }]),
      builtFrom: { id: 'abc123', name: 'lake', itemType: 'lakehouse' } };
    h.clientFetch.mockResolvedValue(json(inventory({ indexes: [own] })));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Enforce' }));
    expect(await screen.findByText(/^People who can read the source item keep these/)).toBeTruthy();
    expect(screen.queryByText(/will stop searching these indexes/)).toBeNull();
  });

  it('posts an approval', async () => {
    h.clientFetch.mockImplementation(async (_u: string, init?: any) => json(init?.method === 'POST' ? { ok: true } : inventory()));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(h.clientFetch.mock.calls.some(
      (c) => c[1]?.body === JSON.stringify({ action: 'approve', index: 'hr' }),
    )).toBe(true));
  });

  it('counts only unapproved indexes that are in use', () => {
    const used = row('a', [{ kind: 'x', name: 'x' }]);
    const approved = { ...row('b', [{ kind: 'x', name: 'x' }]), approval: { index: 'b' } as any };
    expect(unapprovedInUse([used, approved, row('c')]).map((r) => r.name)).toEqual(['a']);
  });
});

describe('the data-agent source picker', () => {
  const items = { items: [{ id: '1', displayName: 'sales' }, { id: '2', displayName: 'hr' }] };
  const answer = (enforced: boolean, statuses: Record<string, string>) => async (url: string) =>
    json(url.startsWith('/api/search-indexes/status') ? { ok: true, enforced, statuses } : items);
  const pick = async () => {
    const { result } = renderHook(() => useSourceCandidates('ws', 'ai-search', 'ai-search-index'));
    await waitFor(() => expect(result.current.loading || (!result.current.options.length && !result.current.unapproved && !result.current.error)).toBe(false));
    return result.current;
  };

  // Breaks on: offering every item once the list is enforced.
  it('offers approved indexes only once enforced', async () => {
    h.clientFetch.mockImplementation(answer(true, { sales: 'approved', hr: 'not-approved' }));
    const state = await pick();
    expect(state.options.map((o) => o.name)).toEqual(['sales']);
    expect(state.unapproved).toBe(1);
  });

  it('offers everything while report only', async () => {
    h.clientFetch.mockImplementation(answer(false, { sales: 'not-approved', hr: 'not-approved' }));
    expect((await pick()).options.map((o) => o.name)).toEqual(['sales', 'hr']);
  });

  // Breaks on: sending more names than the status route takes.
  it('asks about more than 100 indexes in batches', async () => {
    const many = { items: Array.from({ length: 150 }, (_, i) => ({ id: `${i}`, displayName: `i${i}` })) };
    h.clientFetch.mockImplementation(async (url: string) => {
      if (!url.startsWith('/api/search-indexes/status')) return json(many);
      const names = new URL(url, 'http://local').searchParams.getAll('name');
      if (names.length > 100) return json({ ok: false, error: 'At most 100 names per request.' }, 400);
      return json({ ok: true, enforced: true, statuses: Object.fromEntries(names.map((n) => [n, 'approved'])) });
    });
    expect((await pick()).options).toHaveLength(150);
  });

  const failingNames = (enforced: boolean) => async (url: string) => {
    if (!url.startsWith('/api/search-indexes/status')) return json(items);
    return url.includes('name=') ? json({ ok: false, error: 'boom' }, 500) : json({ ok: true, enforced, statuses: {} });
  };

  // Breaks on: losing the whole picker to a lookup that report-only does not need.
  it('keeps the items when the lookup fails while report only', async () => {
    h.clientFetch.mockImplementation(failingNames(false));
    const state = await pick();
    expect(state.options.map((o) => o.name)).toEqual(['sales', 'hr']);
    expect(state.error).toBeNull();
  });

  // Breaks on: offering unchecked items once enforced.
  it('offers nothing when the lookup fails once enforced', async () => {
    h.clientFetch.mockImplementation(failingNames(true));
    const state = await pick();
    expect(state.options).toEqual([]);
    expect(state.error).toBe('boom');
  });

  // Breaks on: "None in this workspace" when items exist but none is approved.
  it('does not claim the workspace is empty when nothing is approved', async () => {
    h.clientFetch.mockImplementation(answer(true, {}));
    expect(sourceCandidatePlaceholder(await pick())).toBe('No approved index — ask a tenant admin');
  });
});
