/**
 * #4816 — the workspace settings drawer no longer asks for a free-text Power BI
 * workspace GUID or a raw Git PAT.
 *
 * Value that breaks each assertion:
 *  - "no password input / GitSection": re-adding the in-drawer Git form puts a
 *    `type="password"` back in the source (and a `GitSection` declaration), and
 *    the structural read fails. Positive control: the same file still mounts
 *    `GitIntegrationPane`, so a failed read (empty string) cannot pass the
 *    absence checks.
 *  - "picker, no GUID box": the old section rendered an editable Input with the
 *    all-zero GUID placeholder; any editable input with that placeholder, or
 *    without the "Power BI workspace" dropdown, fails.
 *  - "pick persists": the PUT body must carry the picked id AND its listed name;
 *    a pick that keeps only a typed id (or drops the name) fails the toEqual.
 *  - "opt-in off": with the backend off the guided state + Fix-it must render
 *    and there must be NO editable input, and no workspace-list request fires
 *    (no-fabric-dependency.md: no Power BI call on the default path).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';

const bi = { powerBiEnabled: true, biBackend: 'powerbi', loading: false };
vi.mock('@/lib/components/platform-config', () => ({ useBiBackend: () => bi }));

import { PowerBiMappingSection } from '../workspace-settings-drawer';

const WS = { id: 'ws-1', displayName: 'W' } as any;
const GUID_A = '11111111-2222-3333-4444-555555555555';

type Call = { url: string; method: string; body: any };
let calls: Call[];
let mappingBody: unknown;
let listBody: { status?: number; body: unknown };

beforeEach(() => {
  bi.powerBiEnabled = true;
  calls = [];
  mappingBody = { ok: true, mapping: null, pbiConfigured: true };
  listBody = { body: { ok: true, workspaces: [{ id: GUID_A, name: 'Finance PBI' }, { id: 'b', name: 'Ops PBI' }] } };
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    let body: any;
    try { body = init?.body ? JSON.parse(String(init.body)) : undefined; } catch { body = init?.body; }
    calls.push({ url, method, body });
    const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.includes('/powerbi-mapping')) {
      if (method === 'PUT') return reply({ ok: true, mapping: { pbiWorkspaceId: body.pbiWorkspaceId, pbiWorkspaceName: body.pbiWorkspaceName } });
      return reply(mappingBody);
    }
    if (url.includes('/api/powerbi/workspaces')) return reply(listBody.body, listBody.status);
    return reply({ ok: true });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('workspace settings drawer — Git PAT site (#4816)', () => {
  it('declares no password input and no in-drawer Git form, and still mounts the Git pane', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'lib/components/workspace-settings-drawer.tsx'), 'utf8');
    expect(src).not.toMatch(/type="password"/);
    expect(src).not.toMatch(/function GitSection\b/);
    // positive control: the read returned the real file, and the Git tab is still wired.
    expect(src).toMatch(/<GitIntegrationPane\b/);
  });
});

describe('workspace settings drawer — Power BI mapping (#4816)', () => {
  it('renders a live picker and no GUID text box; the pick persists id + name', async () => {
    const { container } = render(<PowerBiMappingSection workspace={WS} />);
    const dd = await screen.findByLabelText('Power BI workspace');
    await waitFor(() => expect(calls.some((c) => c.url.includes('/api/powerbi/workspaces'))).toBe(true));
    const editable = Array.from(container.querySelectorAll('input')).filter((i) => !i.hasAttribute('readonly') && i.getAttribute('role') !== 'combobox');
    expect(editable.filter((i) => /0{8}-0{4}/.test(i.placeholder))).toEqual([]);
    expect(editable).toEqual([]);
    await waitFor(() => expect(dd.hasAttribute('disabled')).toBe(false));
    fireEvent.click(dd);
    fireEvent.click(await screen.findByText('Finance PBI'));
    fireEvent.click(screen.getByText('Save mapping', { selector: 'button' }));
    await waitFor(() => {
      const put = calls.find((c) => c.method === 'PUT');
      expect(put?.body).toEqual({ pbiWorkspaceId: GUID_A, pbiWorkspaceName: 'Finance PBI' });
    });
  });

  it('a failed list is an honest warning with Retry, not a GUID box', async () => {
    listBody = { status: 502, body: { ok: false, error: 'PBI-LIST-DOWN' } };
    const { container } = render(<PowerBiMappingSection workspace={WS} />);
    expect(await screen.findByText('Could not list Power BI workspaces')).toBeTruthy();
    expect(screen.getByText('PBI-LIST-DOWN')).toBeTruthy();
    expect(screen.getByText('Retry', { selector: 'button' })).toBeTruthy();
    expect(container.querySelectorAll('input').length).toBe(0);
  });

  it('opt-in off: guided state with a Fix-it, no input, and no Power BI call', async () => {
    bi.powerBiEnabled = false;
    const { container } = render(<PowerBiMappingSection workspace={WS} />);
    expect(await screen.findByText('Power BI is opt-in')).toBeTruthy();
    expect(screen.getByText('Open Power BI settings', { selector: 'button' })).toBeTruthy();
    expect(container.querySelectorAll('input').length).toBe(0);
    await waitFor(() => expect(calls.some((c) => c.url.includes('/powerbi-mapping'))).toBe(true));
    expect(calls.some((c) => c.url.includes('/api/powerbi/workspaces'))).toBe(false);
  });
});
