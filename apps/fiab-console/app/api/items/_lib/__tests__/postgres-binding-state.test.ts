/**
 * `state.lakebase` is server-owned, and a PostgreSQL item cannot be pointed at
 * a platform server.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertNoServerDerivedScopeChange, carryServerDerivedScope } from '../server-derived-scope';
import { admitGovernedServer } from '../sql-server-scope';
import { stripCreateState } from '@/lib/azure/auto-bind';

const mine = { lakebase: { server: { name: 'mine' } } };
const other = { lakebase: { server: { name: 'other' } } };

describe('state.lakebase is written only by the server', () => {
  // Each breaks if 'lakebase' leaves SERVER_DERIVED_SCOPE_KEYS.
  it('refuses a generic update that changes or introduces it', () => {
    expect(() => assertNoServerDerivedScopeChange(other, mine)).toThrow(/state\.lakebase/);
    expect(() => assertNoServerDerivedScopeChange(other, {})).toThrow(/state\.lakebase/);
    expect(() => assertNoServerDerivedScopeChange(other, undefined)).toThrow(/state\.lakebase/);
    expect(() => assertNoServerDerivedScopeChange(mine, mine)).not.toThrow();
  });

  it('keeps the target item\'s own binding through a copy, import or restore', () => {
    expect(carryServerDerivedScope({ ...other, note: 'n' }, mine)).toEqual({ ...mine, note: 'n' });
    expect(carryServerDerivedScope({ ...other, note: 'n' }, {})).toEqual({ note: 'n' });
  });

  // Breaks if 'lakebase' leaves CREATE_CLEARED_STATE_KEYS.
  it('drops it from a new item', () => {
    expect(stripCreateState('lakebase-postgres', { ...other, note: 'n' })).toEqual({ note: 'n' });
  });
});

describe('a PostgreSQL item cannot name a platform server', () => {
  const saved = process.env.LOOM_SUBSCRIPTION_ID;
  beforeEach(() => { process.env.LOOM_SUBSCRIPTION_ID = 'sub-admin'; });
  afterEach(() => {
    if (saved === undefined) delete process.env.LOOM_SUBSCRIPTION_ID; else process.env.LOOM_SUBSCRIPTION_ID = saved;
  });

  const id = '/subscriptions/sub-admin/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/';

  it.each(['psql-loom-unity-a1', `${id}psql-loom-airflow-a1`])('refuses %s', (ref) => {
    expect(admitGovernedServer(ref, 'postgres')).toMatchObject({ ok: false, code: 'platform_server' });
  });

  it('admits an ordinary server, and leaves Azure SQL names alone', () => {
    expect(admitGovernedServer(`${id}app-db`, 'postgres').ok).toBe(true);
    expect(admitGovernedServer('psql-loom-unity-a1', 'sql').ok).toBe(true);
  });
});
