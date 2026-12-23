/**
 * SubfolderField turns a browsed folder into a path under the source root.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

const picked = vi.hoisted(() => ({ loc: { account: 'acct', container: 'c', path: 'root/docs' } }));

vi.mock('@/lib/components/storage/adls-path-picker', async (orig) => ({
  ...(await orig<any>()),
  AdlsBrowseDialog: ({ open, onPick }: { open: boolean; onPick: (l: unknown) => void }) =>
    (open ? <button type="button" onClick={() => onPick(picked.loc)}>choose</button> : null),
}));

import { SubfolderField } from '../subfolder-field';

afterEach(cleanup);

function choose(loc: typeof picked.loc) {
  picked.loc = loc;
  const onChange = vi.fn();
  render(
    <FluentProvider theme={webLightTheme}>
      <SubfolderField rootUri="abfss://c@acct.dfs.core.windows.net/root" value="" onChange={onChange} />
    </FluentProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
  fireEvent.click(screen.getByRole('button', { name: 'choose' }));
  return onChange;
}

describe('SubfolderField', () => {
  // Breaks on: handing back the full path, root included.
  it('gives the path relative to the root', () => {
    expect(choose({ account: 'acct', container: 'c', path: 'root/docs' })).toHaveBeenCalledWith('docs');
  });

  // Breaks on: a bare prefix match, or ignoring the account or container.
  it.each([
    ['a sibling with the same prefix', { account: 'acct', container: 'c', path: 'rootother' }],
    ['another container', { account: 'acct', container: 'd', path: 'root/docs' }],
    ['another account', { account: 'other', container: 'c', path: 'root/docs' }],
  ])('refuses %s', (_l, loc) => {
    expect(choose(loc)).not.toHaveBeenCalled();
    expect(screen.getByText('Choose a folder under the lakehouse root.')).toBeInTheDocument();
  });
});
