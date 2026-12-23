/**
 * The DAB item a source-introspection request is for, and whether that item may
 * use the SQL database the request names.
 */
import type { NextResponse } from 'next/server';
import { apiError, apiNotFound } from '@/lib/api/respond';
import { denyItemSqlTarget } from '@/lib/api/sql-refusal';
import type { SessionPayload } from '@/lib/auth/session';
import { loadOwnedItem } from '../../items/_lib/item-crud';

export async function denyDabSqlSource(
  session: SessionPayload,
  itemId: string | null,
  server: string,
  database: string,
): Promise<NextResponse | null> {
  if (!itemId) return apiError('itemId is required: open the Data API item first.', 400);
  const item = await loadOwnedItem(itemId, 'data-api-builder', session.claims.oid, { session, allowReadRoles: true });
  if (!item) return apiNotFound('Data API item not found');
  return denyItemSqlTarget(session, item, server, database);
}
