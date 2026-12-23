/**
 * The metrics and graph viewers show the server's reason for a refusal.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { CosmosMetrics } from '../components/cosmos-metrics';
import { GremlinGraphCanvas } from '../components/gremlin-graph-canvas';

const answer = (body: unknown) =>
  vi.spyOn(global, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify(body), { status: 403, headers: { 'content-type': 'application/json' } }));

afterEach(() => { vi.restoreAllMocks(); });

const VIEWERS = [
  ['metrics', () => <CosmosMetrics id="item-1" />],
  ['graph', () => <GremlinGraphCanvas itemId="item-1" />],
] as const;

describe.each(VIEWERS)('%s viewer', (_name, view) => {
  // Breaks on: showing `error` alone ("forbidden" and no reason).
  it('shows the reason', async () => {
    answer({ ok: false, error: 'forbidden', code: 'admin_only', reason: 'Tenant admins only here.' });
    render(view());
    await waitFor(() => expect(screen.getByText(/Tenant admins only here\./)).toBeInTheDocument(), { timeout: 5000 });
  });

  // Breaks on: showing `reason` alone (nothing for an ordinary failure).
  it('shows the error when there is no reason', async () => {
    answer({ ok: false, error: 'backend unavailable' });
    render(view());
    await waitFor(() => expect(screen.getByText(/backend unavailable/)).toBeInTheDocument(), { timeout: 5000 });
  });
});
