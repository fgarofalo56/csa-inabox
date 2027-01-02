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
    const reply = replies[url] as { __status?: number } | undefined;
    return { ok: true, status: reply?.__status ?? 200, json: async () => reply ?? { ok: false, error: `unstubbed ${url}` } };
  },
}));
vi.mock('@/lib/components/admin-shell', () => ({ AdminShell: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock('@/lib/components/connections/connection-builder', () => ({ ConnectionBuilder: (p: { preferredAuthMethod?: string }) => <div><span>builder</span><span data-testid="preferred">{p.preferredAuthMethod}</span></div> }));
vi.mock('@/lib/api/workspaces', () => ({ listWorkspaces: async () => [], createItem: vi.fn(), updateItem: vi.fn() }));

import MigratePage from '../page';
import { inAppHref } from '../in-app-href';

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
    // Red if the Assess flow does not ask for the key pair its reader needs.
    expect(screen.getByTestId('preferred').textContent).toBe('key-pair');
  });

  it('does not preselect the only connection when it cannot assess, and marks it in the list', async () => {
    open([conn('pw', 'Password one', 'sql-password')]);
    await screen.findByText(/None of your Snowflake connections signs in with a key pair/);
    // Red if it is preselected: the warning is on the page at first open.
    expect(screen.queryByText('This connection cannot be used to assess')).toBeNull();
    expect(assessButton().disabled).toBe(true);
    await pick('Password one (cannot assess: sign-in method)');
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

  it('does preselect the only connection when it can assess', async () => {
    open([conn('only', 'Only')]);
    await waitFor(() => expect(assessButton().disabled).toBe(false));
  });

  it('counts only objects with SQL to convert in the verdict totals', async () => {
    const tables = assessInventory({
      sourceType: 'snowflake',
      objects: [
        { kind: 'relational-table', name: 'ORDERS' },
        { kind: 'relational-table', name: 'LINES' },
      ],
    });
    expect(tables.verdictTotals['needs-review']).toBe(2);
    replies['/api/migrate/assess'] = { ok: true, report: tables };
    open([conn('only', 'Only')]);
    await waitFor(() => expect(assessButton().disabled).toBe(false));
    fireEvent.click(assessButton());
    const totals = await screen.findByTestId('verdict-totals');
    // Red if tables are counted: "needs-review: 2".
    expect(within(totals).getByText('needs-review: 0')).toBeTruthy();
    expect(within(totals).getByText(/cover the 0 objects here with SQL to convert/)).toBeTruthy();
  });

  it('copies through another connection only after a confirmation naming both', async () => {
    replies['/api/migrate/assess'] = { ok: true, report: REPORT };
    replies['/api/migrate/copy'] = { ok: false, error: 'stop here' };
    open([conn('first', 'First'), conn('second', 'Second')]);
    await pick('First');
    fireEvent.click(assessButton());
    await screen.findByTestId('verdict-totals');
    fireEvent.click(screen.getByRole('tab', { name: 'Copy in' }));
    await pick('Second');
    const start = () => screen.getByRole('button', { name: 'Start copy-in' }) as HTMLButtonElement;
    // Red if the mismatch is only a caption.
    expect(start().disabled).toBe(true);
    fireEvent.click(start());
    expect(bodyOf('/api/migrate/copy')).toBeUndefined();
    const box = screen.getByRole('checkbox', { name: 'Copy through "Second" a plan that was read with "First"' });
    fireEvent.click(box);
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    await waitFor(() => expect(bodyOf('/api/migrate/copy')?.connectionId).toBe('second'));
  });

  it.each(['javascript:alert(1)', '//evil.example/x', '/\\evil.example', '/\t/evil.example', 'https://evil.example', '/.//evil.example', '/%2e//evil.example', '/a/..//evil.example'])(
    'replaces the link target %j with the default', (href) => {
      expect(inAppHref(href, '/fallback')).toBe('/fallback');
    },
  );

  it('keeps an in-app path', () => {
    expect(inAppHref('/connections', '/fallback')).toBe('/connections');
  });

  it.each(['javascript:alert(1)', '//evil.example/x'])('does not render %s from a response as a link', async (href) => {
    const safe = '/admin/gates?gate=svc-loom-migrate';
    const links = () => screen.getAllByRole('link').map((a) => a.getAttribute('href'));
    replies['/api/migrate/assess'] = { __status: 503, gate: { title: 't', remediation: 'assess gate', fixItHref: href } };
    open([conn('only', 'Only')]);
    await waitFor(() => expect(assessButton().disabled).toBe(false));
    fireEvent.click(assessButton());
    await screen.findByText('assess gate', { exact: false });
    expect(links()).toContain(safe);
    expect(links()).not.toContain(href);

    replies['/api/migrate/assess'] = { ok: true, report: REPORT };
    replies['/api/migrate/copy'] = { ok: false, gated: true, gate: { remediation: 'copy gate', missing: [], fixItHref: href } };
    fireEvent.click(assessButton());
    await screen.findByTestId('verdict-totals');
    fireEvent.click(screen.getByRole('tab', { name: 'Copy in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start copy-in' }));
    await screen.findByText('copy gate', { exact: false });
    expect(links()).toContain(safe);
    expect(links()).not.toContain(href);
  });

  // Breaks if Copy in says "assess first" after an assessment that failed.
  it('says on Copy in that the assessment failed, not that none was run', async () => {
    replies['/api/migrate/assess'] = { ok: false, error: 'The reader timed out.', __status: 502 };
    open([conn('k1', 'Key one')]);
    await waitFor(() => expect(assessButton().disabled).toBe(false));
    fireEvent.click(assessButton());
    await screen.findByText('Assessment failed');
    fireEvent.click(screen.getByRole('tab', { name: /Copy in/ }));
    expect(await screen.findByText(/The reader timed out\./)).toBeTruthy();
    expect(screen.queryByText('Assess a source estate first')).toBeNull();
    expect(screen.getByRole('button', { name: 'Go to Assess' })).toBeTruthy();
  });

  it('asks for an assessment on Copy in when none was run', async () => {
    open([conn('k1', 'Key one')]);
    fireEvent.click(screen.getByRole('tab', { name: /Copy in/ }));
    expect(await screen.findByText('Assess a source estate first')).toBeTruthy();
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
