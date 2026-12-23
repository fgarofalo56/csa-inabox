/** `state.sqlBinding`, the record of databases an item may use, is server-owned. */
import { describe, expect, it } from 'vitest';
import { assertNoServerDerivedScopeChange, carryServerDerivedScope } from '../server-derived-scope';
import { stripCreateState } from '@/lib/azure/auto-bind';

const mine = { sqlBinding: { connected: [{ host: 'mine.database.windows.net', database: 'app' }] } };
const other = { sqlBinding: { connected: [{ host: 'mine.database.windows.net', database: 'payroll' }] } };

describe('state.sqlBinding is written only by the server', () => {
  // Each breaks if 'sqlBinding' leaves SERVER_DERIVED_SCOPE_KEYS.
  it('refuses a generic update that changes or introduces it', () => {
    expect(() => assertNoServerDerivedScopeChange(other, mine)).toThrow(/state\.sqlBinding/);
    expect(() => assertNoServerDerivedScopeChange(other, {})).toThrow(/state\.sqlBinding/);
    expect(() => assertNoServerDerivedScopeChange(other, undefined)).toThrow(/state\.sqlBinding/);
    expect(() => assertNoServerDerivedScopeChange(mine, mine)).not.toThrow();
  });

  it('keeps the target item\'s own record through a copy, import or restore', () => {
    expect(carryServerDerivedScope({ ...other, note: 'n' }, mine)).toEqual({ ...mine, note: 'n' });
    expect(carryServerDerivedScope({ ...other, note: 'n' }, {})).toEqual({ note: 'n' });
  });

  // Breaks if 'sqlBinding' leaves CREATE_CLEARED_STATE_KEYS.
  it.each(['azure-sql-database', 'mirrored-database', 'paginated-report'])('drops it from a new %s', (type) => {
    const kept = stripCreateState(type, { ...other, note: 'n' });
    expect(kept).toMatchObject({ note: 'n' });
    expect(kept).not.toHaveProperty('sqlBinding');
  });
});
