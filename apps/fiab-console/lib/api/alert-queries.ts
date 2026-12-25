/**
 * The query text of an alert rule can name tables and values of the item it
 * watches. Every list of alert rules shows it to someone who can open an item
 * that created the rule, by Loom's record or by the item tag that an activator
 * puts on its rules, and to the Scale role; the other fields stay open.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { readableRecords } from '@/lib/api/recorded-object-access';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { LOOM_RULE_TAG_ITEM_ID } from '@/lib/azure/activator-monitor';
import { objectRef } from '@/lib/azure/created-objects';

/** The rules, without the query where `session` may not read it. The given rules are not changed. */
export async function withReadableQueries<R extends { name: string; query?: string; tags?: Record<string, string> }>(
  session: SessionPayload | null | undefined, rules: readonly R[],
): Promise<R[]> {
  if (session && !(await denyIfNoDlzAccess(session, 'scaling'))) return [...rules];
  const ref = (r: R) => objectRef('alert', r.name);
  const open = session && rules.length ? await readableRecords(session, rules.map(ref)) : new Set<string>();
  const tagged = new Map<string, boolean>();
  for (const r of session ? rules : []) {
    const id = open.has(ref(r)) ? undefined : r.tags?.[LOOM_RULE_TAG_ITEM_ID];
    if (id && !tagged.has(id)) tagged.set(id, !!(await resolveItemAccessByOid(session!, id, 'activator')));
  }
  return rules.map((r) => (open.has(ref(r)) || tagged.get(r.tags?.[LOOM_RULE_TAG_ITEM_ID] ?? '') ? r : { ...r, query: undefined }));
}
