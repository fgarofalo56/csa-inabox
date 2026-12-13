/**
 * #5614 item 6 - the kql-database AND eventhouse editors mount the "Dedicated
 * KQL database" toggle, render its cost note from the shared registry constant,
 * disclose the shared workspace database as a Caption (never an error banner),
 * and write the opt-in only through the server route.
 *
 * Breaking inputs (assertion-design): unmount the toggle from either editor ->
 * no checkbox; hard-code different cost text -> the `toBe(expected)` match
 * fails; render the disclosure as a MessageBar -> the no-alert check fails.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { KqlDatabaseEditor, EventhouseEditor } from '@/lib/editors/phase3-editors';
import { AZURE_SERVICES_DEDICATED_OPT_INS, DEDICATED_KQL_DATABASE_COST_NOTE } from '@/lib/gates/registry/azure-services';
import { kqlPlacementSummary } from '../dedicated-db-toggle';
import { makeItem, installFetchMock, renderWithProviders } from '@/lib/editors/__tests__/test-helpers';

describe('Dedicated KQL database toggle in the editors', () => {
  let calls: Array<{ url: string; init?: RequestInit }>;

  beforeEach(() => {
    const status = (init?: RequestInit) => (init?.method === 'POST'
      ? { ok: true, dedicated: true, mode: 'dedicated', database: 'Item_A', bound: false }
      : { ok: true, dedicated: false, mode: 'shared', database: 'loomws_ws1', bound: true });
    const m = installFetchMock({
      '/api/items/kql-database/kqldb-fixture/dedicated-db': (_u, init) => status(init),
      '/api/items/eventhouse/eh-fixture/dedicated-db': (_u, init) => status(init),
      '/api/items/kql-database/kqldb-fixture': () => ({ ok: true, cluster: 'https://adx', database: 'loomws_ws1', tables: [{ name: 't2a2c17aaaf66_Events', displayName: 'Events' }], tableCount: 1, placement: 'shared', tablePrefix: 't2a2c17aaaf66_', folder: 'A' }),
      '/api/items/eventhouse/eh-fixture': () => ({ ok: true, cluster: 'https://adx', defaultDatabase: 'loomws_ws1', databases: [{ name: 'loomws_ws1', tableCount: 1 }] }),
      '/api/adx/': () => ({ ok: true, tables: [], functions: [], materializedViews: [] }),
    });
    calls = m.calls;
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  const noteNodes = () => screen.getAllByText((_c, el) => el?.tagName !== 'BODY' && el?.textContent === DEDICATED_KQL_DATABASE_COST_NOTE && el.children.length === 0);

  it('the registry carries the KQL entry, its note is the exported constant, and it names the receipt key the server writes', () => {
    const e = AZURE_SERVICES_DEDICATED_OPT_INS.find((o) => o.id === 'opt-in-dedicated-kql-database')!;
    expect(e.costNote).toBe(DEDICATED_KQL_DATABASE_COST_NOTE);
    expect(e.receiptKey).toBe('dedicatedKqlDatabase');
  });

  it('kql-database editor: checkbox + registry cost note + shared-database disclosure, POSTs { dedicated:true } to the dedicated-db route', async () => {
    renderWithProviders(<KqlDatabaseEditor item={makeItem('kql-database', 'KQL Database')} id="kqldb-fixture" />);
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: 'Dedicated KQL database' }).length).toBeGreaterThan(0));
    expect(noteNodes().length).toBeGreaterThan(0);
    // The disclosure says items in the workspace share ONE database (OPERATOR requirement) - as a caption.
    await waitFor(() => expect(screen.getAllByText(/Items in the same workspace can see each other/).length).toBeGreaterThan(0));
    expect(screen.queryAllByRole('alert').filter((n) => /share|same workspace/i.test(n.textContent || ''))).toHaveLength(0);
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Dedicated KQL database' })[0]);
    await waitFor(() => {
      const post = calls.find((c) => c.url.endsWith('/api/items/kql-database/kqldb-fixture/dedicated-db') && c.init?.method === 'POST');
      expect(post).toBeTruthy();
      expect(JSON.parse(String(post!.init!.body))).toEqual({ dedicated: true });
    });
  });

  it('eventhouse editor: the same toggle, wired to the EVENTHOUSE route', async () => {
    renderWithProviders(<EventhouseEditor item={makeItem('eventhouse', 'Eventhouse')} id="eh-fixture" />);
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: 'Dedicated KQL database' }).length).toBeGreaterThan(0));
    expect(noteNodes().length).toBeGreaterThan(0);
    expect(calls.some((c) => c.url.endsWith('/api/items/eventhouse/eh-fixture/dedicated-db'))).toBe(true);
  });

  it('placement copy distinguishes the modes (breaks if it always says "shared")', () => {
    expect(kqlPlacementSummary({ dedicated: false, mode: 'shared', database: 'loomws_w', bound: true })).toContain("Shared workspace database 'loomws_w'");
    expect(kqlPlacementSummary({ dedicated: true, mode: 'dedicated', database: 'Mine', bound: true })).toBe("This item's own database 'Mine'.");
    expect(kqlPlacementSummary({ dedicated: false, mode: 'legacy', database: 'Old', bound: true })).toContain('created before shared databases');
  });
});
