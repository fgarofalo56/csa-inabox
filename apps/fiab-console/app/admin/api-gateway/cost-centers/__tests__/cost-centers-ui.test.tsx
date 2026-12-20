/**
 * Cost center pages against the route envelope (mocked at clientFetch).
 * Breaking values: Recheck pending badge/banner absent while recheckPending is non-empty; the Check grants again button
 * not posting to /recheck; the list not showing the workspace center next to the default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CostCenterDoc } from '@/lib/api-gateway/cost-centers/types';

const cc = (o: Partial<CostCenterDoc>): CostCenterDoc => ({
  id: 'cc-1', tenantId: 't', docType: 'costCenter', code: 'team', name: 'Team', owners: [], members: [{ id: 'u1', type: 'user', displayName: 'Una' }],
  keysAllowed: true, limits: { perPersonDefaults: {}, pooled: [] }, recheckPending: [], createdAt: 'x', createdBy: 'x', updatedAt: 'x', ...o,
});
const calls: Array<{ url: string; method: string }> = [];
let centers: CostCenterDoc[] = [];

vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: { method?: string }) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    const body = (() => {
      if (url.endsWith('/recheck')) return { ok: true, data: { costCenter: cc({}), stillPending: 0 } };
      if (/cost-centers\/[^/?]+$/.test(url)) return { ok: true, data: { costCenter: centers[0] } };
      return { ok: true, data: { centers, defaultCostCenterId: 'cc-general' } };
    })();
    return { status: 200, json: async () => body };
  },
}));

import { CostCentersList } from '../list';
import { CostCenterDetail } from '../detail';

beforeEach(() => { calls.length = 0; });
afterEach(cleanup);

describe('CostCentersList', () => {
  it('shows the default, the workspace center and the pending badge', async () => {
    centers = [cc({ id: 'cc-general', code: 'general', name: 'General', builtIn: true }), cc({ id: 'cc-ws-1', code: 'sales', name: 'Sales', workspaceId: 'ws-1', recheckPending: [{ principalId: 'u', since: 's', reason: 'r' }] })];
    render(<CostCentersList />);
    await waitFor(() => expect(screen.getByText('Sales')).toBeTruthy());
    expect(screen.getByText('Tenant default')).toBeTruthy();
    expect(screen.getByText('Workspace')).toBeTruthy();
    expect(screen.getByText('Recheck pending')).toBeTruthy();
  });
  it('an empty tenant shows the guided empty state, not a bare div', async () => {
    centers = [];
    render(<CostCentersList />);
    await waitFor(() => expect(screen.getByText('No cost centers yet')).toBeTruthy());
  });
});

describe('CostCenterDetail', () => {
  it('shows Recheck pending with Check grants again, which posts to /recheck', async () => {
    centers = [cc({ recheckPending: [{ principalId: 'u2', since: 's', reason: 'locked' }] })];
    render(<CostCenterDetail id="cc-1" />);
    await waitFor(() => expect(screen.getByText('Recheck pending')).toBeTruthy());
    fireEvent.click(screen.getByText('Check grants again'));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/cost-centers/cc-1/recheck') && c.method === 'POST')).toBe(true));
  });
  it('without pending entries shows no Recheck banner but lists the member', async () => {
    centers = [cc({})];
    render(<CostCenterDetail id="cc-1" />);
    await waitFor(() => expect(screen.getByText('Una')).toBeTruthy());
    expect(screen.queryByText('Check grants again')).toBeNull();
  });
});
