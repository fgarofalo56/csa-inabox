/**
 * #4444 — Copilot & Agents admin card: no free-text infrastructure boxes.
 *
 * Value that breaks each assertion:
 *  - "derived endpoint": the old `<Input>` was editable with no Override control;
 *    an editable input labelled "AOAI endpoint (derived)" (no `readonly`) fails
 *    the readonly check, and a missing Override button fails getByText.
 *  - "project pick": picking a project must persist BOTH the endpoint and the
 *    dashed GUID in one PUT. The old text boxes persisted whatever was typed, so
 *    a pick that sets only one of the two (or a typed GUID) fails the PUT body.
 *  - "no editable GUID": any editable <input> whose placeholder is the all-zero
 *    GUID, or whose aria-label mentions a GUID, fails the structural sweep.
 *  - "Fabric degrades": with Fabric on and zero workspaces the card must show
 *    "No Fabric workspace bound" AND still enable Save (no gate). A gate that
 *    disables Save, or a free GUID box, fails.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CopilotAgentsConfig } from '../copilot-agents-config';

const PROJECT_GUID = '01234567-89ab-cdef-0123-456789abcdef';
const ACCOUNT_EP = 'https://ais1.cognitiveservices.azure.com/';
const PROJ_EP = 'https://ais1.services.ai.azure.com/api/projects/loom';

let calls: Array<{ url: string; init?: RequestInit }>;
let fabricBody: unknown;

function installFetch() {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('/api/admin/copilot-config')) {
      if (init?.method === 'PUT') return reply({ ok: true, config: JSON.parse(String(init.body)).config });
      return reply({
        ok: true,
        config: {},
        envDefaults: {},
        defaultAccount: 'ais1',
        accounts: [{ name: 'ais1', rg: 'rg-a', sub: 'sub-1', location: 'eastus2', kind: 'AIServices', endpoint: ACCOUNT_EP }],
      });
    }
    if (u.startsWith('/api/foundry/model-deployments')) {
      return reply({ ok: true, account: { name: 'ais1', endpoint: ACCOUNT_EP }, deployments: [] });
    }
    if (u.startsWith('/api/foundry/projects')) {
      return reply({
        ok: true,
        data: { account: { name: 'ais1' }, projects: [{ name: 'loom', displayName: 'CSA Loom', endpoint: PROJ_EP, projectId: PROJECT_GUID }] },
      });
    }
    if (u.startsWith('/api/fabric/workspaces')) return reply(fabricBody);
    return reply({ ok: true });
  }));
}

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><CopilotAgentsConfig /></QueryClientProvider>);
}

beforeEach(() => { fabricBody = { ok: true, workspaces: [] }; installFetch(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('CopilotAgentsConfig (#4444)', () => {
  it('renders the AOAI endpoint derived + read-only, with an explicit Override that opens a combobox', async () => {
    mount();
    const derived = await screen.findByLabelText('AOAI endpoint (derived)');
    await waitFor(() => expect((derived as HTMLInputElement).value).toBe(ACCOUNT_EP));
    expect(derived.hasAttribute('readonly')).toBe(true);
    fireEvent.click(screen.getByText('Override', { selector: 'button' }));
    const override = await screen.findByLabelText('AOAI endpoint override');
    expect(override.getAttribute('role')).toBe('combobox');
    expect(screen.queryByLabelText('AOAI endpoint (derived)')).toBeNull();
  });

  it('picks a Foundry project and persists endpoint + dashed GUID together; GUID is derived, never typed', async () => {
    mount();
    const dd = await screen.findByLabelText('Foundry project');
    await waitFor(() => expect(calls.some((c) => c.url.startsWith('/api/foundry/projects?account=ais1'))).toBe(true));
    await waitFor(() => expect((dd as HTMLElement).hasAttribute('disabled')).toBe(false));
    fireEvent.click(dd);
    fireEvent.click(await screen.findByText('CSA Loom'));
    const guid = screen.getByLabelText('Foundry project GUID (derived)') as HTMLInputElement;
    expect(guid.value).toBe(PROJECT_GUID);
    expect(guid.hasAttribute('readonly')).toBe(true);
    fireEvent.click(screen.getByText('Save Copilot & Agents', { selector: 'button' }));
    await waitFor(() => {
      const put = calls.find((c) => c.init?.method === 'PUT');
      expect(put).toBeTruthy();
      const cfg = JSON.parse(String(put!.init!.body)).config;
      expect(cfg.foundryProjectEndpoint).toBe(PROJ_EP);
      expect(cfg.foundryProjectId).toBe(PROJECT_GUID);
    });
  });

  it('has no editable GUID / endpoint free-text input on first open', async () => {
    const { container } = mount();
    await screen.findByLabelText('Foundry project');
    const editable = Array.from(container.querySelectorAll('input')).filter((i) => !i.hasAttribute('readonly'));
    const guidish = editable.filter((i) => /0{8}-0{4}/.test(i.placeholder) || /guid/i.test(i.getAttribute('aria-label') || ''));
    expect(guidish).toEqual([]);
    expect(editable.filter((i) => /services\.ai\.azure/.test(i.placeholder))).toEqual([]);
    // positive control: the card did render editable inputs (e.g. grounding service), so the sweep read a real tree
    expect(editable.length).toBeGreaterThan(0);
  });

  it('Fabric on with no workspace bound degrades to an info state and does not gate Save', async () => {
    mount();
    await screen.findByLabelText('Foundry project');
    fireEvent.click(screen.getByLabelText(/Fabric \/ Power BI Copilot|Azure-native \(default\)/));
    // The Dropdown placeholder carries the same words, so scope to the MessageBar.
    const hits = await screen.findAllByText('No Fabric workspace bound');
    expect(hits.some((h) => h.closest('.fui-MessageBar') !== null)).toBe(true);
    expect(screen.queryByPlaceholderText('00000000-0000-0000-0000-000000000000')).toBeNull();
    const save = screen.getByText('Save Copilot & Agents', { selector: 'button' });
    expect(save.hasAttribute('disabled')).toBe(false);
  });

  it('Fabric picker lists real workspaces and persists the picked id', async () => {
    fabricBody = { ok: true, workspaces: [{ id: 'ws-guid-1', name: 'Analytics F2' }] };
    mount();
    await screen.findByLabelText('Foundry project');
    fireEvent.click(screen.getByLabelText(/Fabric \/ Power BI Copilot|Azure-native \(default\)/));
    const dd = await screen.findByLabelText('Fabric workspace');
    await waitFor(() => expect(calls.some((c) => c.url === '/api/fabric/workspaces')).toBe(true));
    fireEvent.click(dd);
    fireEvent.click(await screen.findByText('Analytics F2'));
    fireEvent.click(screen.getByText('Save Copilot & Agents', { selector: 'button' }));
    await waitFor(() => {
      const put = calls.find((c) => c.init?.method === 'PUT');
      expect(JSON.parse(String(put!.init!.body)).config.fabricCopilotWorkspaceId).toBe('ws-guid-1');
    });
  });
});
