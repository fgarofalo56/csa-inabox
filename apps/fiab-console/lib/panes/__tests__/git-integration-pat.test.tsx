/**
 * Git pane: the PAT is minted into Key Vault once, then only its reference
 * travels. The pane runs for real; global fetch is the only fake.
 *
 * What value breaks each assertion:
 *   - "no request URL carries pat=": the old `meta` helper appended
 *     `&pat=<token>`; restoring it puts the typed value in a URL.
 *   - "the typed value appears only in the one mint body": a connect payload
 *     that still sends `pat` carries it a second time.
 *   - "mint is called once": a pane that re-mints on every call would POST twice.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { GitIntegrationPane } from '../git-integration';

const PAT = 'fixture-pat-one';
const calls: { url: string; method: string; body: string }[] = [];

function fakeFetch(url: string, init?: RequestInit) {
  const method = init?.method || 'GET';
  calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : '' });
  const ok = (j: unknown) => Promise.resolve(new Response(JSON.stringify(j), { status: 200 }));
  if (url.endsWith('/git') && method === 'GET') return ok({ ok: true, git: null, cloud: { githubAvailable: true, label: 'Commercial' } });
  if (url.endsWith('/git/pat')) return ok({ ok: true, patSecretRef: 'loom-git-ws-1-pat' });
  if (url.includes('/git/meta')) return ok({ ok: true, projects: [{ id: 'p1', name: 'proj' }] });
  return ok({ ok: true });
}

beforeEach(() => { calls.length = 0; vi.stubGlobal('fetch', vi.fn(fakeFetch)); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('GitIntegrationPane PAT handling', () => {
  it('mints once, then browses with patSecretRef and never puts the PAT in a URL', async () => {
    render(<FluentProvider theme={webLightTheme}><GitIntegrationPane workspaceId="ws-1" /></FluentProvider>);
    const tokenInput = await screen.findByPlaceholderText('paste token');
    fireEvent.change(tokenInput, { target: { value: PAT } });
    fireEvent.change(screen.getByPlaceholderText('myorg'), { target: { value: 'contoso' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load projects' }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('/git/meta'))).toBe(true));
    // Second browse step must reuse the reference, not mint again.
    fireEvent.click(screen.getByRole('button', { name: 'Load projects' }));
    await waitFor(() => expect(calls.filter((c) => c.url.includes('/git/meta')).length).toBe(2));

    const mints = calls.filter((c) => c.url.endsWith('/git/pat'));
    expect(mints).toHaveLength(1);
    expect(JSON.parse(mints[0].body).pat).toBe(PAT);

    for (const c of calls.filter((x) => x.url.includes('/git/meta'))) {
      const u = new URL(c.url, 'http://x');
      expect(u.searchParams.has('pat')).toBe(false);
      expect(u.searchParams.get('patSecretRef')).toBe('loom-git-ws-1-pat');
    }
    // The typed value appears in no URL and in no request body except the one mint.
    expect(calls.filter((c) => c.url.includes(PAT))).toEqual([]);
    expect(calls.filter((c) => c.body.includes(PAT)).map((c) => c.url)).toEqual([mints[0].url]);
    // The input no longer holds the value after it is stored.
    expect((screen.getByPlaceholderText(/Stored in Key Vault/) as HTMLInputElement).value).toBe('');
  });
});
