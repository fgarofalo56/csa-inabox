/**
 * RunErrorBar titles the failure truthfully and offers Rebuild only when told to.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { RunErrorBar, type RunError } from '../run-error-bar';

afterEach(cleanup);

function show(error: RunError) {
  const onRebuild = vi.fn();
  render(<FluentProvider theme={webLightTheme}><RunErrorBar error={error} busy={false} onRebuild={onRebuild} /></FluentProvider>);
  return onRebuild;
}

describe('RunErrorBar', () => {
  // Breaks on: one "failed (rolled back)" title for every answer, or no button.
  it('shows the reason and rebuilds on request', () => {
    const onRebuild = show({ message: 'Server reason.', code: 'index_exists', canRebuild: true });
    expect(screen.getByText('This item already has an index')).toBeInTheDocument();
    expect(screen.getByText(/Server reason\./)).toBeInTheDocument();
    expect(screen.queryByText(/rolled back/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild' }));
    expect(onRebuild).toHaveBeenCalledTimes(1);
  });

  // Breaks on: offering Rebuild whatever the server says.
  it.each([
    ['a reader', { message: 'm', code: 'index_exists', canRebuild: false }, 'This item already has an index'],
    ['a failed lookup', { message: 'm', code: 'index_lookup_failed' }, 'Nothing was written'],
  ])('offers no Rebuild to %s', (_l, error, title) => {
    show(error);
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rebuild' })).toBeNull();
  });
});
