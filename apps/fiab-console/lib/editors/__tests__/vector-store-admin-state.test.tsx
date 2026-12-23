/**
 * The vector store editor when the server says its actions are admin-only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { VectorStoreEditor } from '../graph-editors';
import { makeItem } from './test-helpers';

const answer = (status: number, body: unknown) =>
  vi.spyOn(global, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const show = () => render(<VectorStoreEditor item={makeItem('vector-store', 'Vector store')} id="new" />);

afterEach(() => { vi.restoreAllMocks(); });

describe('VectorStoreEditor access state', () => {
  // Breaks on: errors shown in the panes, or the bare `error` in place of `reason`.
  it('shows one state with the reason, and keeps Save', async () => {
    answer(403, { ok: false, error: 'forbidden', code: 'admin_only', reason: 'Admins only for now.' });
    show();
    await waitFor(() => expect(screen.getByText('Tenant admin access required')).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText('Admins only for now.')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Vector search' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /Save spec/ }).length).toBeGreaterThan(0);
  });

  // Positive control. Breaks on: showing the state for every answer.
  it('keeps the tabs for a caller who is served', async () => {
    answer(200, { ok: true, exists: false, index: null });
    show();
    await waitFor(() => expect(screen.getByText(/not created yet/)).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByRole('tab', { name: 'Vector search' })).toBeInTheDocument();
    expect(screen.queryByText('Tenant admin access required')).toBeNull();
  });
});
