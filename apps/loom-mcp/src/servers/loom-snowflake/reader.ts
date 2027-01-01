/**
 * One read op against a Snowflake account, through the console's
 * `POST /api/migrate/snowflake` (contract: `apps/loom-migrate/README.md`).
 */
import { LoomApiError } from '@csa-loom/sdk';
import type { QueryResult } from '@csa-loom/sdk';
import type { AuthContext } from '../../core/types.js';
import { capResult, MAX_ROWS_HARD } from '../loom-query/guards.js';
import { consoleOk, isObject, type Json } from './console.js';

export const SNOWFLAKE_ROUTE = '/api/migrate/snowflake';
/** The console route allows itself 90 s; waiting less would drop a slow read. */
export const READER_TIMEOUT_MS = 95_000;

export interface Table {
  columns: Array<{ name: string; type?: string }>;
  rows: unknown[][];
  truncated: boolean;
  cappedBy?: string;
  [extra: string]: unknown;
}

export async function readerOp(
  auth: AuthContext,
  connectionId: string,
  op: string,
  params: Json = {},
): Promise<{ data: Json; truncated: boolean; cappedBy?: string }> {
  const sent = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
  const body = await consoleOk(auth, 'POST', SNOWFLAKE_ROUTE, { connectionId, op, ...sent }, READER_TIMEOUT_MS);
  if (!isObject(body.data)) {
    throw new LoomApiError(`POST ${SNOWFLAKE_ROUTE} answered ok with no data.`, 502, 'unexpected_response');
  }
  return {
    data: body.data,
    truncated: body.truncated === true,
    ...(typeof body.cappedBy === 'string' ? { cappedBy: body.cappedBy } : {}),
  };
}

/** An op whose data is one table. A reply with no `rows` is an error, not "empty". */
export async function readerTable(
  auth: AuthContext,
  connectionId: string,
  op: string,
  params: Json = {},
): Promise<Table> {
  const { data, truncated, cappedBy } = await readerOp(auth, connectionId, op, params);
  if (!Array.isArray(data.rows) || !Array.isArray(data.columns)) {
    throw new LoomApiError(`The Snowflake "${op}" reply carried no rows.`, 502, 'unexpected_response');
  }
  return { ...(data as unknown as Table), truncated, ...(cappedBy ? { cappedBy } : {}) };
}

/** The index of a named column, or an error naming it. */
export function column(table: Pick<Table, 'columns'>, name: string): number {
  const i = table.columns.findIndex((c) => String(c.name).toUpperCase() === name);
  if (i < 0) throw new LoomApiError(`The reply has no ${name} column.`, 502, 'unexpected_response');
  return i;
}

/** The same row and byte caps `loom-query` enforces; the reader's own flags are kept. */
export function capped(table: Table, maxRows: number = MAX_ROWS_HARD): { data: unknown; count: number | undefined } {
  return capResult(table as unknown as QueryResult, maxRows);
}

/** Sectioned ops (`policies`, `tags`, ...): cap each section that has rows. */
export function cappedSections(sections: unknown): { sections: Json; count: number } {
  if (!isObject(sections)) {
    throw new LoomApiError('The Snowflake reply carried no sections.', 502, 'unexpected_response');
  }
  const out: Json = {};
  let count = 0;
  for (const [name, section] of Object.entries(sections)) {
    if (isObject(section) && section.ok === true && Array.isArray(section.rows)) {
      const result = capped(section as unknown as Table);
      out[name] = result.data;
      count += result.count ?? 0;
    } else {
      // A failed section keeps its error and gets no rows.
      out[name] = section;
    }
  }
  return { sections: out, count };
}
