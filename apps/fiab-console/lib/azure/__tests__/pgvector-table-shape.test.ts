/**
 * The pgvector client reads and writes vector store tables only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ run: vi.fn(), columns: [] as [string, string, boolean][] }));
vi.mock('@/lib/azure/postgres-flex-client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  executePostgresBatch: h.run,
}));

import {
  createPgVectorIndex, getPgVectorSchema, pgVectorSearch, upsertPgVectorDocs,
} from '../pgvector-client';

const STORE: [string, string, boolean][] = [
  ['id', 'text', true], ['content', 'text', false], ['metadata', 'jsonb', false], ['embedding', 'vector(3)', false],
];
/** Every statement sent that was not the schema read. */
const others = () => h.run.mock.calls
  .flatMap((c) => c[2] as { sql: string }[])
  .filter((s) => !s.sql.includes('pg_attribute'));

beforeEach(() => {
  h.columns = STORE;
  h.run.mockReset().mockImplementation(async (_h: string, _d: string, stmts: { sql: string }[]) =>
    stmts.map((s) => (s.sql.includes('pg_attribute')
      ? { columns: ['column_name', 'data_type', 'is_key'], rows: h.columns }
      : { columns: [], rows: [] })));
});

const CALLS: [string, () => Promise<unknown>][] = [
  ['read', () => getPgVectorSchema('t')],
  ['create', () => createPgVectorIndex({ table: 't', dim: 3, metric: 'cosine', algorithm: 'hnsw' })],
  ['upsert', () => upsertPgVectorDocs({ table: 't', documents: [{ id: '1' }] })],
  ['search', () => pgVectorSearch({ table: 't', vector: [1, 0, 0], k: 1, metric: 'cosine' })],
];
const OTHER_SHAPES: [string, [string, string, boolean][]][] = [
  ['other columns', [['id', 'text', true], ['name', 'text', false]]],
  ['an extra column', [...STORE, ['owner', 'text', false]]],
  ['no primary key', [['id', 'text', false], ...STORE.slice(1)]],
  ['a plain array embedding', [...STORE.slice(0, 3), ['embedding', 'real[]', false]]],
  ['a numeric id', [['id', 'bigint', true], ...STORE.slice(1)]],
  ['text metadata', [STORE[0], STORE[1], ['metadata', 'text', false], STORE[3]]],
];

describe('pgvector table shape', () => {
  // Breaks on: a call that reaches its statement without the check, or a check
  // that accepts the named difference.
  it.each(CALLS.flatMap(([op, call]) => OTHER_SHAPES.map(([what, cols]) => [op, what, call, cols] as const)))(
    '%s refuses a table with %s', async (_op, _what, call, cols) => {
      h.columns = cols;
      await expect(call()).rejects.toMatchObject({ status: 403 });
      expect(others()).toEqual([]);
    });

  // Positive controls. Break on: refusing the store's own table or a new one.
  it.each(CALLS)('%s serves a vector store table', async (_op, call) => {
    await expect(call()).resolves.toBeDefined();
  });

  // Text only: the database is mocked here, so this cannot show the SQL runs.
  // It pins the one form known to fail (`ANY` over a subquery returning an array).
  // Running it for real is pgvector-client.integration.test.ts (opt-in).
  it('reads the primary key through EXISTS over conkey', async () => {
    await getPgVectorSchema('t');
    const [{ sql }] = h.run.mock.calls[0][2] as { sql: string }[];
    expect(sql).toContain('AND a.attnum = ANY(k.conkey)) AS is_key');
    expect(sql).not.toMatch(/ANY\(\(SELECT/);
  });

  it('creates a table that does not exist yet', async () => {
    h.columns = [];
    await createPgVectorIndex({ table: 't', dim: 3, metric: 'cosine', algorithm: 'hnsw' });
    expect(others().some((s) => s.sql.startsWith('CREATE TABLE'))).toBe(true);
  });
});
