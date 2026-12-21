/**
 * #4620 — the Files browser must not offer New folder / Delete on a container
 * the open item is not bound to (the server answers those with a 403).
 *
 * Arms (what value breaks each):
 *   - activeContainer 'bronze', binding.container 'landing' -> New folder and
 *     Delete are aria-disabled, carry LAKEHOUSE_FOREIGN_CONTAINER_TITLE, and a
 *     click does not reach the handler. Breaks if FilesPane drops the `foreign` term.
 *   - activeContainer === binding.container -> both are open and a click reaches
 *     the handler. Breaks if `foreign` is computed as "always true" or compares
 *     the wrong field (a pane that disabled everything would pass the first arm only).
 *   - binding null (unbound item) -> both open: the client has no basis to refuse.
 *   - read-only role on the bound container -> still closed with the READ-ONLY
 *     title, not the container one (precedence is pinned).
 */
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { renderWithProviders, installFetchMock } from '../../__tests__/test-helpers';
import { LakehouseEditorContext } from '../lakehouse-editor-context';
import type { LakehouseEditorCtx } from '../lakehouse-editor-context';
import { FilesPane, LAKEHOUSE_FOREIGN_CONTAINER_TITLE } from '../panes/files-pane';
import { LAKEHOUSE_READ_ONLY_TITLE } from '../hooks/use-lakehouse-access';

const ENTRY = { name: 'lakehouses/Sales/Files/a.csv', isDirectory: false, size: 10, lastModified: '2026-01-01T00:00:00.000Z' };

function mount(over: Record<string, unknown>, canWrite = true) {
  installFetchMock({
    '/api/lakehouse/access': () => ({ ok: true, lakehouseId: 'lh-1', canWrite }),
  });
  const ctx = {
    id: 'lh-1', isNewItem: false, setActionError: () => {}, setActionStatus: () => {},
    activeContainer: 'landing', currentPrefix: 'lakehouses/Sales', rootPrefix: 'lakehouses/Sales',
    goToPrefix: vi.fn(), onUploadClick: vi.fn(), onFolderUploadClick: vi.fn(), onNewFolder: vi.fn(), onDelete: vi.fn(),
    refreshActive: vi.fn(), uploading: false, runningUploads: [], uploadQueue: null, isDragOver: false,
    setIsDragOver: vi.fn(), onDragOver: vi.fn(), onDragLeave: vi.fn(), onDrop: vi.fn(),
    currentListing: [ENTRY], activePath: null, selectFile: vi.fn(), openContextMenu: vi.fn(), openTierDialog: vi.fn(),
    mipStatus: null, mipLabelName: null, actionError: null, actionStatus: null, fileTiers: {}, lakehouseName: 'Sales',
    setTab: vi.fn(), onDownload: vi.fn(), onOpenInNotebook: vi.fn(), onLoadToTables: vi.fn(), openLabelDialog: vi.fn(),
    binding: { container: 'landing', root: 'lakehouses/Sales', source: 'adlsRoot' },
    ...over,
  };
  renderWithProviders(
    <LakehouseEditorContext.Provider value={ctx as unknown as LakehouseEditorCtx}>
      <FilesPane />
    </LakehouseEditorContext.Provider>,
  );
  return ctx;
}

const newFolder = () => screen.findByRole('button', { name: /^New folder$/ }, { timeout: 5000 });

async function openDelete() {
  const trigger = await screen.findByRole('button', { name: /^Actions for a\.csv$/ }, { timeout: 5000 });
  fireEvent.click(trigger);
  return screen.findByRole('menuitem', { name: /^Delete$/ }, { timeout: 5000 });
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Files pane — container affordance (#4620)', () => {
  it('foreign container: New folder is closed with the reason and its click is inert', async () => {
    const ctx = mount({ activeContainer: 'bronze' });
    const btn = await newFolder();
    await waitFor(() => expect(btn.getAttribute('aria-disabled')).toBe('true'));
    expect(btn.getAttribute('title')).toBe(LAKEHOUSE_FOREIGN_CONTAINER_TITLE);
    fireEvent.click(btn);
    expect(ctx.onNewFolder).not.toHaveBeenCalled();
  });

  it('foreign container: Delete is closed with the reason and its click is inert', async () => {
    const ctx = mount({ activeContainer: 'bronze' });
    const del = await openDelete();
    await waitFor(() => expect(del.getAttribute('aria-disabled')).toBe('true'));
    expect(del.getAttribute('title')).toBe(LAKEHOUSE_FOREIGN_CONTAINER_TITLE);
    fireEvent.click(del);
    expect(ctx.onDelete).not.toHaveBeenCalled();
  });

  it('the item\'s own container: New folder and Delete are open and reach their handlers', async () => {
    const ctx = mount({ activeContainer: 'landing' });
    const btn = await newFolder();
    await new Promise((r) => setTimeout(r, 200)); // let the access probe answer
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');
    expect(btn.getAttribute('title')).toBeNull();
    fireEvent.click(btn);
    expect(ctx.onNewFolder).toHaveBeenCalledTimes(1);
    const del = await openDelete();
    expect(del.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(del);
    expect(ctx.onDelete).toHaveBeenCalledWith(ENTRY);
  });

  it('unbound item (no binding known): controls stay open, the server is the authority', async () => {
    const ctx = mount({ binding: null, activeContainer: 'bronze' });
    const btn = await newFolder();
    await new Promise((r) => setTimeout(r, 200));
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(btn);
    expect(ctx.onNewFolder).toHaveBeenCalledTimes(1);
  });

  it('read-only role on the bound container: the read-only reason wins, not the container reason', async () => {
    mount({ activeContainer: 'landing' }, false);
    const btn = await newFolder();
    await waitFor(() => expect(btn.getAttribute('aria-disabled')).toBe('true'));
    expect(btn.getAttribute('title')).toBe(LAKEHOUSE_READ_ONLY_TITLE);
  });
});
