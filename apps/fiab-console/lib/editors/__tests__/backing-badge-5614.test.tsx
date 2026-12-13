/**
 * #5614 AC10 - the eventstream, KQL database and eventhouse editors flag a
 * pre-#5614 item with a "Dedicated (legacy)" badge + LearnPopover, an explicit
 * opt-in with "Dedicated", and a shared item with nothing.
 *
 * What breaks each assertion (assertion-design.md):
 *   - removing the badge from an editor            -> the legacy `findAllByText` times out;
 *   - badging EVERY item (ignoring the class)      -> the shared case's `queryAllByText` is non-empty;
 *   - the shared case passing vacuously (editor never rendered) -> each shared test first
 *     awaits the editor's own header badge, and the legacy+shared pair differ only in the receipt;
 *   - classifying from PATCHable state             -> the forged-state case shows a badge.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { screen, waitFor, cleanup } from '@testing-library/react';
import { EventstreamEditor, KqlDatabaseEditor, EventhouseEditor } from '../phase3-editors';
import { makeItem, installFetchMock, renderWithProviders } from './test-helpers';

const WS = '11111111-2222-3333-4444-555555555555';
const legacyEs = { provisioning: { status: 'created', secondaryIds: { eventHub: 'es-foo' } } };
const sharedEs = { provisioning: { status: 'created', secondaryIds: { shared: 'true', eventHub: 'loom-ws-111111112222' } } };
const dedicatedEs = { provisioning: { status: 'created', secondaryIds: { shared: 'false', eventHub: 'es-foo' } } };
const legacyKql = { provisioning: { status: 'created', secondaryIds: { database: 'kql_foo' } } };
const sharedKql = { provisioning: { status: 'created', secondaryIds: { shared: 'true', database: `loomws_${WS.replace(/-/g, '_')}` } } };

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const LEGACY = /Dedicated \(legacy\)/;

function mockEventstream(state: Record<string, unknown>) {
  installFetchMock({
    '/api/cosmos-items/eventstream/es-fixture': () => ({ id: 'es-fixture', workspaceId: WS, state }),
    '/api/items/eventstream/es-fixture/dedicated-hub': () => ({ ok: true, dedicated: false, mode: 'shared', hub: 'h', bound: true }),
    '/api/items/eventstream/es-fixture': () => ({ ok: true, runtimeStatus: 'draft', config: { transforms: [] } }),
    '/api/loom/workspaces': () => ({ ok: true, workspaces: [{ id: 'ws-1', name: 'Default Workspace' }] }),
  });
}
function mockKql(type: 'kql-database' | 'eventhouse', id: string, state: Record<string, unknown>) {
  installFetchMock({
    [`/api/cosmos-items/${type}/${id}`]: () => ({ id, workspaceId: WS, state }),
    [`/api/items/${type}/${id}/dedicated-db`]: () => ({ ok: true, dedicated: false, mode: 'shared', database: 'd', bound: true }),
    [`/api/items/${type}/${id}`]: () => (type === 'eventhouse'
      ? { ok: true, cluster: 'https://adx', defaultDatabase: 'd', databases: [{ name: 'd' }] }
      : { ok: true, cluster: 'https://adx', database: 'd', tables: [], tableCount: 0 }),
    '/api/adx/': () => ({ ok: true, tables: [], functions: [], materializedViews: [] }),
  });
}

describe('eventstream editor placement badge', () => {
  it('legacy receipt -> "Dedicated (legacy)" badge', async () => {
    mockEventstream(legacyEs);
    renderWithProviders(<EventstreamEditor item={makeItem('eventstream', 'Eventstream')} id="es-fixture" />);
    expect((await screen.findAllByText(LEGACY)).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Eventstream').length).toBeGreaterThan(0);
  });

  it('shared receipt -> no badge, with the editor rendered and the item record fetched', async () => {
    mockEventstream(sharedEs);
    renderWithProviders(<EventstreamEditor item={makeItem('eventstream', 'Eventstream')} id="es-fixture" />);
    expect((await screen.findAllByText('Eventstream')).length).toBeGreaterThan(0);
    await waitFor(() => expect((global.fetch as any).mock.calls.some((c: any[]) => String(c[0]).includes('/api/cosmos-items/eventstream/es-fixture'))).toBe(true));
    expect(screen.queryAllByText(LEGACY)).toHaveLength(0);
    expect(screen.queryAllByTestId('backing-badge-dedicated')).toHaveLength(0);
  });

  it('explicit opt-in -> plain "Dedicated" badge, not the legacy one', async () => {
    mockEventstream(dedicatedEs);
    renderWithProviders(<EventstreamEditor item={makeItem('eventstream', 'Eventstream')} id="es-fixture" />);
    expect((await screen.findAllByTestId('backing-badge-dedicated')).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(LEGACY)).toHaveLength(0);
  });

  it('legacy receipt + a forged state.transportHub naming the shared hub still shows the legacy badge', async () => {
    // Breaks a state-first classifier: it would read the forged shared hub and show NO badge.
    mockEventstream({ ...legacyEs, transportHub: 'loom-ws-111111112222' });
    renderWithProviders(<EventstreamEditor item={makeItem('eventstream', 'Eventstream')} id="es-fixture" />);
    expect((await screen.findAllByText(LEGACY)).length).toBeGreaterThan(0);
  });

  it('PATCHable state alone (transportHub, no receipt) -> no badge', async () => {
    mockEventstream({ transportHub: 'es-forged' });
    renderWithProviders(<EventstreamEditor item={makeItem('eventstream', 'Eventstream')} id="es-fixture" />);
    expect((await screen.findAllByText('Eventstream')).length).toBeGreaterThan(0);
    await waitFor(() => expect((global.fetch as any).mock.calls.some((c: any[]) => String(c[0]).includes('/api/cosmos-items/eventstream/es-fixture'))).toBe(true));
    expect(screen.queryAllByText(LEGACY)).toHaveLength(0);
  });
});

describe('kql-database editor placement badge', () => {
  it('legacy receipt -> "Dedicated (legacy)" badge', async () => {
    mockKql('kql-database', 'kqldb-fixture', legacyKql);
    renderWithProviders(<KqlDatabaseEditor item={makeItem('kql-database', 'KQL Database')} id="kqldb-fixture" />);
    expect((await screen.findAllByText(LEGACY)).length).toBeGreaterThan(0);
    expect(screen.getAllByText('KQL Database').length).toBeGreaterThan(0);
  });

  it('shared receipt -> no badge, with the editor rendered', async () => {
    mockKql('kql-database', 'kqldb-fixture', sharedKql);
    renderWithProviders(<KqlDatabaseEditor item={makeItem('kql-database', 'KQL Database')} id="kqldb-fixture" />);
    expect((await screen.findAllByText('KQL Database')).length).toBeGreaterThan(0);
    await waitFor(() => expect((global.fetch as any).mock.calls.some((c: any[]) => String(c[0]).includes('/api/cosmos-items/kql-database/kqldb-fixture'))).toBe(true));
    expect(screen.queryAllByText(LEGACY)).toHaveLength(0);
  });
});

describe('eventhouse editor placement badge', () => {
  it('legacy receipt -> "Dedicated (legacy)" badge', async () => {
    mockKql('eventhouse', 'eh-fixture', legacyKql);
    renderWithProviders(<EventhouseEditor item={makeItem('eventhouse', 'Eventhouse')} id="eh-fixture" />);
    expect((await screen.findAllByText(LEGACY)).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Eventhouse · shared cluster').length).toBeGreaterThan(0);
  });

  it('shared receipt -> no badge, with the editor rendered', async () => {
    mockKql('eventhouse', 'eh-fixture', sharedKql);
    renderWithProviders(<EventhouseEditor item={makeItem('eventhouse', 'Eventhouse')} id="eh-fixture" />);
    expect((await screen.findAllByText('Eventhouse · shared cluster')).length).toBeGreaterThan(0);
    await waitFor(() => expect((global.fetch as any).mock.calls.some((c: any[]) => String(c[0]).includes('/api/cosmos-items/eventhouse/eh-fixture'))).toBe(true));
    expect(screen.queryAllByText(LEGACY)).toHaveLength(0);
  });
});
