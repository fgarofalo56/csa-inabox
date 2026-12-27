/**
 * The query text of an alert rule can name tables and values of the item it
 * watches. Every list of alert rules shows it to someone who can open an item
 * that created the rule, by Loom's record or by the item tag that an activator
 * puts on its rules, and to the Scale role; the other fields stay open. When that
 * cannot be looked up, the rules are listed without their query.
 *
 * A rule runs on the Log Analytics workspace of the deployment, so new query text
 * needs the Scale role. An editor of the item saves a rule with the query it has,
 * or one that Loom writes from names and values. Its rows are shown to the Scale
 * role only: anyone else sees whether the rule fires.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { actionGroupKey, assertDeploymentActionGroup, listScheduledQueryRules } from '@/lib/azure/monitor-client';
import { mayUseRecordedObject, readableRecords } from '@/lib/api/recorded-object-access';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { LOOM_RULE_TAG_ITEM_ID } from '@/lib/azure/activator-monitor';
import { objectRef } from '@/lib/azure/created-objects';
import { logSafeError } from '@/lib/util/log-safe';

const TEXT_REFUSED = {
  reason: 'An Azure Monitor alert query runs on the Log Analytics workspace of the whole deployment, so only a tenant admin or someone with the Scale role can write one.',
  remediation: 'Save the alert with the query it has, or ask someone with the Scale role to write the query.',
};

/** True for the Scale role: it may write and run any query on the workspace, and see its rows. */
export const maySeeLogs = async (session: SessionPayload | null): Promise<boolean> => !!session && !(await denyIfNoDlzAccess(session, 'scaling'));

/** True when `session` may save or run the rule `name` with this query text. */
async function mayUseQueryText(session: SessionPayload | null, name: string, query: string): Promise<boolean> {
  if (await maySeeLogs(session)) return true;
  if (!session || !name) return false;
  const rule = (await listScheduledQueryRules()).find((r) => r.name.toLowerCase() === name.toLowerCase());
  return !!rule?.query && rule.query.trim() === query.trim();
}

/** A refusal, or null when `session` may save the rule `name` with this query text. */
export async function denyNewQueryText(session: SessionPayload, name: string, query: string): Promise<NextResponse | null> {
  return (await mayUseQueryText(session, name, query)) ? null : requireTenantAdmin(session, TEXT_REFUSED);
}

/** `denyNewQueryText` that throws, for the shared code that saves and runs rules. */
export async function admitQueryText(session: SessionPayload | null, name: string, query: string): Promise<void> {
  if (!(await mayUseQueryText(session, name, query))) throw new EndpointRefusedError(`${TEXT_REFUSED.reason} ${TEXT_REFUSED.remediation}`);
}

/** A refusal, or null when `session` may run its own query on the workspace. */
export async function denyLogQuery(session: SessionPayload): Promise<NextResponse | null> {
  return (await maySeeLogs(session)) ? null : requireTenantAdmin(session, {
    reason: 'The Log Analytics workspace holds the logs of the whole deployment, so only a tenant admin or someone with the Scale role can run their own query on it.',
    remediation: 'Choose one of the prepared queries, or ask someone with the Scale role.',
  });
}

/** Throws unless a rule of `item` may notify this action group: one that an item `session` can edit created, or any for the Scale role. */
export async function admitActionGroup(session: SessionPayload | null, id: string): Promise<void> {
  assertDeploymentActionGroup(id);
  if (await maySeeLogs(session)) return;
  if (session && await mayUseRecordedObject(session, objectRef('action-group', actionGroupKey(id)), 'write')) return;
  throw new EndpointRefusedError(
    `Loom has no record that an item you can edit created the action group "${id.split('/').pop()}", so only a tenant admin or someone with the Scale role can use it here. `
    + 'Enter the people to notify instead, or ask someone with the Scale role.',
  );
}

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
