/** A new item starts with no record of PostgreSQL servers. */
import { describe, it, expect } from 'vitest';
import { stripCreateState } from '../auto-bind';

describe('stripCreateState', () => {
  // Breaks if 'postgresBinding' leaves CREATE_CLEARED_STATE_KEYS: a copy or
  // import would carry another item's servers.
  it.each(['postgres-flexible-server', 'azure-sql-database'])('drops the record from a new %s', (itemType) => {
    const out = stripCreateState(itemType, {
      connection: { server: 'shared' },
      postgresBinding: { connected: { server: 'shared', id: '/x' } },
    });
    expect(out).toEqual({ connection: { server: 'shared' } });
  });
});
