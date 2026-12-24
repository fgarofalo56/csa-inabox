/**
 * Runs the SQL text of an item (a Slate query, a scorecard metric) for a caller
 * who is not a tenant admin: the same classifier, reader pool and `master`
 * batch as the serverless SQL pool editor (`../[id]/query/route.ts`). The route
 * has authorized the caller on `item`; `surface` words the refusals.
 */
import type { NextResponse } from 'next/server';
import { executeQuery, type QueryResult } from '@/lib/azure/synapse-sql-client';
import { readerBatch, readerTarget, withoutReaderUseMessage } from '@/app/api/items/lakehouse/_lib/query-reader';
import type { QueryScopeSurface } from '@/app/api/items/lakehouse/_lib/query-scope';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { confineToWorkspaceLakehouses, SQL_POOL_EDITOR, SQL_POOL_READER_POOL_PREFIX } from './query-scope';

/** Refusal wording for SQL that an item of another type holds. `where` reads as "this Slate app". */
export function itemSqlSurface(where: string): QueryScopeSurface {
  return {
    ...SQL_POOL_EDITOR,
    lead: `SQL in ${where} runs as one read-only SELECT over the files of the lakehouses in its workspace. `,
    name: where,
    place: where,
  };
}

export type ReaderRun =
  | { refused: { status: number; code?: string; error: string } }
  | { result: QueryResult };

/** Run `sql` over the lakehouses in the item's workspace, or say why it does not run. */
export async function runOverWorkspaceLakehouses(sql: string, item: WorkspaceItem, surface: QueryScopeSurface, timeoutMs: number): Promise<ReaderRun> {
  const response: NextResponse | null = await confineToWorkspaceLakehouses(sql, item, surface);
  if (response) {
    const body = (await response.json()) as { error?: string; code?: string; remediation?: string };
    return { refused: { status: response.status, code: body.code, error: [body.error, body.remediation].filter(Boolean).join(' ') } };
  }
  const result = await executeQuery(readerTarget(SQL_POOL_READER_POOL_PREFIX), readerBatch(sql), timeoutMs);
  return { result: { ...result, messages: withoutReaderUseMessage(result.messages) ?? [] } };
}
