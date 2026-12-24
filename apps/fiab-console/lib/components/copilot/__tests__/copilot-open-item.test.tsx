/**
 * The Copilot surfaces name the open item in their own requests: a tool that
 * gets no `item` argument works in the item of the page. `fetch` is the only
 * stub, so the header is the one the surface sends.
 * Breaking input: a plain `fetch` in the surface.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CopilotPane, openCopilot } from '@/lib/components/copilot-pane';
import { CrossItemCopilotEditor } from '@/lib/editors/cross-item-copilot-editor';
import { makeItem } from '@/lib/editors/__tests__/test-helpers';
import { ToolsPanel } from '../tools-panel';

vi.mock('next/navigation', async (o) => ({
  ...(await o<object>()),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const sent: { url: string; item: string | null; method?: string }[] = [];
const posted = (path: string) => sent.filter((c) => c.method === 'POST' && c.url === path).map((c) => c.item);

beforeEach(() => {
  sent.length = 0;
  Element.prototype.scrollTo = (() => {}) as never;
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), method: init?.method, item: new Headers(init?.headers).get('x-loom-item') });
    return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

const show = (ui: React.ReactElement) => render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
const at = (path: string) => window.history.replaceState({}, '', path);

it('the Copilot window names the warehouse it is open on', async () => {
  at('/items/warehouse/wh1');
  show(<CopilotPane />);
  act(() => openCopilot());
  fireEvent.change(await screen.findByLabelText(/^Message /), { target: { value: 'count the orders' } });
  fireEvent.click(screen.getByTestId('copilot-send'));
  await waitFor(() => expect(posted('/api/copilot/orchestrate')).toEqual(['warehouse/wh1']));
});

it('the Copilot console names its page', async () => {
  at('/items/lakehouse/lh1');
  show(<CrossItemCopilotEditor item={makeItem('cross-item-copilot', 'Copilot')} id="c1" />);
  fireEvent.change(await screen.findByLabelText('Message CSA Loom Copilot'), { target: { value: 'list the files' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(posted('/api/copilot/orchestrate')).toEqual(['lakehouse/lh1']));
});

it('a tool run from the tools panel names the open item', async () => {
  at('/items/lakehouse/lh1');
  const tool = { name: 'lakehouse_list', service: 'ADLS', description: 'd', parameters: { type: 'object', properties: {} } };
  show(<ToolsPanel tools={{ ADLS: [tool as never] }} toolCount={1} onSuggestedPrompt={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /ADLS/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Run lakehouse_list' }));
  const buttons = await screen.findAllByRole('button', { hidden: true });
  fireEvent.click(buttons.filter((b) => /^(run|invoke)/i.test(b.textContent ?? '')).at(-1)!);
  await waitFor(() => expect(posted('/api/copilot/tools/lakehouse_list/invoke')).toEqual(['lakehouse/lh1']));
});
