/**
 * What an editor sees when the server refuses SQL, and what the alert dialog and
 * the streaming table dialog offer before anything is typed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { ReactElement } from 'react';

const REFUSAL = { ok: false, error: 'forbidden', code: 'admin_only', reason: 'Loom has no record of "main.s.t".', remediation: 'Ask a tenant admin.' };
const TEMPLATE = { id: 'failed-queries', label: 'Failed queries', description: 'Fires when more queries than this failed.', value: { label: 'Failed queries', min: 0, max: 100, default: 5 } };
let calls: { url: string; method: string; body: any }[] = [];
let answer: (url: string, method: string) => object;

vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const b = answer(url, method) as { ok?: boolean };
    return new Response(JSON.stringify(b), { status: b.ok === false ? 403 : 200, headers: { 'content-type': 'application/json' } });
  },
}));
vi.mock('@/lib/components/editor/monaco-textarea', () => ({
  MonacoTextarea: (p: { value: string; onChange?: (v: string) => void }) => <textarea aria-label="query text" value={p.value} onChange={(e) => p.onChange?.(e.target.value)} />,
}));

import { WarehouseAlerts } from '../components/warehouse-alerts';
import { ResultsPanel } from '../databricks/shared';
import { StreamingObjectDialog } from '../databricks/streaming-object-dialog';

const show = (ui: ReactElement) => render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
beforeEach(() => { calls = []; answer = () => ({ ok: true }); });
afterEach(() => { vi.clearAllMocks(); });

describe('the alert dialog', () => {
  const open = async (engine: string, list: object) => {
    answer = (url, method) => (method === 'GET' && url.includes('/alerts') ? { ok: true, alerts: [], ...list } : { ok: true, alertId: 'x', actionGroups: [], data: [] });
    show(<WarehouseAlerts engine={engine as any} id="i1" warehouseId="w1" open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /new alert/i }));
  };
  it('on Azure Monitor sends the template and its number, not query text', async () => {
    await open('warehouse', { backend: 'azure-monitor', templates: [TEMPLATE] });
    expect(await screen.findByText(TEMPLATE.description)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('Too many failed queries'), { target: { value: 'a1' } });
    fireEvent.click(screen.getByRole('button', { name: /^(create|save)/i }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const { body } = calls.find((c) => c.method === 'POST')!;
    expect(body).toMatchObject({ name: 'a1', template: 'failed-queries', value: 5 });
    // Breaking input: the text of the query field sent next to the template.
    expect('sql' in body).toBe(false);
  });
  it('on Databricks starts with an empty query and says which tables it can name', async () => {
    await open('databricks-sql-warehouse', { backend: 'databricks' });
    expect((await screen.findByLabelText('query text') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByText(/tables that an item you can open created/i)).toBeTruthy();
  });
});

describe('refused SQL on a Databricks warehouse', () => {
  it('shows the reason and what to do', () => {
    show(<ResultsPanel result={REFUSAL} loading={false} />);
    expect(screen.getByText(/no record of "main\.s\.t".*Ask a tenant admin/)).toBeTruthy();
    // Breaking input: the bare word of the envelope.
    expect(screen.queryByText(/forbidden/)).toBeNull();
  });
});

describe('the streaming table dialog', () => {
  const dialog = (kind: string) => show(<StreamingObjectDialog open onOpenChange={() => {}} kind={kind as any} itemId="i1" warehouseId="w1" defaultCatalog="main" defaultSchema="s" />);
  it('says before it is filled in that a streaming table needs a tenant admin', () => {
    dialog('streaming_table');
    expect(screen.getByText(/tenant admin/i)).toBeTruthy();
  });
});
