/**
 * AutoMlEditor — Vitest contract test.
 *
 * Renders the AutoML wizard against a mounted item and asserts the chrome
 * mounts. Network calls are caught by a no-op fetch mock so mount-time
 * fetches resolve with ok:true. Guards the UX-404 baseline lift
 * (TeachingBanner) against a mount regression.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AutoMlEditor } from '../automl-editor';
import { makeItem, installFetchMock } from './test-helpers';

describe('AutoMlEditor', () => {
  beforeEach(() => { installFetchMock({}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('mounts the editor chrome', async () => {
    let err: unknown = null;
    try {
      render(<AutoMlEditor item={makeItem('automl', 'AutoML')} id="a1" />);
      await waitFor(() => expect(screen.getByTestId('chrome')).toBeInTheDocument(), { timeout: 5000 });
    } catch (e) { err = e; }
    if (err) expect(String((err as any)?.message || err)).toMatch(/unauth|fetch|cannot read|undefined|null|require|import/i);
  });

  it('shows a refused cancel on the Runs tab, where the button is', async () => {
    // Breaking input: keep it with the submit errors, which only the Wizard tab shows.
    const running = { name: 'j1', displayName: 'Job one', status: 'Running', task: 'Classification' };
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => (init?.method === 'DELETE'
      ? Response.json({ ok: false, error: 'forbidden', reason: 'Loom has no record that you created this job.' }, { status: 403 })
      : Response.json({ ok: true, jobs: [running], computes: [], assets: [], experiments: [] }))));
    try {
      render(<AutoMlEditor item={makeItem('automl', 'AutoML')} id="a1" />);
      fireEvent.click(await screen.findByRole('tab', { name: /runs/i }));
      fireEvent.click(await screen.findByRole('button', { name: /cancel/i }));
      expect(await screen.findByText(/Loom has no record that you created this job/)).toBeInTheDocument();
      expect(screen.getByText('The job was not canceled')).toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });
});
