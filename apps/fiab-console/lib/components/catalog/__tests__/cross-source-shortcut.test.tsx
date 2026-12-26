/** The ADLS folder of a shortcut is picked; its account, container and path reach the route. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { installFetchMock } from '@/lib/editors/__tests__/test-helpers';

vi.mock('@/lib/components/storage/adls-path-picker', async (orig) => ({
  ...(await orig<object>()),
  AdlsPathPicker: ({ onChange }: { onChange: (l: { uri: string }) => void }) => (
    <button type="button" onClick={() => onChange({ uri: 'abfss://raw@lake1.dfs.core.usgovcloudapi.net/sales/2026' })}>pick</button>
  ),
}));
import { CrossSourceActions } from '../cross-source-actions';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('CrossSourceActions: shortcut', () => {
  it('asks for a folder first, then sends the picked one', async () => {
    const { calls } = installFetchMock({ '/api/catalog/shortcut': () => ({ ok: true }) });
    render(<FluentProvider theme={webLightTheme}><CrossSourceActions source="onelake" id="lh-1" workspaceId="ws-1" /></FluentProvider>);
    fireEvent.change(screen.getByPlaceholderText('bronze-customers'), { target: { value: 'sales' } });
    fireEvent.click(screen.getByTestId('action-shortcut'));
    expect(await screen.findByText(/Choose the ADLS Gen2 folder/)).toBeInTheDocument();
    const sent = () => calls.filter((c) => c.url.includes('/api/catalog/shortcut'));
    expect(sent()).toHaveLength(0);
    fireEvent.click(screen.getByText('pick'));
    fireEvent.click(screen.getByTestId('action-shortcut'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(JSON.parse(String(sent()[0].init!.body)).target.adlsGen2)
      .toEqual({ location: 'https://lake1.dfs.core.usgovcloudapi.net', subpath: '/raw/sales/2026' });
  });
});
