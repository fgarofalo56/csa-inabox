import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

const h = vi.hoisted(() => ({ clientFetch: vi.fn() }));
vi.mock('@/lib/client-fetch', () => ({ clientFetch: h.clientFetch }));

import { SqlConnectNotice } from '../sql-connect-notice';

const reply = (body: unknown) => ({ status: 200, json: async () => body });
const show = (props: Partial<Parameters<typeof SqlConnectNotice>[0]> = {}) => render(
  <FluentProvider theme={webLightTheme}>
    <SqlConnectNotice itemType="mirrored-database" itemId="i1" server="srv" database="app" {...props} />
  </FluentProvider>,
);

beforeEach(() => { h.clientFetch.mockReset(); });
afterEach(cleanup);

describe('SqlConnectNotice', () => {
  // Breaks if the server's message is dropped, or the button is offered to everyone.
  it('tells an editor why, and who can fix it, without a button', async () => {
    h.clientFetch.mockResolvedValue(reply({ ok: true, allowed: false, canConnect: false, message: 'Needs an admin.' }));
    show();
    expect(await screen.findByText(/Needs an admin\. Ask a tenant admin to connect srv \/ app\./)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(h.clientFetch.mock.calls[0][0]).toBe('/api/items/mirrored-database/i1/sql-connection?server=srv&database=app');
  });

  it('lets a tenant admin connect, then goes away and tells the editor', async () => {
    const onConnected = vi.fn();
    h.clientFetch
      .mockResolvedValueOnce(reply({ ok: true, allowed: false, canConnect: true, message: 'm' }))
      .mockResolvedValueOnce(reply({ ok: true }));
    show({ onConnected });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect srv / app' }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(JSON.parse(h.clientFetch.mock.calls[1][1].body)).toEqual({ server: 'srv', database: 'app' });
    expect(screen.queryByRole('button')).toBeNull();
  });

  // Breaks if the family is lost on either request, or a database is named for a whole server.
  it('connects a PostgreSQL server as a whole', async () => {
    h.clientFetch
      .mockResolvedValueOnce(reply({ ok: true, allowed: false, canConnect: true, message: 'm' }))
      .mockResolvedValueOnce(reply({ ok: true }));
    show({ family: 'postgres' });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect srv' }));
    await waitFor(() => expect(h.clientFetch).toHaveBeenCalledTimes(2));
    expect(h.clientFetch.mock.calls[0][0]).toContain('family=postgres');
    expect(JSON.parse(h.clientFetch.mock.calls[1][1].body)).toMatchObject({ server: 'srv', family: 'postgres' });
  });

  it('shows the reason a connect was refused', async () => {
    h.clientFetch
      .mockResolvedValueOnce(reply({ ok: true, allowed: false, canConnect: true, message: 'm' }))
      .mockResolvedValueOnce(reply({ ok: false, error: 'forbidden', reason: 'Not a server Loom manages.' }));
    show();
    fireEvent.click(await screen.findByRole('button'));
    expect(await screen.findByText('Not a server Loom manages.')).toBeTruthy();
  });

  it('asks nothing for an unsaved item, and shows nothing for an allowed target', async () => {
    show({ itemId: 'new' });
    expect(h.clientFetch).not.toHaveBeenCalled();
    cleanup();
    h.clientFetch.mockResolvedValue(reply({ ok: true, allowed: true, canConnect: true }));
    show();
    await waitFor(() => expect(h.clientFetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button')).toBeNull();
  });
});
