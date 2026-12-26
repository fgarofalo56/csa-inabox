/**
 * The query text of an alert rule can name tables and values of the item it
 * watches. Every list of alert rules shows it to someone who can open an item
 * that created the rule, by Loom's record or by the item tag that an activator
 * puts on its rules, and to the Scale role; the other fields stay open. When that
 * cannot be looked up, the rules are listed without their query.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { readableRecords } from '@/lib/api/recorded-object-access';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { LOOM_RULE_TAG_ITEM_ID } from '@/lib/azure/activator-monitor';
import { objectRef } from '@/lib/azure/created-objects';
import { logSafeError } from '@/lib/util/log-safe';

/** The rules, without the query where `session` may not read it. The given rules are not changed. */
export async function withReadableQueries<R extends { name: string; query?: string; tags?: Record<string, string> }>(
  session: SessionPayload | null | undefined, rules: readonly R[],
): Promise<R[]> {
  const ref = (r: R) => objectRef('alert', r.name);
  const tag = (r: R) => r.tags?.[LOOM_RULE_TAG_ITEM_ID] ?? '';
  let open: ReadonlySet<string> = new Set();
  const tagged = new Map<string, boolean>([['', false]]);
  try {
    if (session && !(await denyIfNoDlzAccess(session, 'scaling'))) return [...rules];
    if (session && rules.length) open = await readableRecords(session, rules.map(ref));
    for (const r of session ? rules : []) {
      if (!open.has(ref(r)) && !tagged.has(tag(r))) tagged.set(tag(r), !!(await resolveItemAccessByOid(session!, tag(r), 'activator')));
    }
  } catch (e) {
    console.warn('[alerts] the owners of the alert rules could not be read:', logSafeError(e));
  }
  return rules.map((r) => (open.has(ref(r)) || tagged.get(tag(r)) ? r : { ...r, query: undefined }));
}
