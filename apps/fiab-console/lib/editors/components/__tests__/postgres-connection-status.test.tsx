/** When the editor binds a selection, and what the PostgreSQL control shows. */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { useRef, useState } from 'react';

const h = vi.hoisted(() => ({ status: {} as any }));
vi.mock('@/lib/client-fetch', () => ({ clientFetch: vi.fn(async () => ({ json: async () => h.status })) }));

import { PostgresConnectionStatus, useConnectionBinding } from '../postgres-connection-status';

const postJson = vi.fn(async () => ({ ok: true }) as any);
const preselect = vi.fn();

function Harness({ initial = '', family = 'postgres' }: { initial?: string; family?: string }) {
  const [server, setServer] = useState(initial);
  const [database, setDatabase] = useState('');
  const boundKeyRef = useRef('');
  const binding = useConnectionBinding({
    id: 'i1', family, server, database, boundKeyRef, postJson,
    onPreselect: (s, db) => { preselect(s); setServer(s); setDatabase(db); },
  });
  return (
    <FluentProvider theme={webLightTheme}>
      <PostgresConnectionStatus id="i1" server={server} binding={binding} />
    </FluentProvider>
  );
}

const status = (over: Record<string, unknown>) => ({
  ok: true, connection: { family: 'postgres', server: 'shared' }, recorded: true,
  canConnectExisting: false, connectedBy: null, ...over,
});

beforeEach(() => { vi.clearAllMocks(); h.status = status({}); });
afterEach(() => cleanup());

describe('choosing a server', () => {
  // Breaks on: binding a PostgreSQL selection that is not the connected server.
  it('binds nothing until Connect, which names the server', async () => {
    render(<Harness initial="other" />);
    const button = await screen.findByRole('button', { name: 'Connect other' });
    expect(screen.getByText('Editors of this item will be able to query other.')).toBeInTheDocument();
    expect(postJson).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(postJson).toHaveBeenCalled());
    expect(JSON.parse((postJson.mock.calls[0] as any)[1].body).server).toBe('other');
  });

  // Breaks on: asking for Connect again for the server already connected.
  it('saves a selection of the connected server without a button', async () => {
    render(<Harness initial="shared" />);
    await waitFor(() => expect(postJson).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Connect/ })).not.toBeInTheDocument();
  });

  // Breaks on: applying the button rule to the other families.
  it('still binds an Azure SQL selection as it is made', async () => {
    render(<Harness initial="sqlsrv" family="azure-sql" />);
    await waitFor(() => expect(postJson).toHaveBeenCalled());
  });
});

describe('a stored connection with no record', () => {
  // Breaks on: dropping the preselect, or binding it without the click.
  it('is named and preselected for a tenant admin', async () => {
    h.status = status({ recorded: false, canConnectExisting: true });
    render(<Harness />);
    expect(await screen.findByRole('button', { name: 'Connect shared' })).toBeInTheDocument();
    expect(screen.getByText(/This item names/)).toHaveTextContent('shared');
    expect(preselect).toHaveBeenCalledWith('shared');
    expect(postJson).not.toHaveBeenCalled();
  });

  // Breaks on: preselecting for a caller who is not a tenant admin.
  it('is left alone for anyone else', async () => {
    h.status = status({ recorded: false });
    render(<Harness />);
    await new Promise((r) => setTimeout(r, 50));
    expect(preselect).not.toHaveBeenCalled();
    expect(screen.queryByText(/This item names/)).not.toBeInTheDocument();
  });
});

describe('an admin reconnecting', () => {
  // Breaks if the preselect drops the stored database.
  it('keeps the stored database name', async () => {
    h.status = status({
      connection: { family: 'postgres', server: 'shared', database: 'appdb' },
      recorded: false, canConnectExisting: true,
    });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect shared' }));
    await waitFor(() => expect(postJson).toHaveBeenCalled());
    expect(JSON.parse((postJson.mock.calls[0] as any)[1].body).database).toBe('appdb');
  });
});

describe('who connected, and refusals', () => {
  // Breaks on: dropping the line, or the setter's name from it.
  it('names the admin who connected the server', async () => {
    h.status = status({ connectedBy: { setBy: 'admin@loom.test', at: '2026-12-01T00:00:00Z' } });
    render(<Harness />);
    expect(await screen.findByText(/shared was connected by admin@loom\.test/)).toBeInTheDocument();
  });

  // Breaks on: ignoring a refused bind.
  it('shows the server reason on a refusal', async () => {
    postJson.mockResolvedValueOnce({ ok: false, error: 'Needs a tenant admin here.' });
    render(<Harness initial="other" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect other' }));
    expect(await screen.findByText('Needs a tenant admin here.')).toBeInTheDocument();
  });
});
