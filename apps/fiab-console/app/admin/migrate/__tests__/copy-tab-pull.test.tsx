/**
 * The Copy in tab on the pull route, the connection dialog the Assess tab opens,
 * and the Translate tab's example SQL.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { assessInventory } from '@/lib/migrate/assessment';
import { translateBatch } from '@/lib/migrate/translate';

const reply = vi.hoisted(() => ({ current: null as any }));
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: async () => ({ ok: true, status: 200, json: async () => reply.current }),
}));
vi.mock('@/lib/api/workspaces', () => ({ listWorkspaces: async () => [], createItem: vi.fn(), updateItem: vi.fn() }));
vi.mock('../snowflake-connection-field', () => ({ SnowflakeConnectionField: () => null }));

import { CopyInTab } from '../copy-tab';
import { SQL_PLACEHOLDER } from '../translate-panel';
import { ConnectionBuilder } from '@/lib/components/connections/connection-builder';

const wrap = (node: React.ReactNode) => render(<FluentProvider theme={webLightTheme}>{node}</FluentProvider>);
afterEach(() => cleanup());

const REPORT = assessInventory({
  sourceType: 'snowflake',
  objects: [{ kind: 'relational-table', name: 'ORDERS', schema: 'S', database: 'SALES' }],
});

const object = (over: Record<string, unknown>) => ({
  source: 'SALES.S.ORDERS', targetTable: 'orders', targetKind: 'lakehouse', status: 'running', rows: 1000,
  activityName: '', ...over,
});

const startWith = async (job: Record<string, unknown>) => {
  reply.current = {
    ok: true,
    job: { migrationId: 'mig1', status: 'running', totals: { objects: 1, succeeded: 0, failed: 0, rows: 0 }, ...job },
  };
  wrap(<CopyInTab report={REPORT} onGoAssess={() => {}} connection={null} onSelectConnection={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Start copy-in' }));
  await screen.findByText('Copy progress');
};

describe('Copy in tab', () => {
  it('describes the internal reader, with progress, notes and the paused reason', async () => {
    await startWith({
      route: 'pull', paused: 'This copy is paused.',
      objects: [
        object({ totalRows: 5000, notes: ['AMOUNT: precision is lost'] }),
        object({ source: 'SALES.S.BIG', status: 'failed', note: 'The table is too large.' }),
      ],
    });
    expect(screen.getByText(/no Data Factory pipeline/)).toBeTruthy();
    expect(screen.queryByText(/ADF Copy pipeline/)).toBeNull();
    expect(screen.getByText('1,000 of 5,000', { exact: false })).toBeTruthy();
    expect(screen.getByText('AMOUNT: precision is lost')).toBeTruthy();
    expect(screen.getByText('The table is too large.')).toBeTruthy();
    expect(screen.getByText('This copy is paused.')).toBeTruthy();
  });

  it('still describes Data Factory for a Data Factory job', async () => {
    await startWith({ pipelineName: 'loom_copyin_x', adfRunId: 'run-1', objects: [object({})] });
    expect(screen.getByText(/ADF Copy pipeline \(real row counts/)).toBeTruthy();
    expect(screen.queryByText(/internal reader writes/)).toBeNull();
  });
});

describe('ConnectionBuilder preferred sign-in method', () => {
  const dialog = (preferred?: string) => wrap(
    <ConnectionBuilder open lockType="snowflake" onClose={() => {}} preferredAuthMethod={preferred} />,
  );

  it('starts on the key pair when the caller asks for it', async () => {
    dialog('key-pair');
    expect(await screen.findByText(/^Private key \(PEM\)/)).toBeTruthy();
  });

  it('is unchanged for a caller that passes nothing', async () => {
    dialog();
    expect(await screen.findByText(/^Password \(/)).toBeTruthy();
    expect(screen.queryByText(/Private key \(PEM\)/)).toBeNull();
  });
});

describe('Translate tab example', () => {
  it('converts, so the example a user copies does not come back needing review', () => {
    const [a] = translateBatch([{ kind: 'sql-view', name: 'x', sql: SQL_PLACEHOLDER, sourceType: 'snowflake', dialect: 'snowflake' }]).artifacts;
    expect(a.verdict).toBe('auto-convertible');
  });
});
