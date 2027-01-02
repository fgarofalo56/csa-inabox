/**
 * /admin/migrate with a saved Snowflake connection.
 *
 * Breaking values:
 *  - no connection: the guided empty state, no alert, no account URL or token field.
 *  - the SECOND of two connections is picked; a hard-coded or first-item id fails the body assertions.
 *  - a password connection disables Assess before it is pressed.
 *  - a condition's message is absent until its row is opened, then present as text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { ReactNode } from 'react';
import { assessInventory } from '@/lib/migrate/assessment';
import { translateBatch } from '@/lib/migrate/translate';

const calls: Array<{ url: string; method: string; body?: any }> = [];
const replies: Record<string, unknown> = {};
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : undefined });
    return { ok: true, status: 200, json: async () => replies[url] ?? { ok: false, error: `unstubbed ${url}` } };
  },
}));
vi.mock('@/lib/components/admin-shell', () => ({ AdminShell: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock('@/lib/components/connections/connection-builder', () => ({ ConnectionBuilder: () => <div>builder</div> }));
vi.mock('@/lib/api/workspaces', () => ({ listWorkspaces: async () => [], createItem: vi.fn(), updateItem: vi.fn() }));

import MigratePage from '../page';

const conn = (id: string, name: string, authMethod = 'key-pair') =>
  ({ id, name, type: 'snowflake', authMethod, hasSecret: true, database: 'SALES' });

const GROUPED = 'SELECT country, COUNT(*) AS n FROM t GROUP BY country';
const REPORT = assessInventory({
  sourceType: 'snowflake',
  objects: [
    { kind: 'sql-view', name: 'GROUPED', meta: { ddl: GROUPED } },
    { kind: 'sql-view', name: 'HIDDEN', meta: { ddlMissing: 'It is a secure view.' } },
    { kind: 'relational-table', name: 'ORDERS', schema: 'S', database: 'SALES' },
  ],
});
const CONDITION = REPORT.objects[0].conditions![0].message;

const open = (connections: unknown[]) => {
  replies['/api/connections'] = { ok: true, connections };
  render(<FluentProvider theme={webLightTheme}><MigratePage /></FluentProvider>);
};
const assessButton = () => screen.getByRole('button', { name: 'Assess' }) as HTMLButtonElement;
const pick = async (name: string) => {
  fireEvent.click(await screen.findByRole('combobox', { name: 'Snowflake connection' }));
  fireEvent.click(await screen.findByRole('option', { name }));
};
const bodyOf = (url: string) => calls.find((c) => c.url === url && c.method === 'POST')?.body;

afterEach(() => {
  cleanup();
  calls.length = 0;
  for (const k of Object.keys(replies)) delete replies[k];
});

describe('/admin/migrate', () => {
  it('with no Snowflake connection, guides to creating one, with no alert and no URL or token', async () => {
    open([]);
    await screen.findByText('No Snowflake connection yet');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Account URL')).toBeNull();
    expect(screen.queryByText(/Access token/)).toBeNull();
    expect(assessButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Create a Snowflake connection' }));
    expect(screen.getByText('builder')).toBeTruthy();
  });

  it('says a password connection cannot assess, before Assess is pressed', async () => {
    open([conn('pw', 'Password one', 'sql-password')]);
    await screen.findByText(/signs in with a password\. Assess cannot use it/);
    expect(assessButton().disabled).toBe(true);
  });

  it('carries the picked connection to both requests and shows conditions in the report', async () => {
    replies['/api/migrate/assess'] = { ok: true, report: REPORT };
    replies['/api/migrate/copy'] = {
      ok: false, gated: true, gate: { remediation: 'stop here', missing: [], fixItHref: '/connections' },
    };
    open([conn('first', 'First'), conn('second', 'Second')]);
    await pick('Second');
    fireEvent.click(assessButton());
    const n = REPORT.objects[0].conditions!.length;
    await screen.findByText(`auto-convertible, ${n} condition${n === 1 ? '' : 's'}`);
    expect(bodyOf('/api/migrate/assess')).toEqual({ sourceType: 'snowflake', connectionId: 'second' });

    // The conditional result is not labelled as simply safe.
    expect(screen.queryByText('auto-convertible')).toBeNull();
    expect(screen.getByText('Loom could not read the definition')).toBeTruthy();
    expect(screen.queryByText(CONDITION)).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Show details for GROUPED' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    const details = screen.getByRole('region', { name: 'Details for GROUPED' });
    expect(within(details).getByText(CONDITION)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Copy in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start copy-in' }));
    await waitFor(() => expect(bodyOf('/api/migrate/copy')).toBeTruthy());
    expect(bodyOf('/api/migrate/copy').connectionId).toBe('second');
    await screen.findByText('stop here', { exact: false });
  });

  it('shows conditions on the Translate tab', async () => {
    const result = translateBatch([{ kind: 'sql-view', name: 'v', sql: GROUPED }]);
    replies['/api/migrate/translate'] = { ok: true, result };
    open([]);
    fireEvent.click(screen.getByRole('tab', { name: 'Translate' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Source SQL/ }), { target: { value: GROUPED } });
    fireEvent.click(screen.getByRole('button', { name: 'Translate' }));
    const conditions = result.artifacts[0].conditions!;
    await screen.findByText(conditions[0].message);
    expect(screen.getByText(`supported, ${conditions.length} condition${conditions.length === 1 ? '' : 's'}`)).toBeTruthy();
    expect(screen.queryByText('supported')).toBeNull();
  });
});
