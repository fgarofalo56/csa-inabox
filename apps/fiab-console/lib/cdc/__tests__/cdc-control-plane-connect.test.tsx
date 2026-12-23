/** The CDC page offers the same connect notice as a mirror when Start is refused. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

const h = vi.hoisted(() => ({ calls: [] as Array<[string, any]>, gate: null as any }));
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: any) => {
    h.calls.push([url, init]);
    const body = () => {
      if (url.includes('/loom/workspaces')) return { ok: true, workspaces: [{ id: 'w1', name: 'W' }] };
      if (url.includes('/sql-connection')) return { ok: true, allowed: false, canConnect: true, message: 'Needs an admin.' };
      if (url.includes('/state')) return { ok: true, gate: h.gate, status: {} };
      return { ok: true, connectors: [{ id: 'c1', displayName: 'Orders', name: 'Orders', kind: 'postgres', server: 'pg.example', database: 'app', health: {} }] };
    };
    return { ok: true, status: 200, json: async () => body() };
  },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/cdc',
}));

import * as page from '../cdc-control-plane';

const Pane = Object.values(page).find((v) => typeof v === 'function') as any;
afterEach(() => { cleanup(); h.calls.length = 0; });

describe('Start on a PostgreSQL connector', () => {
  // Breaks if the notice is not shown, or the refused server or its family is not passed on.
  it('offers to connect the refused server, then goes away', async () => {
    h.gate = { code: 'admin_only', message: 'Not connected.', sqlTarget: { server: 'pg.example', database: 'app', family: 'postgres' } };
    render(<FluentProvider theme={webLightTheme}><Pane /></FluentProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Connect pg.example' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Connect pg.example' })).toBeNull());
    expect(screen.getByText(/Select Start to run the connector/)).toBeTruthy();
    const [url, init] = h.calls.filter(([u]) => u.includes('/sql-connection')).at(-1)!;
    expect(url).toBe('/api/items/cdc-connector/c1/sql-connection');
    expect(JSON.parse(init.body)).toEqual({ server: 'pg.example', database: 'app', family: 'postgres' });
  });

  it('offers nothing for another reason', async () => {
    h.gate = { code: 'server_lookup_failed', message: 'Azure did not answer.', sqlTarget: { server: 'pg.example', database: 'app', family: 'postgres' } };
    render(<FluentProvider theme={webLightTheme}><Pane /></FluentProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(await screen.findByText(/Azure did not answer/)).toBeTruthy();
    expect(h.calls.some(([u]) => u.includes('/sql-connection'))).toBe(false);
  });
});
