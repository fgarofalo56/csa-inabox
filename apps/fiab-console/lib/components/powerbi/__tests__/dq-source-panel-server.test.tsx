/**
 * DirectQuery source panel - the SERVER the request carries (#5614 review).
 *
 * The server field is a discovery picker for every source type (blank = the
 * platform-bound server). What it shows is exactly what is sent: switching the
 * source type clears it, a saved custom Synapse server is shown and sent, and a
 * blank Synapse server sends none. AzureBackedField is replaced by a probe that
 * exposes its `value` and lets the test pick a value; its discovery/failure
 * behaviour lives in azure-resource-picker.tsx.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

const calls = vi.hoisted(() => ({ gets: [] as string[], puts: [] as any[], config: null as any }));
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: any) => {
    if (init?.method === 'PUT') {
      calls.puts.push(JSON.parse(init.body));
      return { text: async () => JSON.stringify({ ok: true, executionMs: 1 }) };
    }
    calls.gets.push(url);
    return { text: async () => JSON.stringify(calls.config ? { ok: true, config: calls.config } : { ok: false }) };
  },
}));
vi.mock('@/lib/components/azure/azure-backed-field', () => ({
  AzureBackedField: (p: { kind: string; value: string; onChange: (v: string | null) => void }) => (
    <div>
      <input data-testid="server" data-kind={p.kind} value={p.value} readOnly />
      <button onClick={() => p.onChange('picked.sql.windows.net')}>pick-server</button>
    </div>
  ),
}));
vi.mock('@/lib/components/azure/keyvault-secret-picker', () => ({ KeyVaultSecretPicker: () => null }));

import { DqSourcePanel } from '../dq-source-panel';

function mount() {
  return render(
    <FluentProvider theme={webLightTheme}>
      <DqSourcePanel datasetId="ds1" itemId="sm1" workspaceId="ws-1" />
    </FluentProvider>,
  );
}
const lastPut = () => calls.puts[calls.puts.length - 1];

beforeEach(() => { calls.gets = []; calls.puts = []; calls.config = null; });
afterEach(cleanup);

describe('DirectQuery panel - the server field and the request agree', () => {
  it('switching Azure SQL -> Synapse clears the server: the next request carries none', async () => {
    calls.config = { sourceType: 'azure-sql', server: 'sqlsrv.database.windows.net', database: 'd', tables: [] };
    mount();
    await waitFor(() => expect((screen.getByTestId('server') as HTMLInputElement).value).toBe('sqlsrv.database.windows.net'));
    fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'synapse-serverless' } });
    expect((screen.getByTestId('server') as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }));
    await waitFor(() => expect(calls.puts.length).toBe(1));
    // Breaks if the source-type change leaves the Azure SQL FQDN in state: body.server would be it.
    expect('server' in lastPut()).toBe(false);
    expect(lastPut().sourceType).toBe('synapse-serverless');
  });

  it('a saved custom Synapse server is shown in the field and sent', async () => {
    calls.config = { sourceType: 'synapse-serverless', server: 'other-ondemand.sql.azuresynapse.net', database: 'master', tables: [] };
    mount();
    await waitFor(() => expect((screen.getByTestId('server') as HTMLInputElement).value).toBe('other-ondemand.sql.azuresynapse.net'));
    // Synapse uses the SQL-host discovery kind (Azure SQL + both Synapse endpoints).
    expect(screen.getByTestId('server').getAttribute('data-kind')).toBe('sql-host');
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }));
    await waitFor(() => expect(calls.puts.length).toBe(1));
    // Breaks on a badge-only Synapse branch: the value would be sent but never shown / editable.
    expect(lastPut().server).toBe('other-ondemand.sql.azuresynapse.net');
  });

  it('Synapse with a blank server sends no server (platform-bound)', async () => {
    mount();
    await waitFor(() => expect(calls.gets.length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }));
    await waitFor(() => expect(calls.puts.length).toBe(1));
    expect('server' in lastPut()).toBe(false);
    expect(lastPut().sourceType).toBe('synapse-serverless');
  });

  it('a server picked on Synapse is what the request carries', async () => {
    mount();
    await waitFor(() => expect(calls.gets.length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'pick-server' }));
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }));
    await waitFor(() => expect(calls.puts.length).toBe(1));
    expect(lastPut().server).toBe('picked.sql.windows.net');
  });
});
