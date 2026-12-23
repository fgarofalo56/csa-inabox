/**
 * The AI Search editor when the server says the service actions are admin-only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { AiSearchIndexEditor } from '../foundry-sub-editors';
import { AiSearchServiceTree } from '@/lib/components/ai-search/ai-search-tree';
import { makeItem } from './test-helpers';

const answer = (status: number, body: unknown) =>
  vi.spyOn(global, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const REFUSAL = { ok: false, error: 'forbidden', code: 'admin_only', reason: 'Admins only for now.' };

afterEach(() => { vi.restoreAllMocks(); });

describe('AI Search access state', () => {
  // Breaks on: errors or the bind picker shown, or the bare `error` in place of `reason`.
  it('shows one state with the reason, and keeps Index my data', async () => {
    answer(403, REFUSAL);
    render(<AiSearchIndexEditor item={makeItem('ai-search-index', 'AI Search index')} id="abc" />);
    await waitFor(() => expect(screen.getByText('Tenant admin access required')).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText('Admins only for now.')).toBeInTheDocument();
    expect(screen.queryByText(/Bind this item/)).toBeNull();
    expect(screen.getAllByRole('button', { name: /Index my data/ }).length).toBeGreaterThan(0);
  });

  // Breaks on: the navigator reading `error` ("forbidden") instead of the reason.
  it('shows the reason in the navigator', async () => {
    answer(403, REFUSAL);
    render(<AiSearchServiceTree selectedIndex={null} onOpenIndex={() => {}} />);
    await waitFor(() => expect(screen.getByText('Admins only for now.')).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.queryByText('forbidden')).toBeNull();
  });

  // Positive control. Breaks on: showing the state for every answer.
  it('keeps the catalog for a caller who is served', async () => {
    answer(200, { ok: true, indexes: [{ name: 'sales', fieldCount: 1 }] });
    render(<AiSearchIndexEditor item={makeItem('ai-search-index', 'AI Search index')} id="new" />);
    await waitFor(() => expect(screen.getAllByText('sales').length).toBeGreaterThan(0), { timeout: 5000 });
    expect(screen.queryByText('Tenant admin access required')).toBeNull();
  });
});
