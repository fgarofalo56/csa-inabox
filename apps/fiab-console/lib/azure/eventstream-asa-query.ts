/**
 * #5614 - push an eventstream's code-first (SQL operator) query to ITS OWN
 * Stream Analytics job, scoped to the item when the job reads a shared hub.
 *
 *  - The job is ALWAYS derived from the item (`asaJobNameForItem`), never taken
 *    from a request body or from user-writable state: a body-chosen job name
 *    let one item overwrite another job's item-filtered query.
 *  - The query is scoped (`scopeUserQuery`) when EITHER the item's stored
 *    placement is the shared hub OR the job's live inputs read a `loom-ws-`
 *    hub. Both are checked because `state.transportHub` is user-writable and
 *    could otherwise flip the placement to "own hub" while the job still reads
 *    the shared one.
 *  - If the inputs cannot be read, nothing is pushed (fail closed) and the
 *    hint says exactly that.
 *
 * Throws `SaqlScopeError` (-> 400) before ANY write when the query names a raw
 * stream input or redefines `loomScoped`.
 */
import { saveTransformation, AsaNotConfiguredError } from './stream-analytics-client';
import { asaJobNameForItem } from './asa-job-name';
import { resolveEventstreamHubPlacement } from './backing-name';
import { listAsaJobInputs, sharedHubInputs, streamInputAliases, type AsaJobInputRef } from './asa-job-inputs';
import { assertReadsOnlyLoomScoped, scopeUserQuery } from './eventstream-saql-scope';

interface EsItemLike {
  id: string;
  displayName?: string;
  workspaceId?: string;
  state?: Record<string, unknown> | null;
}

/** True when the item's STORED placement is the shared workspace hub. */
export function eventstreamIsShared(item: EsItemLike): boolean {
  return resolveEventstreamHubPlacement({
    itemId: item.id,
    displayName: item.displayName || '',
    workspaceId: item.workspaceId || '',
    state: (item.state || {}) as Record<string, unknown>,
  }).mode === 'shared';
}

/** True when a stand-up recorded a Stream Analytics job for this item. */
export function eventstreamAsaProvisioned(state: Record<string, unknown> | null | undefined): boolean {
  const s = state || {};
  return (typeof s.asaJobId === 'string' && !!s.asaJobId) || (typeof s.asaJobName === 'string' && !!s.asaJobName);
}

export interface EventstreamQueryPush {
  jobName: string;
  pushed: boolean;
  /** True when the pushed text carries the server `loomScoped` step. */
  scoped: boolean;
  hint: string | null;
}

/**
 * Validate `query` for `item` and, when the item has a provisioned job, push it.
 * The static check runs for a shared item even when there is no job yet, so a
 * query that could never be pushed is never persisted either.
 */
export async function pushEventstreamQuery(item: EsItemLike, query: string): Promise<EventstreamQueryPush> {
  const jobName = asaJobNameForItem(item.id);
  const shared = eventstreamIsShared(item);
  if (shared) assertReadsOnlyLoomScoped(query);
  if (!eventstreamAsaProvisioned(item.state)) {
    return { jobName, pushed: false, scoped: false, hint: null };
  }

  let inputs: AsaJobInputRef[];
  try {
    inputs = await listAsaJobInputs(jobName);
  } catch (e: any) {
    if (e instanceof AsaNotConfiguredError) {
      return { jobName, pushed: false, scoped: false, hint: `Saved locally, but the ASA transformation was not updated: ${e.message}` };
    }
    return {
      jobName, pushed: false, scoped: false,
      hint: `Saved locally, but the ASA transformation was NOT updated: the inputs of job '${jobName}' could not be read `
        + `(${e?.message || String(e)}), so the server could not tell whether the query must be scoped to this item.`,
    };
  }

  const scoped = shared || sharedHubInputs(inputs).length > 0;
  // Throws SaqlScopeError before the PUT when the query names any stream input.
  const text = scoped ? scopeUserQuery(item.id, query, { inputAliases: streamInputAliases(inputs) }) : query;
  try {
    await saveTransformation(jobName, text);
    return { jobName, pushed: true, scoped, hint: null };
  } catch (e: any) {
    const why = e instanceof AsaNotConfiguredError ? 'was not updated' : 'push failed';
    return { jobName, pushed: false, scoped, hint: `Saved locally, but the ASA transformation ${why}: ${e?.message || String(e)}` };
  }
}
