/** The approvers of a stage and the values of its rules are picked, not typed as ids. */
import { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { installFetchMock } from '@/lib/editors/__tests__/test-helpers';
import { ApproversField, type Approver } from '../approvers-field';
import { StageRuleValue, RULE_RESOURCE } from '../stage-rule-value';
import { AZURE_BACKED_FIELDS } from '@/lib/components/azure/azure-backed-field';
import { changeError } from '@/lib/util/change-request';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const PEOPLE = '/api/admin/permissions/principals';

function mountApprovers(start: Approver[], seen: (a: Approver[]) => void) {
  function Host() {
    const [list, setList] = useState(start);
    return <ApproversField approvers={list} onChange={(next) => { seen(next); setList(next); }} />;
  }
  return render(<FluentProvider theme={webLightTheme}><Host /></FluentProvider>);
}

describe('ApproversField', () => {
  it('adds a person and a group with their directory name, once each', async () => {
    installFetchMock({
      [PEOPLE]: (url: string) => (url.includes('kind=group')
        ? { ok: true, results: [{ id: 'g-1', displayName: 'Release managers' }] }
        : { ok: true, results: [{ id: 'u-1', upn: 'ada@contoso.com', displayName: 'Ada' }] }),
    });
    const seen = vi.fn();
    mountApprovers([], seen);
    fireEvent.change(screen.getByPlaceholderText('Search by name or UPN…'), { target: { value: 'ada' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Add Ada' }, { timeout: 5000 }));
    expect(seen).toHaveBeenLastCalledWith([{ id: 'u-1', type: 'user', displayName: 'Ada' }]);
    fireEvent.change(screen.getByPlaceholderText(/Search Entra security groups/), { target: { value: 'release' } });
    fireEvent.click(await screen.findByText('Release managers', undefined, { timeout: 5000 }));
    const both = [{ id: 'u-1', type: 'user', displayName: 'Ada' }, { id: 'g-1', type: 'group', displayName: 'Release managers' }];
    expect(seen).toHaveBeenLastCalledWith(both);
    const calls = seen.mock.calls.length;
    fireEvent.change(screen.getByPlaceholderText('Search by name or UPN…'), { target: { value: 'ada ' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Add Ada' }, { timeout: 5000 }));
    expect(seen.mock.calls.length).toBe(calls);
  }, 20000);

  it('takes a pasted object id when the directory cannot be searched', () => {
    installFetchMock({ [PEOPLE]: () => ({ ok: false, error: 'no access' }) });
    const seen = vi.fn();
    mountApprovers([], seen);
    const id = '11111111-2222-3333-4444-555555555555';
    fireEvent.change(screen.getByPlaceholderText('Search by name or UPN…'), { target: { value: id } });
    expect(seen).toHaveBeenCalledWith([{ id, type: 'user', displayName: id }]);
  });

  it('removes the approver of that row only', () => {
    installFetchMock({});
    const seen = vi.fn();
    mountApprovers([{ id: 'a', type: 'user', displayName: 'A' }, { id: 'b', type: 'group', displayName: 'B' }], seen);
    fireEvent.click(screen.getByRole('button', { name: 'Remove approver 1' }));
    expect(seen).toHaveBeenCalledWith([{ id: 'b', type: 'group', displayName: 'B' }]);
  });
});

describe('StageRuleValue', () => {
  it('has a known picker for each resource key', () => {
    for (const kind of Object.values(RULE_RESOURCE)) expect(Object.hasOwn(AZURE_BACKED_FIELDS, kind), kind).toBe(true);
  });

  it('types a database name, and picks a server', () => {
    installFetchMock({});
    const onChange = vi.fn();
    const { rerender } = render(<FluentProvider theme={webLightTheme}><StageRuleValue ruleKey="warehouseDatabase" value="" onChange={onChange} /></FluentProvider>);
    fireEvent.change(screen.getByRole('textbox', { name: 'Database name' }), { target: { value: 'sales' } });
    expect(onChange).toHaveBeenCalledWith('sales');
    rerender(<FluentProvider theme={webLightTheme}><StageRuleValue ruleKey="warehouseServer" value="" onChange={onChange} /></FluentProvider>);
    expect(screen.queryByRole('textbox', { name: 'Database name' })).toBeNull();
    expect(screen.getAllByText('SQL server / endpoint').length).toBeGreaterThan(0);
  });
});

describe('changeError', () => {
  it('returns the refusal of a change, and null when it was made', async () => {
    const answers = [{ ok: false, error: 'tenant admin only' }, { ok: true }];
    installFetchMock({ '/api/x': () => answers.shift() });
    expect(await changeError('/api/x', 'DELETE')).toContain('tenant admin only');
    await waitFor(async () => expect(await changeError('/api/x', 'DELETE')).toBeNull());
  });
});
