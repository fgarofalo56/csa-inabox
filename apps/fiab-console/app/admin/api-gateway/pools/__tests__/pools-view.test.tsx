/**
 * Pools UI (W7-1, W7-2).
 *
 * Breaking values:
 *  - first open with nothing registered is a guided empty state with a CTA and NO alert (`queryByRole('alert')`).
 *  - a failed list shows the error and NOT the empty state.
 *  - health `noData` renders "No data" and its reason, never "Healthy" and never a zero count.
 *  - a failed health read shows the API's remediation text and the link to the gateway.
 *  - Review plan -> Apply sends the digest of the plan shown; a hard-coded or missing digest fails the body assertion.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { ReactNode } from 'react';

type Call = { url: string; method: string; body?: unknown };
const calls: Call[] = [];
const routes: Array<{ match: RegExp; method?: string; res: unknown }> = [];
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : undefined });
    const hit = routes.find((r) => r.match.test(url) && (r.method ?? 'GET') === method);
    return { status: 200, json: async () => (hit ? hit.res : { ok: false, error: `unstubbed ${method} ${url}` }) };
  },
}));

import { PoolsView } from '../pools-view';

const wrap = (n: ReactNode) => <FluentProvider theme={webLightTheme}>{n}</FluentProvider>;
afterEach(() => { cleanup(); calls.length = 0; routes.length = 0; });

const pool = (over: Record<string, unknown> = {}) => ({
  id: 'pool-1', tenantId: 't', docType: 'modelPool', kind: 'modelPool', displayName: 'GPT-4o pool', slug: 'gpt-4o-pool', gatewayId: 'gw-1', shape: 'azureOpenAi',
  routing: 'breaker', breakerPreset: 'throttling', publicName: 'gpt-4o', ownership: [], appliedVersion: 0,
  members: [{ endpointId: 'ep-1', deployment: 'gpt-4o', priority: 1, weight: 1, capacity: 'ptu' }, { endpointId: 'ep-2', deployment: 'gpt-4o', priority: 1, weight: 1, capacity: 'standard' }],
  ...over,
});
const gw = { id: 'gw-1', displayName: 'Loom APIM', managementMode: 'manage', access: { canRead: true, canWrite: true } };
const ep = (id: string, name: string) => ({ id, displayName: name, host: `${name}.openai.azure.com`, auth: 'entra' });

function stub(opts: { pools?: unknown; suggestions?: unknown[] } = {}) {
  routes.push(
    { match: /\/pools$/, res: opts.pools ?? { ok: true, data: { pools: [] } } },
    { match: /\/pools\/suggestions$/, res: { ok: true, data: { suggestions: opts.suggestions ?? [], endpoints: 2 } } },
    { match: /\/endpoints$/, res: { ok: true, data: { endpoints: [ep('ep-1', 'east'), ep('ep-2', 'west')] } } },
    { match: /\/gateways$/, res: { ok: true, data: { gateways: [gw] } } },
  );
}

describe('PoolsView', () => {
  it('first open with no pools is a guided empty state with a Create CTA and no alert', async () => {
    stub();
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByText('No model pools yet')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByText('Create pool').length).toBeGreaterThan(0);
  });

  it('a failed list is stated and the empty state is not shown', async () => {
    stub({ pools: { ok: false, error: 'Cosmos unavailable' } });
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByText('Cosmos unavailable')).toBeTruthy());
    expect(screen.queryByText('No model pools yet')).toBeNull();
  });

  it('a suggestion card names the endpoints and the reason', async () => {
    stub({ suggestions: [{ publicName: 'gpt-4o', endpointIds: ['ep-1', 'ep-2'], routing: 'preferential', reason: '"gpt-4o" is deployed on 2 endpoints and at least one is provisioned throughput.' }] });
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByTestId('suggestion')).toBeTruthy());
    expect(screen.getByTestId('suggestion').textContent).toContain('east, west');
    expect(screen.getByTestId('suggestion').textContent).toContain('provisioned throughput');
  });

  it('with no manage-mode gateway the page says why a pool cannot be created', async () => {
    stub();
    routes.unshift({ match: /\/gateways$/, res: { ok: true, data: { gateways: [{ ...gw, managementMode: 'observe' }] } } });
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByTestId('no-manage-gateway')).toBeTruthy());
  });
});

describe('PoolCard health', () => {
  const published = pool({ ownership: ['backend:loom-pm-x'] });

  it('an unapplied pool says health appears once it serves requests and does not call the health route', async () => {
    stub({ pools: { ok: true, data: { pools: [pool()] } } });
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByTestId('pool-card')).toBeTruthy());
    expect(screen.getByTestId('pool-health').textContent).toContain('health appears once it serves requests');
    expect(calls.some((c) => /\/health/.test(c.url))).toBe(false);
    expect(screen.getByTestId('pool-card').textContent).toContain('east (PTU)');
  });

  it('noData renders "No data" with the reason and no request counts', async () => {
    stub({ pools: { ok: true, data: { pools: [published] } } });
    routes.push({ match: /\/pools\/pool-1\/health/, res: { ok: true, data: { health: { state: 'noData', windowHours: 24, reason: 'No loom-attempt traces in the last 24 h.' }, skipped: 0, truncated: false } } });
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByText('No data')).toBeTruthy());
    const h = screen.getByTestId('pool-health').textContent ?? '';
    expect(h).toContain('No loom-attempt traces in the last 24 h.');
    expect(h).not.toContain('Healthy');
    expect(h).not.toContain('requests');
  });

  it('a degraded pool shows counts and per-member rows', async () => {
    stub({ pools: { ok: true, data: { pools: [published] } } });
    routes.push({
      match: /\/pools\/pool-1\/health/,
      res: { ok: true, data: { health: { state: 'degraded', windowHours: 24, requests: 10, attempts: 12, failedOver: 2, finalFailures: 0, unattributed: 0, byMember: [{ member: 'east.example.test', attempts: 7, throttled: 2, serverErrors: 0 }] }, skipped: 0, truncated: false } },
    });
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByText('Degraded')).toBeTruthy());
    const h = screen.getByTestId('pool-health').textContent ?? '';
    expect(h).toContain('10 requests');
    expect(h).toContain('2 failed over');
    expect(h).toContain('east.example.test: 7 attempts, 2 throttled, 0 errors');
  });

  it('a forbidden health read shows the remediation and the gateway link, not a No data badge', async () => {
    stub({ pools: { ok: true, data: { pools: [published] } } });
    routes.push({ match: /\/pools\/pool-1\/health/, res: { ok: false, code: 'forbidden', error: 'Grant it the Monitoring Reader role.' } });
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByTestId('pool-health-error')).toBeTruthy());
    expect(screen.getByTestId('pool-health-error').textContent).toContain('Monitoring Reader');
    expect(screen.queryByText('No data')).toBeNull();
    expect(screen.getByText('Open the gateway to grant it.').getAttribute('href')).toBe('/admin/api-gateway');
  });
});

describe('review and apply', () => {
  it('Review plan shows the steps, and Apply sends the plan id and the digest that was shown', async () => {
    stub({ pools: { ok: true, data: { pools: [pool()] } } });
    const plan = {
      id: 'plan-9', kind: 'publish', digest: 'abcdef0123456789abcdef', warnings: ['No member is a provisioned-throughput deployment.'],
      steps: [{ id: 'backend:b1', resourceType: 'backend', name: 'loom-pm-x-1', action: 'create' }, { id: 'api:a', resourceType: 'api', name: 'loom-pool-x', action: 'create' }],
    };
    routes.push(
      { match: /\/pools\/pool-1\/plan$/, method: 'POST', res: { ok: true, data: { plan } } },
      { match: /\/pools\/pool-1\/apply$/, method: 'POST', res: { ok: true, data: { pool: pool(), run: {} } } },
    );
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByText('Review plan')).toBeTruthy());
    fireEvent.click(screen.getByText('Review plan'));
    await waitFor(() => expect(screen.getByTestId('plan-steps')).toBeTruthy());
    expect(screen.getByTestId('plan-steps').textContent).toContain('loom-pm-x-1');
    expect(document.body.textContent).toContain('2 steps: 2 create, 0 update, 0 delete, 0 unchanged. Nothing has been written yet.');
    fireEvent.click(screen.getByText('Apply this plan'));
    await waitFor(() => expect(calls.some((c) => /\/apply$/.test(c.url))).toBe(true));
    expect(calls.find((c) => /\/apply$/.test(c.url))?.body).toEqual({ planId: 'plan-9', reviewedDigest: 'abcdef0123456789abcdef' });
    await waitFor(() => expect(document.body.textContent).toContain('Applied. The gateway now holds this pool.'));
  });

  it('a stale plan refusal is shown in the dialog and the dialog stays open', async () => {
    stub({ pools: { ok: true, data: { pools: [pool()] } } });
    routes.push(
      { match: /\/pools\/pool-1\/plan$/, method: 'POST', res: { ok: true, data: { plan: { id: 'p', kind: 'publish', digest: 'd'.repeat(20), warnings: [], steps: [{ id: 'x', resourceType: 'backend', name: 'n', action: 'create' }] } } } },
      { match: /\/pools\/pool-1\/apply$/, method: 'POST', res: { ok: false, code: 'stalePlan', error: 'The gateway changed since this plan was reviewed.' } },
    );
    render(wrap(<PoolsView />));
    await waitFor(() => expect(screen.getByText('Review plan')).toBeTruthy());
    fireEvent.click(screen.getByText('Review plan'));
    await waitFor(() => expect(screen.getByText('Apply this plan')).toBeTruthy());
    fireEvent.click(screen.getByText('Apply this plan'));
    await waitFor(() => expect(screen.getByTestId('apply-error').textContent).toContain('The gateway changed since this plan was reviewed.'));
  });
});
