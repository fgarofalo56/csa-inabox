/** @vitest-environment jsdom */
/** Editing an alert rule whose query the caller may not read. */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

vi.mock('@/lib/components/editor/monaco-textarea', () => ({
  MonacoTextarea: ({ value, ariaLabel }: { value: string; ariaLabel: string }) => <textarea aria-label={ariaLabel} value={value} readOnly />,
}));
vi.mock('@/lib/client-fetch', () => ({ clientFetch: async () => Response.json({ ok: true, actionGroups: [] }) }));

import { MonitorAlertEditor } from '../monitor-alert-editor';

const open = (rule: object | null) => render(
  <FluentProvider theme={webLightTheme}>
    <MonitorAlertEditor open onOpenChange={() => undefined} rule={rule as any} onSaved={() => undefined} />
  </FluentProvider>,
);

describe('MonitorAlertEditor', () => {
  it('says that the query is hidden, and offers no query and no Save', async () => {
    // Breaking input: the default query in place of the hidden one, which a Save would write.
    open({ name: 'r1', threshold: 3 });
    expect(await screen.findByText('You cannot see this query')).toBeTruthy();
    expect(screen.queryByLabelText('Alert KQL query')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
  });

  it('shows a query that came with the rule, with Save', async () => {
    open({ name: 'r1', query: 'Heartbeat | count', threshold: 3 });
    expect((await screen.findByLabelText('Alert KQL query') as HTMLTextAreaElement).value).toBe('Heartbeat | count');
    expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText('You cannot see this query')).toBeNull();
  });

  it('starts a new rule with the default query', async () => {
    open(null);
    expect((await screen.findByLabelText('Alert KQL query') as HTMLTextAreaElement).value).not.toBe('');
    expect(screen.getByRole('button', { name: 'Create alert rule' })).toBeTruthy();
  });
});
