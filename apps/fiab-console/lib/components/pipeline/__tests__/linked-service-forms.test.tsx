/** The request that each form for a linked service sends, and what it does when it sends none. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sent: [] as { url: string; body: any }[] }));
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') h.sent.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true, linkedServices: [], datasets: [], runtimes: [] }), { headers: { 'content-type': 'application/json' } });
  },
}));

import { ManagePanel } from '../manage-panel';
import { LinkedServiceGallery } from '../linked-service-gallery';
import { LinkedServicePicker } from '../dataset-wizard';
import { connectorByType } from '@/lib/pipeline/connector-catalog';

const show = (ui: ReactElement) => render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
const field = (label: RegExp) => screen.getByLabelText(label, { selector: 'input' }) as HTMLInputElement;
const type = (label: RegExp, value: string) => fireEvent.change(field(label), { target: { value } });
const press = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const BLOB = 'DefaultEndpointsProtocol=https;AccountName=a';
const BLOB_SENT = { type: 'AzureBlobStorage', typeProperties: { connectionString: `${BLOB};AccountKey=QUJD+/8=` } };

beforeEach(() => { h.sent.length = 0; });
afterEach(cleanup);

describe('the Manage panel', () => {
  const open = async (label: string) => {
    show(<ManagePanel open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: label }));
    type(/^Name/, 'svc');
  };
  it.each([
    ['Azure SQL Database', 'AzureSqlDatabase', 'Server=s;User ID=u', ' a;b ', { connectionString: 'Server=s;User ID=u;Password=" a;b "' }],
    ['Azure Synapse (dedicated SQL)', 'AzureSqlDW', 'Server=s;User ID=u', 'x', { connectionString: 'Server=s;User ID=u;Password=x' }],
    ['Azure Database for PostgreSQL', 'AzurePostgreSql', 'host=h;user=u', "a'b", { connectionString: `host=h;user=u;Password="a'b"` }],
    ['Azure Blob Storage', 'AzureBlobStorage', BLOB, 'QUJD+/8=', BLOB_SENT.typeProperties],
    ['Azure Cosmos DB', 'CosmosDb', 'AccountEndpoint=https://c.example', 'k', { connectionString: 'AccountEndpoint=https://c.example', accountKey: { type: 'SecureString', value: 'k' } }],
  ])('%s', async (label, kind, line, secret, typeProperties) => {
    await open(label);
    type(/^Connection string/, line);
    expect(field(/^(Password|Account key)/).type).toBe('password');
    type(/^(Password|Account key)/, secret);
    press(/Create linked service/);
    await waitFor(() => expect(h.sent).toEqual([{ url: '/api/adf/linked-services', body: { name: 'svc', properties: { type: kind, typeProperties } } }]));
  });
  it('sends nothing when the connection string already has a password, and shows only what was typed', async () => {
    await open('Azure SQL Database');
    type(/^Connection string/, 'Server=s;User ID=u;Password=old');
    type(/^Password/, 'new-value');
    press(/Create linked service/);
    expect(await screen.findByText(/already has a password or key/)).toBeTruthy();
    expect(h.sent).toEqual([]);
    expect(field(/^Connection string/).value).toBe('Server=s;User ID=u;Password=old');
    // The same form sends when that is corrected.
    type(/^Connection string/, 'Server=s;User ID=u');
    press(/Create linked service/);
    await waitFor(() => expect(h.sent).toHaveLength(1));
  });
});

it('the connector gallery tests and creates Blob storage with one connection string', async () => {
  show(<LinkedServiceGallery onSelected={() => {}} />);
  fireEvent.click((await screen.findAllByRole('button', { name: /Azure Blob Storage/ }))[0]);
  type(/^Name/, 'svc');
  type(/^Connection string/, BLOB);
  type(/^Account key/, 'not base64');
  press(/Test connection/);
  expect(await screen.findByText(/may only have letters/)).toBeTruthy();
  expect(h.sent).toEqual([]);
  type(/^Account key/, 'QUJD+/8=');
  press(/Test connection/);
  await waitFor(() => expect(h.sent).toEqual([{ url: '/api/adf/linked-services/test', body: { properties: BLOB_SENT } }]));
  await waitFor(() => expect((screen.getByRole('button', { name: /^Create$/ }) as HTMLButtonElement).disabled).toBe(false));
  press(/^Create$/);
  await waitFor(() => expect(h.sent[1]).toEqual({ url: '/api/adf/linked-services', body: { name: 'svc', properties: BLOB_SENT } }));
});

it('the dataset wizard creates Blob storage with one connection string', async () => {
  show(<LinkedServicePicker connector={connectorByType('AzureBlobStorage')!} value="" onChange={() => {}} />);
  await waitFor(() => expect(screen.getAllByRole('button').length).toBeGreaterThan(0));
  press(/new/i);
  type(/^Connection string/, BLOB);
  type(/^Account key/, 'QUJD+/8=');
  press(/create/i);
  await waitFor(() => expect(h.sent.map((s) => s.body.properties)).toEqual([BLOB_SENT]));
});
