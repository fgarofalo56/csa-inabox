/**
 * #4389 — the Get data wizard's "Target table" is a Combobox over the live
 * /api/adx/tables list, and a name the list does not carry can still be typed.
 *
 * Value that breaks each assertion:
 *  - a bare <Input> renders no role=combobox element and no offered options, so
 *    the "offers the discovered tables" test fails (findByText 'Alerts' times out);
 *  - a closed list (typed text not lifted to wizSource) leaves wizSource '' and
 *    the submit is refused with "Target table required", so the "undiscovered
 *    name" test never sees an .ingest command for BrandNewTable.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { KqlDatabaseEditor } from '../phase3-editors';
import { makeItem, installFetchMock, renderWithProviders } from './test-helpers';

const ID = 'kqldb-fixture';

describe('KQL ingest wizard — Target table picker (#4389)', () => {
  let calls: Array<{ url: string; init?: RequestInit }>;

  beforeEach(() => {
    const m = installFetchMock({
      [`/api/items/kql-database/${ID}/query`]: () => ({
        ok: true, database: 'loomdb-default', mode: 'command', columns: [], rows: [], rowCount: 0, executionMs: 1,
      }),
      [`/api/items/kql-database/${ID}/schema-graph`]: () => ({ ok: true, nodes: [], edges: [], counts: {} }),
      [`/api/items/kql-database/${ID}`]: () => ({
        ok: true,
        cluster: 'https://adx.example.invalid',
        database: 'loomdb-default',
        details: {},
        tables: [{ name: 'Events' }, { name: 'Alerts' }],
        tableCount: 2,
      }),
      '/api/adx/tables': () => ({ ok: true, tables: [{ name: 'Events', totalRowCount: 12 }, { name: 'Alerts', totalRowCount: 3 }] }),
      '/api/adx/functions': () => ({ ok: true, functions: [] }),
      '/api/adx/materialized-views': () => ({ ok: true, materializedViews: [] }),
      '/api/adx/ingestion-mappings': () => ({ ok: true, mappings: [] }),
      '/api/adx/overview': () => ({ ok: true, schema: null, continuousExports: [] }),
    });
    calls = m.calls;
  });

  afterEach(() => cleanup());

  async function openIngest() {
    renderWithProviders(<KqlDatabaseEditor item={makeItem('kql-database', 'KQL Database')} id={ID} />);
    await waitFor(() => expect(screen.getByText('Events')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Get data', { selector: 'button' }));
    expect(await screen.findByText(/Get data — ingest a file/)).toBeInTheDocument();
    // getByLabelText rather than getByRole: role queries drop nodes
    // inside the Fluent Dialog portal under jsdom (see kql-database.test.tsx).
    return screen.getByLabelText('Target table');
  }

  it('renders a combobox (not a bare text input) that offers the discovered tables', async () => {
    const box = await openIngest();
    expect(box.getAttribute('role')).toBe('combobox');
    fireEvent.click(box);
    await waitFor(() => {
      const offered = Array.from(document.querySelectorAll('[role="option"]')).map((o) => o.textContent);
      expect(offered).toEqual(['Events', 'Alerts']);
    });
    expect(calls.some((c) => c.url.includes('/api/adx/tables'))).toBe(true);
  });

  it('submits a table name the list does not carry', async () => {
    const box = await openIngest();
    fireEvent.change(box, { target: { value: 'BrandNewTable' } });
    const content = 'a,b\n1,2\n';
    const file = new File([content], 'x.csv', { type: 'text/csv' });
    if (typeof (file as any).text !== 'function') Object.defineProperty(file, 'text', { value: async () => content });
    fireEvent.change(screen.getByLabelText('File to ingest'), { target: { files: [file] } });
    fireEvent.click(screen.getByText(/^Create$/, { selector: 'button' }));
    await waitFor(() => {
      const post = calls.find((c) =>
        c.url.includes(`/api/items/kql-database/${ID}/query`) && c.init?.method === 'POST' &&
        String(c.init?.body).includes('BrandNewTable'));
      expect(post).toBeTruthy();
      expect(JSON.parse(String(post!.init!.body)).kql as string).toContain('.ingest inline into table ["BrandNewTable"]');
    });
  });
});
