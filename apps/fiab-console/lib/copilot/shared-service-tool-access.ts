/**
 * The access rules of Copilot tools that change a shared Azure service. The check
 * is in the tool handler, so every path that invokes a tool applies it, and each
 * rule is the one of the matching route.
 */
import type { ToolContext } from '@/lib/azure/copilot-orchestrator';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { adfItemAccess, pipelineRunAccess, type PipelineRunAccess } from '@/lib/auth/pipeline-access';
import { parseItemRef } from '@/lib/api/loom-item-header';
import { withFactoryOverride } from '@/lib/azure/adf-factory-context';
import { normalizeFactoryObjectKind } from '@/lib/azure/adf-resource-ops';
import * as adf from '@/lib/azure/adf-client';

export interface ToolRefusal { ok: false; code: 'forbidden'; error: string }
const refuse = (error: string): ToolRefusal => ({ ok: false, code: 'forbidden', error });

/**
 * The request session when it is this user's (it carries the group claims);
 * otherwise only the oid the tool context names.
 */
function askerSession(ctx: ToolContext | undefined): SessionPayload | null {
  if (!ctx?.userOid) return null;
  let session: SessionPayload | null = null;
  try { session = getSession(); } catch { /* no request scope */ }
  return session?.claims.oid === ctx.userOid
    ? session
    : ({ claims: { oid: ctx.userOid }, exp: 0 } as unknown as SessionPayload);
}

export function askerIsTenantAdmin(ctx: ToolContext | undefined): boolean {
  const asker = askerSession(ctx);
  return !!asker && requireTenantAdmin(asker) === null;
}

/** A refusal, or null for a tenant admin. */
export function adminToolRefusal(ctx: ToolContext | undefined, what: string): ToolRefusal | null {
  return askerIsTenantAdmin(ctx) ? null : refuse(`${what} is restricted to tenant admins.`);
}

const ITEM_HINT = 'Pass item as "<type>/<id>" of a pipeline or data integration item you can edit, or ask a tenant admin.';

/** As the managed private endpoint route: tenant admin. Null for every other object type. */
export function managedEndpointRefusal(ctx: ToolContext | undefined, objectType: unknown): ToolRefusal | null {
  return normalizeFactoryObjectKind(String(objectType ?? '')) === 'managed-private-endpoint'
    ? adminToolRefusal(ctx, 'Removing a managed private endpoint') : null;
}

/** As `DELETE /api/adf/*`: write access to the named item, or the endpoint rule above. */
export async function factoryChangeRefusal(ctx: ToolContext | undefined, item: unknown, objectType?: unknown): Promise<ToolRefusal | null> {
  const asker = askerSession(ctx);
  if (asker && requireTenantAdmin(asker) === null) return null;
  const endpoint = managedEndpointRefusal(ctx, objectType);
  if (endpoint) return endpoint;
  const access = asker && await adfItemAccess(asker, parseItemRef(item));
  return access?.canWrite ? null : refuse(`Changing the shared Data Factory needs edit access to an item. ${ITEM_HINT}`);
}

/** As the pipeline item run route: write access to an item bound to this pipeline. */
export async function runPipelineTool(
  { name, parameters, item }: { name: string; parameters?: Record<string, unknown>; item?: string }, ctx: ToolContext | undefined,
): Promise<unknown> {
  const pipeline = String(name ?? '').trim();
  const asker = askerSession(ctx);
  const right: PipelineRunAccess = asker ? await pipelineRunAccess(asker, parseItemRef(item), pipeline) : { allowed: false };
  if (!right.allowed) return refuse(`Running pipeline "${pipeline}" needs edit access to an item bound to it. ${ITEM_HINT}`);
  return withFactoryOverride(right.factory, () => adf.runPipeline(pipeline, parameters));
}
