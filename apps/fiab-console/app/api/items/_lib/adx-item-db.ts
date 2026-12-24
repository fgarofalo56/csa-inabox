/**
 * #5614 - the one way an `items/<type>/[id]/**` route that runs KQL (query or
 * management command) decides WHICH database it runs against.
 *
 * Every route that executes KQL runs two steps. In the route itself,
 * `guardAdxItemRequest` authorizes the caller on the route item and resolves
 * the database from it (never from the request). Then
 * {@link scopeRequestedDatabase} accepts a request-named database only when it
 * IS the item's own database (or one the item itself declares); any other,
 * including a same-workspace sibling's, is refused with 400 and a message that
 * says what the item queries.
 *
 * The KQL text is then checked with {@link refuseOtherDatabaseKql}: a
 * reference to any database other than the resolved one is refused.
 */
import { NextResponse } from 'next/server';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import type { SessionPayload } from '@/lib/auth/session';
import { otherDatabaseReference } from '@/lib/azure/kql-database-reference';
import { admitCallerCommand } from '@/lib/azure/kql-source-guard';
import { scopeAdxDatabase, type AdxItemContext, type AdxScopedDatabase } from './adx-item-scope';

/**
 * Step 2 of 2 (step 1 is `guardAdxItemRequest` in the route itself, so the
 * route-guard checker sees the authorization): admit the caller-named database
 * (a body / query / saved-query value) against the item's own database.
 * Absent -> the item's own resolved database. Another workspace's database ->
 * 403; any other database or a malformed name -> 400, with a message that says so.
 */
export async function scopeRequestedDatabase(
  ctx: AdxItemContext,
  requested: unknown,
): Promise<{ database: AdxScopedDatabase; res?: undefined } | { database?: undefined; res: NextResponse }> {
  if (typeof requested !== 'string' || !requested.trim()) return { database: ctx.database };
  const scoped = await scopeAdxDatabase(ctx.item, requested);
  if (!scoped.ok) return { res: NextResponse.json({ ok: false, error: scoped.error }, { status: scoped.status }) };
  return { database: scoped.database };
}

/**
 * For routes whose KQL legitimately READS from a source database named by the
 * item's model (a twin's bound source tables): admit each named database
 * through `scopeAdxDatabase` (bound to THIS workspace only) and return the set
 * of names the KQL text may then reference (the resolved database + those).
 */
export async function admitSourceDatabases(
  ctx: AdxItemContext,
  database: string,
  names: Array<string | undefined | null>,
): Promise<{ allowed: Set<string>; res?: undefined } | { allowed?: undefined; res: NextResponse }> {
  const allowed = new Set<string>([database]);
  for (const raw of names) {
    const n = typeof raw === 'string' ? raw.trim() : '';
    if (!n || allowed.has(n)) continue;
    const scoped = await scopeAdxDatabase(ctx.item, n);
    if (!scoped.ok) return { res: NextResponse.json({ ok: false, error: scoped.error }, { status: scoped.status }) };
    allowed.add(scoped.database);
  }
  return { allowed };
}

/**
 * 403 when `kql` references a database other than `allowed` (the resolved
 * database; pass an array to allow the workspace-bound databases a twin source
 * may legitimately read). The message states what was found and what to do.
 */
export function refuseOtherDatabaseKql(kql: string, allowed: string | Iterable<string>): NextResponse | null {
  const ref = otherDatabaseReference(kql, allowed);
  if (!ref) return null;
  const own = typeof allowed === 'string' ? `"${allowed}"` : [...allowed].map((a) => `"${a}"`).join(', ');
  return NextResponse.json(
    {
      ok: false,
      error:
        `This KQL refers to ${ref}, which is not the database bound to this item (${own}). `
        + 'Each item runs against its own database only; remove the reference, '
        + 'or open the KQL database item that owns the other database and query it there.',
    },
    { status: 403 },
  );
}

/**
 * The refusal for a management command the caller wrote, or null when it may
 * run (query text always passes). See `kql-source-guard.ts`.
 */
export async function refuseCallerCommand(kql: string, session: SessionPayload): Promise<NextResponse | null> {
  try {
    await admitCallerCommand(kql, session);
    return null;
  } catch (e) {
    const refused = ownStoreResponse(e);
    if (refused) return refused;
    throw e;
  }
}
