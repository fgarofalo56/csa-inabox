/**
 * Who may act on the shared Data Factory through a Loom item, for callers that
 * have no route request: schedules and Copilot tools. `lib/api/adf-access` uses
 * the same item lookup for the routes.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin, tenantAdminGroupIds } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid, type ItemAccess } from '@/lib/auth/item-access';
import { isConnectedFactory, resolveFactoryOverride, withFactoryOverride, type FactoryOverride } from '@/lib/azure/adf-factory-context';

/** Items whose editors author objects in the shared Data Factory. */
const ADF_ITEM_TYPES = new Set([
  'data-pipeline', 'adf-pipeline', 'adf-dataset', 'adf-trigger', 'mounted-adf', 'mapping-dataflow',
  'dataflow', 'copy-job', 'linked-service', 'integration-runtime',
]);

export interface ItemRef { type: string; id: string }

/** `session`'s access to the data integration item `ref` names, or null. */
export async function adfItemAccess(session: SessionPayload, ref: ItemRef | null | undefined): Promise<ItemAccess | null> {
  if (!ref || !ADF_ITEM_TYPES.has(ref.type)) return null;
  // The pipeline tiles are stored as `data-pipeline` (catalog `aliasOf`).
  return (await resolveItemAccessByOid(session, ref.id, ref.type))
    ?? (ref.type === 'adf-pipeline' ? resolveItemAccessByOid(session, ref.id, 'data-pipeline') : null);
}

export interface PipelineRunAccess {
  allowed: boolean;
  /** The factory to run in; absent = the deployment's. */
  factory?: FactoryOverride;
}

/**
 * May `session` run `pipelineName`? Yes with write access to the item `ref`
 * names, when that item is bound to this pipeline in the deployment's factory or
 * in one a tenant admin connected it to, and every part of the pipeline is one
 * that `denyAdfRun` allows. A tenant admin runs any pipeline.
 */
export async function pipelineRunAccess(
  session: SessionPayload, ref: ItemRef | null | undefined, pipelineName: string,
): Promise<PipelineRunAccess> {
  const access = await boundPipelineAccess(session, ref, pipelineName);
  if (!access.allowed) return access;
  const { denyAdfRun } = await import('@/lib/api/adf-definition-access');
  return { ...access, allowed: !(await withFactoryOverride(access.factory, () => denyAdfRun(session, 'pipeline', pipelineName))) };
}

async function boundPipelineAccess(
  session: SessionPayload, ref: ItemRef | null | undefined, pipelineName: string,
): Promise<PipelineRunAccess> {
  const access = await adfItemAccess(session, ref);
  if (access?.canWrite) {
    const state = (access.item.state ?? {}) as Record<string, unknown>;
    const text = (k: string) => (typeof state[k] === 'string' ? (state[k] as string).trim() : '');
    const factory = resolveFactoryOverride({
      subscriptionId: text('factorySubscriptionId'), resourceGroup: text('factoryResourceGroup'), factoryName: text('factory'),
    });
    if (pipelineName && text('pipelineName') === pipelineName && isConnectedFactory(factory, state)) return { allowed: true, factory };
    if (pipelineName && (text('targetPipelineName') || text('adfPipelineName')) === pipelineName) return { allowed: true };
  }
  return { allowed: requireTenantAdmin(session) === null };
}

/** `unknown`: Microsoft Graph did not answer. Callers refuse then, and say so. */
export type StoredRole = 'held' | 'not-held' | 'unknown';

/** Whether the stored user is a tenant admin now. */
export const storedTenantAdminRole = async (oid: string, tid: string): Promise<StoredRole> => (await storedUser(oid, tid)).admin;

/**
 * A session for a user who is not signed in to this request, from the stored oid
 * and tenant. Group-based tenant admins are confirmed with Graph; when Graph
 * cannot answer, the user is not an admin.
 */
export const storedUserSession = async (oid: string, tid: string): Promise<SessionPayload> => (await storedUser(oid, tid)).session;

async function storedUser(oid: string, tid: string): Promise<{ session: SessionPayload; admin: StoredRole }> {
  const as = (groups?: string[]) => ({ claims: { oid, tid, ...(groups ? { groups } : {}) }, exp: 0 }) as unknown as SessionPayload;
  if (requireTenantAdmin(as()) === null) return { session: as(), admin: 'held' };
  let admin: StoredRole = 'not-held';
  const groups = tenantAdminGroupIds();
  if (groups.length) {
    const { userTransitiveGroupMembership } = await import('@/lib/azure/workspace-roles-client');
    for (const g of groups) {
      const answer = await userTransitiveGroupMembership(oid, g);
      if (answer === 'member') return { session: as([g]), admin: 'held' };
      if (answer === 'unknown') admin = 'unknown';
    }
  }
  return { session: as(), admin };
}
