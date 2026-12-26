/** The query of an alert rule, when who may read it cannot be looked up. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: async (): Promise<object | null> => ({}), records: async (): Promise<Set<string>> => new Set() }));
vi.mock('@/lib/auth/dlz-gate', () => ({ denyIfNoDlzAccess: () => h.role() }));
vi.mock('@/lib/api/recorded-object-access', () => ({ readableRecords: () => h.records() }));

import { withReadableQueries } from '@/lib/api/alert-queries';
import { objectRef } from '@/lib/azure/created-objects';

const session = { claims: { oid: 'u' } } as any;
const rules = [{ name: 'a', query: 'A | count', severity: 1 }, { name: 'b', query: 'B | count', severity: 2 }];
const broken = async (): Promise<never> => { throw new Error('store down\nFAKE LOG LINE'); };

afterEach(() => { h.role = async () => ({}); h.records = async () => new Set(); vi.restoreAllMocks(); });

describe('withReadableQueries', () => {
  it.each(['records', 'role'] as const)('lists the rules without their query when the %s lookup fails', async (which) => {
    // Breaking inputs: a failure that fails the whole list, or that shows the queries.
    h[which] = broken;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const listed = await withReadableQueries(session, rules);
    expect(listed).toEqual([{ name: 'a', query: undefined, severity: 1 }, { name: 'b', query: undefined, severity: 2 }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1])).not.toContain('\n');
  });

  it('shows the query of a rule the caller\'s item created', async () => {
    h.records = async () => new Set([objectRef('alert', 'b')]);
    expect((await withReadableQueries(session, rules)).map((r) => r.query)).toEqual([undefined, 'B | count']);
  });
});
