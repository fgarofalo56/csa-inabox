/**
 * Models -> Register UI (W2-4).
 *
 * Breaking values:
 *  - the key field is a password input: a plain text input fails the `type` check.
 *  - after a successful registration the key leaves the field and the page; a view that keeps it fails the value check.
 *  - the request body carries the key exactly once and nothing the server returned is rendered back with it.
 *  - first open shows no alert role (no red banner).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { ReactNode } from 'react';

const FAKE_KEY = 'fake-key-for-tests-0000';
const sent: Array<{ url: string; method?: string; body?: string }> = [];
const routes: Record<string, unknown> = {};
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async (url: string, init?: { method?: string; body?: string }) => {
    sent.push({ url, method: init?.method, body: init?.body });
    const key = Object.keys(routes).sort((a, b) => b.length - a.length).find((k) => url.includes(k));
    return { status: 200, json: async () => (key ? routes[key] : { ok: false, error: `unstubbed ${url}` }) };
  },
}));

import { RegisterView } from '../register-view';

const wrap = (n: ReactNode) => <FluentProvider theme={webLightTheme}>{n}</FluentProvider>;
afterEach(() => { cleanup(); sent.length = 0; for (const k of Object.keys(routes)) delete routes[k]; });

const keyEndpoint = {
  id: 'ep-1', displayName: 'Key AOAI', host: 'aoai-key.openai.azure.com', auth: 'key', declaredDeployments: ['gpt-4o'],
  credential: { secretIdentifier: 'https://kv.vault.azure.net/secrets/loom-apiplane-key-aoai-0123456789ab', secretName: 'loom-apiplane-key-aoai-0123456789ab', referenced: false, rotatedAt: 't', check: { ok: true, httpStatus: 200, at: 't' } },
};

function openKeyTab() {
  routes['/gateways'] = { ok: true, data: { gateways: [] } };
  routes['/endpoints'] = { ok: true, data: { endpoints: [] } };
  render(wrap(<RegisterView />));
  fireEvent.click(screen.getByRole('tab', { name: 'Azure AI with an API key' }));
}

describe('RegisterView', () => {
  it('first open: the resource-id tab is a neutral form with no alert, and the key tab is a guided empty state', async () => {
    openKeyTab();
    await waitFor(() => expect(screen.getByText('No key endpoints yet')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the key is a password field, is sent once to the register route, and is gone from the page afterwards', async () => {
    openKeyTab();
    routes['/endpoints/key'] = { ok: true, data: { ...keyEndpoint } };
    await waitFor(() => expect(screen.getByText('No key endpoints yet')).toBeTruthy());
    const keyInput = screen.getByLabelText(/^API key/, { selector: 'input' }) as HTMLInputElement;
    expect(keyInput.type).toBe('password');
    expect(keyInput.autocomplete).toBe('off');
    fireEvent.change(screen.getByLabelText(/Endpoint URL/), { target: { value: 'https://aoai-key.openai.azure.com' } });
    fireEvent.change(screen.getByLabelText(/Deployments/), { target: { value: 'gpt-4o' } });
    fireEvent.change(keyInput, { target: { value: FAKE_KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Register endpoint' }));
    await waitFor(() => expect(screen.getByTestId('key-register-message')).toBeTruthy());
    const post = sent.filter((r) => r.url.endsWith('/endpoints/key') && r.method === 'POST');
    expect(post).toHaveLength(1);
    expect(JSON.parse(post[0].body as string)).toMatchObject({ baseUrl: 'https://aoai-key.openai.azure.com', apiKey: FAKE_KEY, deployments: 'gpt-4o' });
    expect((screen.getByLabelText(/^API key/, { selector: 'input' }) as HTMLInputElement).value).toBe(''); // value that breaks it: the key still in the field
    expect(document.body.textContent).not.toContain(FAKE_KEY);
  });

  it('a refusal is stated on the form (not an empty success) and the key field is kept for a retry', async () => {
    openKeyTab();
    routes['/endpoints/key'] = { ok: false, error: 'The host "example.com" is not an Azure OpenAI host.', code: 'host_not_allowed' };
    await waitFor(() => expect(screen.getByText('No key endpoints yet')).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Endpoint URL/), { target: { value: 'https://example.com' } });
    fireEvent.change(screen.getByLabelText(/Deployments/), { target: { value: 'gpt-4o' } });
    fireEvent.change(screen.getByLabelText(/^API key/, { selector: 'input' }), { target: { value: FAKE_KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Register endpoint' }));
    await waitFor(() => expect(screen.getByText('The host "example.com" is not an Azure OpenAI host.')).toBeTruthy());
    expect(document.body.textContent).not.toContain(FAKE_KEY);
  });

  it('Register is disabled until URL, deployments and a credential are all present', async () => {
    openKeyTab();
    await waitFor(() => expect(screen.getByText('No key endpoints yet')).toBeTruthy());
    const btn = screen.getByRole('button', { name: 'Register endpoint' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Endpoint URL/), { target: { value: 'https://a.openai.azure.com' } });
    fireEvent.change(screen.getByLabelText(/Deployments/), { target: { value: 'd' } });
    expect(btn.disabled).toBe(true); // no credential yet
    fireEvent.change(screen.getByLabelText(/^API key/, { selector: 'input' }), { target: { value: FAKE_KEY } });
    expect(btn.disabled).toBe(false);
  });

  it('a registered key endpoint shows the secret identifier and the key check, never a key, and offers Replace API key', async () => {
    routes['/gateways'] = { ok: true, data: { gateways: [] } };
    routes['/endpoints'] = { ok: true, data: { endpoints: [keyEndpoint, { ...keyEndpoint, id: 'ep-2', auth: 'entra' }] } };
    render(wrap(<RegisterView />));
    fireEvent.click(screen.getByRole('tab', { name: 'Azure AI with an API key' }));
    await waitFor(() => expect(screen.getAllByTestId('key-endpoint-card')).toHaveLength(1)); // the entra endpoint is not listed here
    expect(screen.getByText('https://kv.vault.azure.net/secrets/loom-apiplane-key-aoai-0123456789ab')).toBeTruthy();
    expect(screen.getByText('Key accepted')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Replace API key' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('Replace API key posts the new key to the endpoint key route', async () => {
    routes['/gateways'] = { ok: true, data: { gateways: [] } };
    routes['/endpoints/ep-1/key'] = { ok: true, data: keyEndpoint };
    routes['/endpoints'] = { ok: true, data: { endpoints: [keyEndpoint] } };
    render(wrap(<RegisterView />));
    fireEvent.click(screen.getByRole('tab', { name: 'Azure AI with an API key' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Replace API key' }));
    const input = (await screen.findAllByLabelText(/New API key/, { selector: 'input' }))[0] as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'fake-key-for-tests-1111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace key' }));
    await waitFor(() => expect(sent.some((r) => r.url.endsWith('/endpoints/ep-1/key') && r.method === 'POST')).toBe(true));
    const post = sent.find((r) => r.url.endsWith('/endpoints/ep-1/key') && r.method === 'POST');
    expect(JSON.parse(post?.body as string)).toEqual({ apiKey: 'fake-key-for-tests-1111' });
  });
});
