import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

const h = vi.hoisted(() => ({ clientFetch: vi.fn() }));
vi.mock('@/lib/client-fetch', () => ({ clientFetch: h.clientFetch }));

import { AdxConnectNotice } from '../adx-connect-notice';

const reply = (body: unknown) => ({ status: 200, json: async () => body });
const show = (props: Partial<Parameters<typeof AdxConnectNotice>[0]> = {}) => render(
  <FluentProvider theme={webLightTheme}>
    <AdxConnectNotice itemType="activator" itemId="i1" cluster="c1" database="Sales" ask="open this rule and connect it" {...props} />
  </FluentProvider>,
);

beforeEach(() => { h.clientFetch.mockReset(); });
afterEach(cleanup);

describe('AdxConnectNotice', () => {
  // Breaks if the button is offered to everyone, or the step to take is dropped.
  it('tells an editor who can connect it, without a button', async () => {
    h.clientFetch.mockResolvedValue(reply({ ok: true, allowed: false, canConnect: false }));
    show();
    expect(await screen.findByText(/Ask a tenant admin to open this rule and connect it\./)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(h.clientFetch.mock.calls[0][0]).toBe('/api/items/activator/i1/adx-connection?cluster=c1&database=Sales');
  });

  it('lets a tenant admin connect it, then goes away', async () => {
    const onConnected = vi.fn();
    h.clientFetch
      .mockResolvedValueOnce(reply({ ok: true, allowed: false, canConnect: true }))
      .mockResolvedValueOnce(reply({ ok: true }));
    show({ onConnected });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Sales' }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(JSON.parse(h.clientFetch.mock.calls[1][1].body)).toEqual({ cluster: 'c1', database: 'Sales' });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows why a connect was refused', async () => {
    h.clientFetch
      .mockResolvedValueOnce(reply({ ok: true, allowed: false, canConnect: true }))
      .mockResolvedValueOnce(reply({ ok: false, error: 'Not a cluster Loom lists.' }));
    show();
    fireEvent.click(await screen.findByRole('button'));
    expect(await screen.findByText('Not a cluster Loom lists.')).toBeTruthy();
  });

  it('shows nothing for a connected database', async () => {
    h.clientFetch.mockResolvedValue(reply({ ok: true, allowed: true, canConnect: true }));
    show();
    await waitFor(() => expect(h.clientFetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button')).toBeNull();
  });
});
