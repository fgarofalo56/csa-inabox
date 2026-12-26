import type { NextResponse } from 'next/server';
import { apiError } from '@/lib/api/respond';
import { NoUsableWarehouseError } from '@/lib/api/databricks-access';
import { dropShortcutObject } from '@/lib/azure/shortcut-client';

/** The answer when the table of a shortcut cannot be dropped for want of a SQL warehouse. */
export const shortcutKept = (e: NoUsableWarehouseError): NextResponse =>
  apiError(`The shortcut was kept, because its table could not be dropped. ${e.message}`, 403, { code: e.code });

/**
 * Drop the table or view of a shortcut before its row is deleted. Returns the
 * refusal when the caller may use no SQL warehouse: the row stays then, so that
 * the table is not left behind without one. A table that is already gone, or an
 * engine that does not answer, does not keep the row.
 */
export async function dropBeforeRow(args: Parameters<typeof dropShortcutObject>[0]): Promise<NextResponse | null> {
  try {
    await dropShortcutObject(args);
  } catch (e) {
    if (e instanceof NoUsableWarehouseError) return shortcutKept(e);
  }
  return null;
}
