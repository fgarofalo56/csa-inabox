/**
 * What the dataset editor shows to someone who cannot read the dataset item.
 * Breaks if the editor shows the raw 404 text for the code, or the notice for any
 * other failure.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { DATASET_ITEM_NOT_FOUND } from '@/app/api/items/dataset/_lib/dataset-item-scope';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

function installFetch(detail: { status: number; body: unknown }) {
  vi.spyOn(global, 'fetch').mockImplementation((async (input: any) => {
    const u = typeof input === 'string' ? input : String(input?.url ?? input);
    const { status, body } = u.includes('/api/items/dataset/ds-1') ? detail : { status: 200, body: { ok: true } };
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as any);
}

async function open() {
  const { DatasetEditor } = await import('../foundry-sub-editors');
  const { makeItem } = await import('./test-helpers');
  render(<FluentProvider theme={webLightTheme}><DatasetEditor item={makeItem('dataset', 'Data asset')} id="ds-1" /></FluentProvider>);
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('DatasetEditor — dataset item access', () => {
  it('says that the asset opens through its dataset item', async () => {
    installFetch({ status: 404, body: { ok: false, code: DATASET_ITEM_NOT_FOUND, error: 'No dataset item you can read has this id.' } });
    await open();
    expect(await screen.findByText('This data asset opens through a Loom dataset item', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByText('No dataset item you can read has this id.')).toBeNull();
  });

  it('keeps the ordinary error bar for any other failure', async () => {
    installFetch({ status: 404, body: { ok: false, error: 'not found' } });
    await open();
    expect(await screen.findByText('not found', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByText('This data asset opens through a Loom dataset item')).toBeNull();
  });
});
