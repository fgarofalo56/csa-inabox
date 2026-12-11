/**
 * #5614 — the eventstream editor PICKS the lakehouse-sink storage account and
 * the opt-in Fabric publish workspace; it never asks the user to type them
 * (no-freeform-config; auto-bind-by-default.md §5).
 *
 * WHAT MAKES THESE FAIL (assertion-design.md):
 *   • Reverting the storage account to `<Input placeholder="(or LOOM_ADLS_ACCOUNT)">`
 *     removes the `abf-storage` picker stub (positive query fails) and puts a
 *     text input with that placeholder back (null query fails).
 *   • Dropping the `storageAccount` patch, or patching another key, fails the
 *     onPatch assertion after the stub "picks" an account.
 *   • Reverting the Fabric workspace to `<Input placeholder="0000…">` removes the
 *     combobox, so the option list never appears and onChange is never called.
 *   • Swallowing a discovery failure (no MessageBar) fails the error-text query.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

const fetchMock = vi.fn();
vi.mock('@/lib/client-fetch', () => ({ clientFetch: (...a: any[]) => fetchMock(...a) }));
// The picker's own discovery is covered by azure-backed-field.test.tsx; here only
// WHICH kind the sink asks for and how its pick is stored matter.
vi.mock('@/lib/components/azure/azure-backed-field', () => ({
  AzureBackedField: (p: { kind: string; value?: string; onChange: (v: string | null) => void }) => (
    <button type="button" data-testid={`abf-${p.kind}`} data-value={p.value || ''} onClick={() => p.onChange('salakepicked')} />
  ),
}));

import { LakehouseSinkFields, FabricWorkspaceDropdown } from '../eventstream-editor';

function jsonRes(body: unknown, status = 200) { return { status, json: async () => body } as any; }
function wrap(ui: React.ReactElement) { return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>); }

afterEach(cleanup);
beforeEach(() => { fetchMock.mockReset(); });

describe('LakehouseSinkFields — storage account is a picker (#5614)', () => {
  it('renders the storage-account picker, not a free-text input, and stores the pick as storageAccount', () => {
    const onPatch = vi.fn();
    const { container } = wrap(<LakehouseSinkFields sink={{ storageAccount: 'saexisting', container: 'bronze' }} onPatch={onPatch} />);
    const picker = screen.getByTestId('abf-storage');
    expect(picker.getAttribute('data-value')).toBe('saexisting');
    expect(container.querySelector('input[placeholder*="LOOM_ADLS_ACCOUNT"]')).toBeNull();
    fireEvent.click(picker);
    expect(onPatch).toHaveBeenCalledWith({ storageAccount: 'salakepicked' });
  });
});

describe('FabricWorkspaceDropdown — opt-in publish target is a picker (#5614)', () => {
  it('lists /api/fabric/workspaces and returns the picked workspace id', async () => {
    fetchMock.mockImplementation(async (url: string) => (String(url) === '/api/fabric/workspaces'
      ? jsonRes({ ok: true, workspaces: [{ id: 'ws-a', name: 'Sales' }, { id: 'ws-b', name: 'Ops' }] })
      : jsonRes({ ok: false, error: `unexpected ${url}` }, 404)));
    const onChange = vi.fn();
    const { container } = wrap(<FabricWorkspaceDropdown value="" onChange={onChange} />);
    const combo = await waitFor(() => screen.getByRole('combobox', { name: /Fabric workspace/i }));
    expect(container.querySelector('input[placeholder*="0000"]')).toBeNull();
    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole('option', { name: 'Ops' }));
    expect(onChange).toHaveBeenCalledWith('ws-b');
  });

  it('surfaces a discovery failure with the route hint instead of a GUID box', async () => {
    fetchMock.mockResolvedValue(jsonRes({ ok: false, error: 'Fabric API 403', hint: 'Enable service principals for Fabric APIs' }, 403));
    wrap(<FabricWorkspaceDropdown value="" onChange={() => {}} />);
    await waitFor(() => expect(screen.getByText('Could not list Fabric workspaces')).toBeTruthy());
    expect(screen.getByText(/Enable service principals for Fabric APIs/)).toBeTruthy();
  });
});
