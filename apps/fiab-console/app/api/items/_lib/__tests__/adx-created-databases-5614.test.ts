/**
 * #5614 - eventhouse-created databases are recorded in the server-owned
 * `adxCreatedDatabases` key; the user-writable `state.databases` no longer
 * widens ADX scope. Breaking inputs are named per assertion-design.md.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const SESSION = { claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@loom.test', groups: [] } } as any;
vi.mock('@/lib/auth/session', () => ({ getSession: () => SESSION }));
vi.mock('@/lib/auth/workspace-guard', () => ({ authorizeItemWorkspace: vi.fn(async () => null) }));

const k = vi.hoisted(() => ({
  created: true,
  saved: [] as Array<Record<string, unknown>>,
  deleted: [] as string[],
  existing: [] as Array<{ name: string }>,
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  defaultDatabase: () => 'loomdb_default',
  KustoError: class extends Error { status = 502; },
  listDatabases: vi.fn(async () => k.existing),
  createDatabase: vi.fn(async () => ({ provisioningState: 'Succeeded', id: 'x', created: k.created })),
  saveItemState: vi.fn(async (_i: unknown, patch: Record<string, unknown>) => { k.saved.push(patch); return {}; }),
}));
vi.mock('@/lib/azure/kusto-arm-client', () => ({
  KustoArmError: class extends Error { status = 502; },
  KustoNotConfiguredError: class extends Error { missing: string[] = []; },
  deleteKustoDatabase: vi.fn(async (n: string) => { k.deleted.push(n); return { deleted: true }; }),
}));

const cosmos = vi.hoisted(() => ({ byId: [] as any[] }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: cosmos.byId }) }) },
  }),
}));

import { scopeAdxDatabase, workspaceAdxScope } from '../adx-item-scope';
import { assertNoServerDerivedScopeChange, SERVER_DERIVED_SCOPE_KEYS, ServerOwnedStateError } from '../server-derived-scope';
import { stripCreateState } from '@/lib/azure/auto-bind';
import { POST, DELETE } from '../../eventhouse/[id]/database/route';

const eh = (state: Record<string, unknown>): any =>
  ({ id: 'eh1', itemType: 'eventhouse', workspaceId: 'ws-A', displayName: 'EH One', state });
const post = (body: unknown) => POST({ json: async () => body } as unknown as NextRequest, { params: Promise.resolve({ id: 'eh1' }) });
const del = (name: string) => DELETE(
  { url: `http://x/api?name=${name}` } as unknown as NextRequest, { params: Promise.resolve({ id: 'eh1' }) },
);

beforeEach(() => { k.created = true; k.saved = []; k.deleted = []; k.existing = []; cosmos.byId = []; });

describe('state.databases no longer widens ADX scope', () => {
  it("PATCHed state.databases=['other_ws_db'] is refused 400; a name in the server key is admitted (positive control)", async () => {
    // Breaks if declaredDatabases reads state.databases again: ok would be true.
    const patched = eh({ databases: ['other_ws_db'] });
    const r = await scopeAdxDatabase(patched, 'other_ws_db');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(400);
    expect((await workspaceAdxScope(patched)).has('other_ws_db')).toBe(false);

    const recorded = eh({ adxCreatedDatabases: ['made_here'] });
    const ok = await scopeAdxDatabase(recorded, 'made_here');
    expect(ok.ok && ok.database).toBe('made_here');
  });
});

describe('the key cannot come from a request body', () => {
  it('PATCH introducing or changing adxCreatedDatabases throws ServerOwnedStateError; an unchanged copy passes', () => {
    // Breaks if 'adxCreatedDatabases' is removed from SERVER_DERIVED_SCOPE_KEYS.
    expect(SERVER_DERIVED_SCOPE_KEYS).toContain('adxCreatedDatabases');
    expect(() => assertNoServerDerivedScopeChange({ adxCreatedDatabases: ['victim'] }, {})).toThrow(ServerOwnedStateError);
    expect(() => assertNoServerDerivedScopeChange({ adxCreatedDatabases: ['a', 'victim'] }, { adxCreatedDatabases: ['a'] }))
      .toThrow(ServerOwnedStateError);
    expect(() => assertNoServerDerivedScopeChange({ adxCreatedDatabases: ['a'] }, { adxCreatedDatabases: ['a'] })).not.toThrow();
  });

  it('a create body carrying the key has it stripped; other keys survive', () => {
    // Breaks if the key leaves CREATE_CLEARED_STATE_KEYS.
    const s = stripCreateState('eventhouse', { adxCreatedDatabases: ['victim'], note: 'x' });
    expect(s.adxCreatedDatabases).toBeUndefined();
    expect(s.note).toBe('x');
  });
});

describe('eventhouse [id]/database route', () => {
  it('a real 201 records the name in the server key, and the name is then admitted', async () => {
    cosmos.byId = [eh({})];
    const res = await post({ name: 'fresh_db' });
    expect(res.status).toBe(200);
    expect(k.saved).toHaveLength(1);
    expect(k.saved[0].adxCreatedDatabases).toEqual(['fresh_db']);
    const after = eh({ adxCreatedDatabases: k.saved[0].adxCreatedDatabases });
    const r = await scopeAdxDatabase(after, 'fresh_db');
    expect(r.ok).toBe(true);
  });

  it('a 200 (already existed) records nothing', async () => {
    // Breaks if the `result.created` check is dropped: saved would have 1 entry.
    cosmos.byId = [eh({})];
    k.created = false;
    const res = await post({ name: 'fresh_db' });
    expect(res.status).toBe(200);
    expect(k.saved).toHaveLength(0);
  });

  it('DELETE removes the name from the server key', async () => {
    cosmos.byId = [eh({ adxCreatedDatabases: ['keep_db', 'gone_db'] })];
    const res = await del('gone_db');
    expect(res.status).toBe(200);
    expect(k.deleted).toEqual(['gone_db']);
    expect(k.saved[0].adxCreatedDatabases).toEqual(['keep_db']);
  });
});
