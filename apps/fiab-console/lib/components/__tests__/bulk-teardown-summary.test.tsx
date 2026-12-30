/** @vitest-environment jsdom */
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { BulkTeardownSummary, teardownFailures } from '../bulk-teardown-summary';

const outcome = (resources: unknown[]) => ({ ws1: [{ itemId: 'i', displayName: 'n', itemType: 'lakehouse', resources }] }) as any;

describe('BulkTeardownSummary', () => {
  it('names a resource that is still in Azure, with the reason', () => {
    const t = outcome([
      { kind: 'adf-pipeline', ref: 'p1', result: 'deleted' },
      { kind: 'adls-path', ref: 'landing/lakehouses/x', result: 'error', error: 'The request URI is invalid.' },
      { kind: 'event-hub', ref: 'h1', result: 'skipped', error: 'shared' },
    ]);
    // Fails if errors are only counted, or if skipped rows count as failures.
    expect(teardownFailures(t).map((r) => r.ref)).toEqual(['landing/lakehouses/x']);
    const text = render(<BulkTeardownSummary teardown={t} />).container.textContent;
    expect(text).toContain('1 deleted, 1 retained, 1 failed.');
    expect(text).toContain('Still in Azure: adls-path landing/lakehouses/x (The request URI is invalid.).');
  });

  it('adds no failure text when everything was removed', () => {
    const t = outcome([{ kind: 'adf-pipeline', ref: 'p1', result: 'deleted' }]);
    expect(teardownFailures(t)).toEqual([]);
    expect(render(<BulkTeardownSummary teardown={t} />).container.textContent?.trim()).toBe('Azure teardown: 1 deleted.');
  });

  it('shows nothing when Azure was left alone', () => {
    expect(render(<BulkTeardownSummary teardown={undefined} />).container.textContent).toBe('');
  });
});
