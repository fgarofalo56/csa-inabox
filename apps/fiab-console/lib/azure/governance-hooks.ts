/**
 * Thin, dependency-free hook the item-crud update / soft-delete / restore paths call. It lives apart
 * from purview-autoonboard and governance-triggers so item-crud's static import graph does not grow:
 * the real module is imported lazily and only when Purview is configured.
 */
import type { WorkspaceItem } from '@/lib/types/workspace';

/** Who is acting, so the trigger can key the tenant from the SESSION (never a body). */
export interface GovernanceTriggerContext { tid?: string; actorOid?: string; actorUpn?: string }

/** Never throws; a no-op when Purview is not configured or enrollment is switched off. */
export async function governanceOnItemChange(
  item: WorkspaceItem, tenantId: string, op: 'create' | 'update' | 'delete', ctx: GovernanceTriggerContext = {},
): Promise<void> {
  if (!process.env.LOOM_PURVIEW_ACCOUNT) return;
  try {
    await (await import('./governance-triggers')).enrollItemGovernance(item, tenantId, op, ctx);
  } catch (e) {
    console.error(JSON.stringify({ evt: 'governance-enroll-failed', itemId: item.id, op, error: e instanceof Error ? e.message : String(e) }));
  }
}
