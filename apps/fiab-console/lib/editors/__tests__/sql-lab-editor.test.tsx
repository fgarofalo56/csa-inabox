/**
 * N2b — SQL Lab (DuckDB) editor.
 *
 * Pins the behaviours the surface is judged on:
 *   • it renders FULLY and names the engine in both states — the DuckDB serving
 *     tier when wired, Synapse Serverless (with the Fix-it gate, never a
 *     blocked surface) when not;
 *   • Run executes through the audited BFF and the status bar prints MEASURED
 *     numbers (rows, engine ms, round-trip ms, engine name);
 *   • the FLAG0 kill switch reverts the surface to a guided notice.
 *
 * The editor chrome (ribbon / page shell / side panels) is substituted so the
 * spec exercises THIS surface rather than re-testing the shared chrome.
 */
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { renderWithProviders, installFetchMock, makeItem } from './test-helpers';

vi.mock('../item-editor-chrome', () => ({
  ItemEditorChrome: ({ main }: { main: React.ReactNode }) => <div data-testid="chrome">{main}</div>,
}));
vi.mock('@/lib/components/editor/monaco-textarea', () => ({
  MonacoTextarea: ({ value, onChange, ariaLabel }: any) => (
    <textarea aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

let flagValue = true;
vi.mock('@/lib/components/ui/use-runtime-flag', () => ({ useRuntimeFlag: () => flagValue }));

import { SqlLabEditor } from '../sql-lab-editor';

const ITEM = makeItem('sql-lab', 'SQL Lab (DuckDB)');

const CONFIGURED_CAPS = {
  ok: true,
  configured: true,
  engine: 'duckdb',
  capabilities: { version: '1.1.3', extensions: ['httpfs', 'azure', 'delta', 'iceberg'], lakeAccount: 'stloom' },
  flight: { configured: true, exposure: 'published', note: 'ok' },
};

const FALLBACK_CAPS = {
  ok: true,
  configured: false,
  engine: 'synapse-serverless',
  gate: {
    id: 'svc-loom-duckdb',
    title: 'SQL Lab serving tier (embedded DuckDB Container App)',
    remediation: 'Set LOOM_DUCKDB_URL to the internal-ingress FQDN of the loom-duckdb Container App.',
    fixItHref: '/admin/gates?gate=svc-loom-duckdb',
    missing: ['LOOM_DUCKDB_URL'],
  },
  fallback: { engine: 'synapse-serverless', note: 'SQL Lab runs every statement on Synapse Serverless.' },
  flight: { configured: false, exposure: 'not-deployed', note: 'not deployed' },
};

const DUCKDB_RESULT = {
  ok: true,
  engine: 'duckdb',
  columns: [{ name: 'product', type: 'VARCHAR' }, { name: 'revenue', type: 'BIGINT' }],
  rows: [['widget', 175], ['gadget', 250]],
  rowCount: 2,
  elapsedMs: 12,
  totalMs: 48,
  truncated: false,
  note: 'Executed on the loom-duckdb serving tier (embedded DuckDB reading your lake in place).',
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); flagValue = true; });

describe('SqlLabEditor — DuckDB tier wired', () => {
  it('badges the real engine version and the extensions it actually loaded', async () => {
    installFetchMock({ '/api/duckdb/capabilities': () => CONFIGURED_CAPS });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await waitFor(() => expect(screen.getByText('DuckDB 1.1.3')).toBeInTheDocument());
    expect(screen.getByText('httpfs · azure · delta · iceberg')).toBeInTheDocument();
  });

  it('runs through the audited BFF and prints the MEASURED status bar', async () => {
    const { calls } = installFetchMock({
      '/api/duckdb/capabilities': () => CONFIGURED_CAPS,
      '/api/duckdb/query': () => DUCKDB_RESULT,
    });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await waitFor(() => expect(screen.getByText('DuckDB 1.1.3')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() =>
      expect(screen.getByText('2 rows · 12 ms engine · 48 ms round-trip · duckdb')).toBeInTheDocument());
    // getAllByText: the engine note renders in both the status bar and the
    // results header, so uniqueness is the wrong assertion — presence is.
    expect(screen.getAllByText(/reading your lake in place/).length).toBeGreaterThan(0);

    const run = calls.find((c) => c.url.includes('/api/duckdb/query'));
    expect(run).toBeTruthy();
    expect(JSON.parse(String(run!.init!.body))).toMatchObject({ itemId: 'lab-1', maxRows: 5000 });
  });

  it('surfaces a refused statement inline instead of an empty grid', async () => {
    installFetchMock({
      '/api/duckdb/capabilities': () => CONFIGURED_CAPS,
      '/api/duckdb/query': () => ({ ok: false, error: 'DROP is a write/DDL statement. The tier is read-only.' }),
    });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await waitFor(() => expect(screen.getByText('DuckDB 1.1.3')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(screen.getByText('Query failed')).toBeInTheDocument());
    expect(screen.getByText(/write\/DDL statement/)).toBeInTheDocument();
  });
});

describe('SqlLabEditor — a user who does not write SQL', () => {
  // Breaks if the editor still shows the SQL box, or sends `sql` instead of the picked table.
  it('picks a table of a lakehouse and reads its rows', async () => {
    const { calls } = installFetchMock({
      '/api/duckdb/capabilities': () => ({ ...CONFIGURED_CAPS, freeSql: false }),
      '/api/items/by-type': () => ({ ok: true, items: [{ id: 'lh1', displayName: 'Sales', workspaceId: 'w1' }] }),
      '/api/lakehouse/tables': () => ({ ok: true, tables: [
        { name: 'orders', adlsPath: 'gold/lh/Sales/Tables/orders', format: 'delta' },
        { name: 'raw', adlsPath: 'gold/lh/Sales/Tables/raw', format: 'parquet' },
        { name: 'ice', adlsPath: 'gold/lh/Sales/Tables/ice', format: 'iceberg' },
        { name: 'odd', adlsPath: 'gold/lh/Sales/Tables/odd', format: 'unknown' },
      ] }),
      '/api/duckdb/query': () => DUCKDB_RESULT,
    });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Lakehouse' })).toBeEnabled());
    expect(screen.queryByLabelText('SQL Lab query editor')).toBeNull();
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();
    fireEvent.click(screen.getByRole('combobox', { name: 'Lakehouse' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Sales' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Table' })).toBeEnabled());
    fireEvent.click(screen.getByRole('combobox', { name: 'Table' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['orders', 'raw', 'ice']);
    fireEvent.click(screen.getByRole('option', { name: 'raw' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() => expect(screen.getByText('2 rows · 12 ms engine · 48 ms round-trip · duckdb')).toBeInTheDocument());
    const body = JSON.parse(String(calls.find((c) => c.url.includes('/api/duckdb/query'))!.init!.body));
    expect(body.source).toMatchObject({ container: 'gold', path: 'lh/Sales/Tables/raw/*.parquet', format: 'parquet' });
    expect(body).not.toHaveProperty('sql');
  });

  it('picks a table of an external catalog on the Trino engine', async () => {
    const { calls } = installFetchMock({
      '/api/duckdb/capabilities': () => ({ ...CONFIGURED_CAPS, freeSql: false }),
      '/api/items/by-type': () => ({ ok: true, items: [] }),
      '/api/sql/trino': (url: string) => (url.includes('catalog=')
        ? { ok: true, tables: [{ schema: 'public', table: 'leads' }] } : { ok: true, freeSql: false, catalogs: ['sales'] }),
    });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await screen.findByRole('combobox', { name: 'Lakehouse' });
    fireEvent.click(screen.getByRole('combobox', { name: 'SQL Lab engine' }));
    fireEvent.click(await screen.findByRole('option', { name: /Trino/ }));
    expect(screen.queryByLabelText('SQL Lab query editor')).toBeNull();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Catalog' })).toBeEnabled());
    fireEvent.click(screen.getByRole('combobox', { name: 'Catalog' }));
    fireEvent.click(await screen.findByRole('option', { name: 'sales' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Table' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();
    fireEvent.click(screen.getByRole('combobox', { name: 'Table' }));
    fireEvent.click(await screen.findByRole('option', { name: 'public.leads' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const sent = calls.find((c) => c.init?.method === 'POST')!;
    expect(sent.url).toContain('/api/sql/trino');
    const body = JSON.parse(String(sent.init!.body));
    expect(body.table).toEqual({ catalog: 'sales', schema: 'public', table: 'leads' });
    expect(body).not.toHaveProperty('sql');
  });
});

describe('SqlLabEditor — tier not deployed (honest fallback)', () => {
  it('renders the full surface, names Synapse Serverless, and offers the Fix-it gate', async () => {
    installFetchMock({ '/api/duckdb/capabilities': () => FALLBACK_CAPS });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await waitFor(() => expect(screen.getByText('Synapse Serverless')).toBeInTheDocument());
    // The query surface is present, not gated away.
    expect(screen.getByRole('button', { name: 'Run' })).toBeInTheDocument();
    expect(screen.getByLabelText('SQL Lab query editor')).toBeInTheDocument();
    // And all three tiers remain reachable.
    expect(screen.getByRole('tab', { name: /Local analysis/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Connect/ })).toBeInTheDocument();
  });

  it('explains in the Local analysis tab why there is no Arrow to slice yet', async () => {
    installFetchMock({ '/api/duckdb/capabilities': () => FALLBACK_CAPS });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await waitFor(() => expect(screen.getByText('Synapse Serverless')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: /Local analysis/ }));

    await waitFor(() =>
      expect(screen.getByText(/no Arrow payload to analyze in the browser yet/)).toBeInTheDocument());
    // Honest, not red, and the server path is unaffected.
    expect(screen.getByText(/Your query still runs/)).toBeInTheDocument();
  });
});

describe('SqlLabEditor — cold-start retry (#3571, deploy-integrity.md R6)', () => {
  it('retries the capabilities probe ONCE on a first-request timeout and badges the real engine once warm', async () => {
    // Kill power: removing `retryOnTimeoutOnce`/`onTimeoutRetry` from
    // `fetchCapabilities` leaves the first attempt's abort unretried — this
    // test would time out waiting for 'DuckDB 1.1.3' and `calls` would stay 1.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let calls = 0;
    vi.spyOn(global, 'fetch').mockImplementation(async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.toString?.() ?? input);
      if (!url.includes('/api/duckdb/capabilities')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }) as any;
      }
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('signal is aborted without reason');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }
      return new Response(JSON.stringify(CONFIGURED_CAPS), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }) as any;
    });

    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);
    await vi.advanceTimersByTimeAsync(60_000);

    await waitFor(() => expect(screen.getByText('DuckDB 1.1.3')).toBeInTheDocument());
    expect(calls).toBe(2);

    vi.useRealTimers();
  });

  it('states the real cause (scale-to-zero cold start) and not the generic cross-subscription copy', async () => {
    // Kill power: a call site that dropped its own `timeoutHint` would fail
    // the "scale-to-zero" assertion; a literal copy-paste of the RisingWave
    // hint would fail the "not match" assertion instead.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(global, 'fetch').mockImplementation(async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.toString?.() ?? input);
      if (!url.includes('/api/duckdb/capabilities')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }) as any;
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const e = new Error('signal is aborted without reason');
          e.name = 'AbortError';
          reject(e);
        });
      });
    });

    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);
    await vi.advanceTimersByTimeAsync(60_000); // first attempt times out, retry fires
    await vi.advanceTimersByTimeAsync(60_000); // retry ALSO times out, surfaces to the editor

    await waitFor(() =>
      expect(screen.getByText('Could not read the engine capabilities')).toBeInTheDocument());
    expect(screen.getByText(/scale-to-zero/)).toBeInTheDocument();
    expect(screen.queryByText(/heavier across multiple subscriptions/)).not.toBeInTheDocument();
    expect(screen.queryByText(/RisingWave|streaming-engine/)).not.toBeInTheDocument();

    vi.useRealTimers();
  });
});

describe('SqlLabEditor — FLAG0 kill switch', () => {
  it('reverts to a guided notice that says the backend is untouched', async () => {
    flagValue = false;
    installFetchMock({ '/api/duckdb/capabilities': () => CONFIGURED_CAPS });
    renderWithProviders(<SqlLabEditor item={ITEM} id="lab-1" />);

    await waitFor(() =>
      expect(screen.getByText('SQL Lab is turned off for this deployment')).toBeInTheDocument());
    expect(screen.getByText(/Runtime flags/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
  });
});
