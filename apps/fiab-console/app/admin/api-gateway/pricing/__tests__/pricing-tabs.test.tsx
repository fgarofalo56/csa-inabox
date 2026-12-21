/**
 * Pricing tabs render against the route envelope (mocked at clientFetch).
 * Breaking values: an unpriced deployment shown with 0 or a price instead of "No price"; the priced row not showing its
 * price; the date filter showing a row effective after the chosen date.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { seedRows, PRICE_FILE } from '@/lib/api-gateway/pricing/seed';
import { priceDeployments } from '@/lib/api-gateway/pricing/unpriced';

const base = { endpointId: 'e', endpointName: 'EP', endpointCloud: 'AzureCloud', host: 'a.openai.azure.com' };
const deployments = priceDeployments([
  { ...base, deployment: 'chat', model: 'gpt-4o', deploymentType: 'GlobalStandard' },
  { ...base, deployment: 'mystery-dep', model: 'mystery-model', deploymentType: 'GlobalStandard' },
], seedRows(), {}, '2026-12-20');

vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string) => ({
    status: 200,
    json: async () => (url.endsWith('/unpriced')
      ? { ok: true, data: { deployments, at: '2026-12-20' } }
      : { ok: true, data: { readDate: PRICE_FILE.readDate, currency: 'USD', sources: PRICE_FILE.sources, prices: seedRows(), overrides: {} } }),
  }),
}));

import { UnpricedTab } from '../unpriced-tab';
import { PricesTab } from '../prices-tab';
import { SourcesTab } from '../sources-tab';

afterEach(cleanup);

describe('UnpricedTab', () => {
  it('shows No price for the unknown model and, with the filter off, the priced row with its price', async () => {
    render(<UnpricedTab />);
    await waitFor(() => expect(screen.getByText('mystery-dep')).toBeTruthy());
    expect(screen.getByText('No price')).toBeTruthy();
    expect(screen.queryByText('chat')).toBeNull(); // filtered to unpriced only
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(screen.getByText('chat')).toBeTruthy());
    expect(screen.getByText(/\$2\.5 in \/ \$10 out per 1M/)).toBeTruthy();
  });
});

describe('PricesTab date filter', () => {
  it('hides rows effective after the chosen date', async () => {
    render(<PricesTab />);
    await waitFor(() => expect(screen.getAllByText('gpt-4o').length).toBeGreaterThan(0));
    const date = screen.getByLabelText('Prices in force on') as HTMLInputElement;
    fireEvent.change(date, { target: { value: '2020-01-01' } });
    await waitFor(() => expect(screen.getByText('No prices in force on this date')).toBeTruthy());
    expect(screen.queryByText('gpt-4o')).toBeNull();
  });
});

describe('SourcesTab', () => {
  it('lists the source with its URL and read date', async () => {
    render(<SourcesTab />);
    await waitFor(() => expect(screen.getByText('Azure Retail Prices API')).toBeTruthy());
    expect(screen.getByText(/Read \d{4}-\d{2}-\d{2}/)).toBeTruthy();
  });
});
