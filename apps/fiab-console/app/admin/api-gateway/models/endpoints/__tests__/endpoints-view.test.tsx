/**
 * Models -> Endpoints UI (W2-3).
 *
 * Breaking values:
 *  - empty state: a view that renders a red MessageBar on a first open with zero endpoints (role alert) fails
 *    the `queryByRole('alert')` check, and one that drops the guided CTA fails the button lookup.
 *  - Access card: the reason text and the az command come from the API verdict; a card that hard-codes "Ready"
 *    fails the narrowerScope case, and one that drops recommendedRole never renders the command.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { ReactNode } from 'react';

const routes: Record<string, unknown> = {};
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string) => {
    const key = Object.keys(routes).find((k) => url.includes(k));
    return { status: 200, json: async () => (key ? routes[key] : { ok: false, error: `unstubbed ${url}` }) };
  },
}));

import { AccessCard } from '../access-card';
import { EndpointsView } from '../endpoints-view';

const wrap = (n: ReactNode) => <FluentProvider theme={webLightTheme}>{n}</FluentProvider>;
afterEach(() => { cleanup(); for (const k of Object.keys(routes)) delete routes[k]; });

const gw = { id: 'gw-1', displayName: 'Loom APIM', access: { canRead: true } } as never;

describe('EndpointsView', () => {
  it('first open with no endpoints is a guided empty state with a Register CTA and no error banner', async () => {
    routes['/endpoints'] = { ok: true, data: { endpoints: [] } };
    routes['/gateways'] = { ok: true, data: { gateways: [] } };
    render(wrap(<EndpointsView />));
    await waitFor(() => expect(screen.getByText('No model endpoints yet')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByText('Register endpoint').length).toBeGreaterThan(0);
  });

  it('a list failure is stated, not shown as an empty success', async () => {
    routes['/endpoints'] = { ok: false, error: 'Cosmos unavailable' };
    routes['/gateways'] = { ok: true, data: { gateways: [] } };
    render(wrap(<EndpointsView />));
    await waitFor(() => expect(screen.getByText('Cosmos unavailable')).toBeTruthy());
    expect(screen.queryByText('No model endpoints yet')).toBeNull();
  });
});

describe('AccessCard', () => {
  it('shows the verdict, the reason and the exact az command for narrowerScope', async () => {
    routes['/readiness'] = {
      ok: true,
      data: { gatewayId: 'gw-1', verdict: { state: 'narrowerScope', canInvoke: false, reason: 'The grant is scoped below the account.', checkedAt: '2026-12-19T00:00:00Z', evidence: [], denyChecked: true,
        recommendedRole: { roleName: 'Cognitive Services OpenAI User', roleDefinitionId: '5e0bd9bd', scope: '/acct', azCommand: 'az role assignment create --scope /acct' } } },
    };
    render(wrap(<AccessCard endpointId="ep-1" gateways={[gw]} />));
    expect(screen.queryByTestId('readiness-state')).toBeNull(); // nothing claimed before a gateway is chosen
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByText('Loom APIM'));
    await waitFor(() => expect(screen.getByTestId('readiness-state').textContent).toBe('Narrower scope'));
    expect(screen.getByTestId('readiness-reason').textContent).toBe('The grant is scoped below the account.');
    expect(screen.getByText('az role assignment create --scope /acct')).toBeTruthy();
  });

  it('with no gateways says to register one and makes no claim', () => {
    render(wrap(<AccessCard endpointId="ep-1" gateways={[]} />));
    expect(screen.getByText(/Register a gateway first/)).toBeTruthy();
    expect(screen.queryByTestId('readiness-state')).toBeNull();
  });
});
