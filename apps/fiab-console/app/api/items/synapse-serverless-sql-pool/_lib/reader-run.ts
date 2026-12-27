/**
 * Runs the SQL text of an item (a Slate query, a scorecard metric) for a caller
 * who may not run any other SQL there: the same classifier, reader pool and `master`
 * batch as the serverless SQL pool editor (`../[id]/query/route.ts`). The route
 * has authorized the caller on `item`; `surface` words the refusals.
 *
 * The item holds text that others can edit, so the caller reads only the
 * lakehouses they can open themselves, and no named table or view but those of
 * INFORMATION_SCHEMA.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { tsqlNamedTables } from '@/lib/sql/tsql-named-tables';
import { executeQuery, type QueryResult } from '@/lib/azure/synapse-sql-client';
import { readerBatch, readerTarget, withoutReaderUseMessage } from '@/app/api/items/lakehouse/_lib/query-reader';
import type { QueryScopeSurface } from '@/app/api/items/lakehouse/_lib/query-scope';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { confineToWorkspaceLakehouses, SQL_POOL_EDITOR, SQL_POOL_READER_POOL_PREFIX } from './query-scope';

/** Refusal wording for SQL that an item of another type holds. `where` reads as "this Slate app", `who` can run other queries. */
export function itemSqlSurface(where: string, who?: string): QueryScopeSurface {
  return {
    ...SQL_POOL_EDITOR,
    lead: `SQL in ${where} runs as one read-only SELECT over the files of the lakehouses in its workspace. `,
    name: where,
    place: where,
    who,
  };
}

export type ReaderRun =
  | { refused: { status: number; code?: string; error: string } }
  | { result: QueryResult };

/** Why `sql` may not run over the lakehouses in the item's workspace that `session` can open, or null. */
export async function refuseItemSql(
  sql: string, item: WorkspaceItem, session: SessionPayload, surface: QueryScopeSurface,
): Promise<Extract<ReaderRun, { refused: unknown }>['refused'] | null> {
  const response: NextResponse | null = await confineToWorkspaceLakehouses(sql, item, surface, session);
  if (response) {
    const body = (await response.json()) as { error?: string; code?: string; remediation?: string };
    return { status: response.status, code: body.code, error: [body.error, body.remediation].filter(Boolean).join(' ') };
  }
  const named = tsqlNamedTables(sql);
  const table = named.tables.find((t) => !/^information_schema\.[^.]+$/.test(t));
  if (named.problem || table) {
    return {
      status: 403, code: 'named_table',
      error: `${named.problem ? `Loom cannot tell which tables this query reads (${named.problem}).` : `This query reads "${table}".`} `
        + `SQL in ${surface.place} reads files with OPENROWSET, its own WITH queries and INFORMATION_SCHEMA. ${surface.who ?? 'A tenant admin'} can run other queries.`,
    };
  }
  return null;
}

/** Run `sql` over the lakehouses in the item's workspace, or say why it does not run. */
export async function runOverWorkspaceLakehouses(
  sql: string, item: WorkspaceItem, session: SessionPayload, surface: QueryScopeSurface, timeoutMs: number,
): Promise<ReaderRun> {
  const refused = await refuseItemSql(sql, item, session, surface);
  if (refused) return { refused };
  const result = await executeQuery(readerTarget(SQL_POOL_READER_POOL_PREFIX), readerBatch(sql), timeoutMs);
  return { result: { ...result, messages: withoutReaderUseMessage(result.messages) ?? [] } };
}
