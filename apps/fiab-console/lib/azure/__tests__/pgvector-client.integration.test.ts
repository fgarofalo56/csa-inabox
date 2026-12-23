/**
 * The pgvector client's SQL against a real PostgreSQL with the `vector`
 * extension. OPT-IN: skipped unless LOOM_TEST_PGVECTOR_URL names a THROWAWAY
 * database, because it creates and drops tables. No CI job sets it.
 *
 *   docker run -d --rm --name loom-pgvector-it -e POSTGRES_HOST_AUTH_METHOD=trust \
 *     -p 127.0.0.1:55439:5432 pgvector/pgvector:pg16
 *   LOOM_TEST_PGVECTOR_URL=postgres://postgres@127.0.0.1:55439/postgres \
 *     npx vitest run lib/azure/__tests__/pgvector-client.integration
 *
 * Only the connection is replaced (the real one needs an Entra token and TLS);
 * every statement is the client's own.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const URL_ = process.env.LOOM_TEST_PGVECTOR_URL;

vi.mock('@/lib/azure/postgres-flex-client', async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  return {
    ...actual,
    executePostgresBatch: async (_h: string, _d: string, statements: { sql: string; params?: unknown[] }[]) => {
      const { Client } = await import('pg');
      const client = new Client({ connectionString: process.env.LOOM_TEST_PGVECTOR_URL });
      try {
        await client.connect();
        const out = [];
        for (const st of statements) {
          const res = st.params?.length
            ? await client.query(st.sql, st.params as any[])
            : await client.query(st.sql);
          const columns = (res.fields || []).map((f) => f.name);
          out.push({ columns, rows: (res.rows || []).map((r: any) => columns.map((c) => r[c])) });
        }
        return out;
      } catch (e: any) {
        throw new actual.PostgresError(e?.message || String(e), 502, e?.code);
      } finally {
        await client.end().catch(() => {});
      }
    },
  };
});

import { executePostgresBatch } from '@/lib/azure/postgres-flex-client';
import {
  createPgVectorIndex, getPgVectorSchema, pgVectorSearch, upsertPgVectorDocs,
} from '../pgvector-client';

const sql = async (text: string) => (await executePostgresBatch('', '', [{ sql: text }]))[0];
const count = async (from: string) => Number((await sql(`SELECT count(*) FROM ${from}`)).rows[0][0]);

const create = (table: string, algorithm: 'hnsw' | 'exhaustiveKnn' = 'hnsw') =>
  createPgVectorIndex({ table, dim: 3, metric: 'cosine', algorithm });
const upsert = (table: string) =>
  upsertPgVectorDocs({ table, documents: [{ id: '1', content: 'a', embedding: [1, 0, 0], tag: 't' }] });
const search = (table: string) => pgVectorSearch({ table, vector: [1, 0, 0], k: 1, metric: 'cosine' });

async function cleanup() {
  await sql('DROP VIEW IF EXISTS loom_it_view');
  await sql('DROP TABLE IF EXISTS loom_it_store, loom_it_exact, loom_it_other, "Loom_It_Mixed", loom_it_away');
  await sql('DROP SCHEMA IF EXISTS loom_it_schema CASCADE');
}

describe.skipIf(!URL_)('pgvector client on a real PostgreSQL (set LOOM_TEST_PGVECTOR_URL to run)', () => {
  beforeAll(async () => {
    await sql('CREATE EXTENSION IF NOT EXISTS vector');
    await cleanup();
  });
  afterAll(cleanup);

  it.each([['loom_it_store', 'hnsw'], ['loom_it_exact', 'exhaustiveKnn']] as const)(
    'creates, reads, writes and searches %s (%s)', async (table, algorithm) => {
      const made = await create(table, algorithm);
      expect(made?.fields.map((f) => [f.name, f.type, f.key])).toEqual([
        ['id', 'text', true], ['content', 'text', false], ['metadata', 'jsonb', false], ['embedding', 'vector(3)', false],
      ]);
      expect((await create(table, algorithm))?.name).toBe(table);
      expect((await upsert(table)).uploaded).toBe(1);
      expect((await upsert(table)).uploaded).toBe(1);
      expect((await search(table)).value.map((r) => r.id)).toEqual(['1']);
    });

  it('reports a missing table as absent', async () => {
    await expect(getPgVectorSchema('loom_it_missing')).resolves.toBeNull();
    await expect(upsert('loom_it_missing')).rejects.toThrow(/does not exist/);
    await expect(search('loom_it_missing')).rejects.toThrow(/does not exist/);
  });

  it('refuses a view with the same columns', async () => {
    await create('loom_it_store');
    await sql('CREATE VIEW loom_it_view AS SELECT * FROM loom_it_store');
    for (const call of [getPgVectorSchema, create, upsert, search]) {
      await expect(call('loom_it_view')).rejects.toMatchObject({ status: 403 });
    }
  });

  it('refuses a table of another shape and leaves it alone', async () => {
    await sql('CREATE TABLE loom_it_other (id text PRIMARY KEY, content text, owner text)');
    for (const call of [getPgVectorSchema, create, upsert, search]) {
      await expect(call('loom_it_other')).rejects.toMatchObject({ status: 403 });
    }
    expect(await count('loom_it_other')).toBe(0);
  });

  it('keeps the case of a mixed-case name', async () => {
    expect((await create('Loom_It_Mixed'))?.fields).toHaveLength(4);
    await upsert('Loom_It_Mixed');
    expect((await search('Loom_It_Mixed')).value).toHaveLength(1);
    await expect(getPgVectorSchema('loom_it_mixed')).resolves.toBeNull();
  });

  it('does not reach a table outside the search path', async () => {
    await sql('CREATE SCHEMA loom_it_schema');
    await sql('CREATE TABLE loom_it_schema.loom_it_away (id text PRIMARY KEY, content text, metadata jsonb, embedding vector(3))');
    await expect(getPgVectorSchema('loom_it_away')).resolves.toBeNull();
    await expect(upsert('loom_it_away')).rejects.toThrow(/does not exist/);
    await expect(search('loom_it_away')).rejects.toThrow(/does not exist/);
    await expect(getPgVectorSchema('loom_it_schema.loom_it_away')).rejects.toThrow(/Invalid identifier/);
    await create('loom_it_away');
    await upsert('loom_it_away');
    expect(await count('public.loom_it_away')).toBe(1);
    expect(await count('loom_it_schema.loom_it_away')).toBe(0);
  });
});
