/**
 * The access rules of Copilot tools that change a shared Azure service. The check
 * is in the tool handler, so every path that invokes a tool applies it, and each
 * rule is the one of the matching route.
 */
import type { ToolContext } from '@/lib/azure/copilot-orchestrator';
import { runAdfPipeline } from '@/lib/api/adf-definition-access';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { adfItemAccess, pipelineRunAccess, type PipelineRunAccess } from '@/lib/auth/pipeline-access';
import { askerSession, toolItem } from './asker-session';
import { withFactoryOverride } from '@/lib/azure/adf-factory-context';
import { normalizeFactoryObjectKind } from '@/lib/azure/adf-resource-ops';
import * as adf from '@/lib/azure/adf-client';

export interface ToolRefusal { ok: false; code: 'forbidden'; error: string }
const refuse = (error: string): ToolRefusal => ({ ok: false, code: 'forbidden', error });

export function askerIsTenantAdmin(ctx: ToolContext | undefined): boolean {
  const asker = askerSession(ctx);
  return !!asker && requireTenantAdmin(asker) === null;
}

/** A refusal, or null for a tenant admin. */
export function adminToolRefusal(ctx: ToolContext | undefined, what: string): ToolRefusal | null {
  return askerIsTenantAdmin(ctx) ? null : refuse(`${what} is restricted to tenant admins.`);
}

const ITEM_HINT = 'Open a pipeline or data integration item you can edit, pass item as "<type>/<id>" of one, or ask a tenant admin.';

/** As the managed private endpoint route: tenant admin. Null for every other object type. */
export function managedEndpointRefusal(ctx: ToolContext | undefined, objectType: unknown): ToolRefusal | null {
  return normalizeFactoryObjectKind(String(objectType ?? '')) === 'managed-private-endpoint'
    ? adminToolRefusal(ctx, 'Removing a managed private endpoint') : null;
}

/** As `DELETE /api/adf/*`: write access to the named or open item, or the endpoint rule above. */
export async function factoryChangeRefusal(ctx: ToolContext | undefined, item: unknown, objectType?: unknown): Promise<ToolRefusal | null> {
  const asker = askerSession(ctx);
  if (asker && requireTenantAdmin(asker) === null) return null;
  const endpoint = managedEndpointRefusal(ctx, objectType);
  if (endpoint) return endpoint;
  const access = asker && await adfItemAccess(asker, toolItem(item));
  return access?.canWrite ? null : refuse(`Changing the shared Data Factory needs edit access to an item. ${ITEM_HINT}`);
}

/** As the pipeline item run route: write access to an item bound to this pipeline. */
export async function runPipelineTool(
  { name, parameters, item }: { name: string; parameters?: Record<string, unknown>; item?: string }, ctx: ToolContext | undefined,
): Promise<unknown> {
  const pipeline = String(name ?? '').trim();
  const asker = askerSession(ctx);
  const right: PipelineRunAccess = asker ? await pipelineRunAccess(asker, toolItem(item), pipeline) : { allowed: false };
  if (!right.allowed) return refuse(`Running pipeline "${pipeline}" needs edit access to an item bound to it. ${ITEM_HINT}`);
  const r = await withFactoryOverride(right.factory, () => runAdfPipeline(asker!, pipeline, () => adf.runPipeline(pipeline, parameters)));
  if ('run' in r) return r.run;
  const { reason, error } = (await r.denied.json()) as { reason?: string; error?: string };
  return refuse(reason ?? error ?? `Running pipeline "${pipeline}" was refused.`);
}
