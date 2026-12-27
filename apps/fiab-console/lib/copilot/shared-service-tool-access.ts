/**
 * The access rules of Copilot tools that change a shared Azure service. The check
 * is in the tool handler, so every path that invokes a tool applies it, and each
 * rule is the one of the matching route.
 */
import type { ToolContext } from '@/lib/azure/copilot-orchestrator';
import { changeAdfObject, runAdfPipeline } from '@/lib/api/adf-definition-access';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { adfItemAccess, pipelineRunAccess, type PipelineRunAccess } from '@/lib/auth/pipeline-access';
import { adfRef, type AdfKind } from '@/lib/api/adf-ownership';
import { forgetObject } from '@/lib/azure/created-objects';
import { askerSession, toolItem, toolRefusal } from './asker-session';
import type { FactoryDeleteResult } from './pipeline-tools';
import { withFactoryOverride } from '@/lib/azure/adf-factory-context';
import { normalizeFactoryObjectKind, type FactoryObjectKind } from '@/lib/azure/adf-resource-ops';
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

const ADF_KINDS: Partial<Record<FactoryObjectKind, AdfKind>> = {
  pipeline: 'pipeline', dataset: 'dataset', dataflow: 'dataflow', trigger: 'trigger', cdc: 'cdc',
  'linked-service': 'linkedservice', 'integration-runtime': 'runtime',
};

/** Delete a Data Factory object with `remove` when it belongs to an item the asker can edit, or with the Scale role. */
export async function deleteOwnFactoryObject(
  ctx: ToolContext | undefined, objectType: unknown, name: unknown, confirmed: boolean, remove: () => Promise<FactoryDeleteResult>,
): Promise<unknown> {
  const kind = ADF_KINDS[normalizeFactoryObjectKind(String(objectType ?? '')) ?? 'managed-private-endpoint'];
  if (!confirmed || !kind) return remove();
  const asker = askerSession(ctx);
  if (!asker) return refuse('Sign in to use this tool.');
  const object = String(name ?? '').trim();
  let result: FactoryDeleteResult | undefined;
  const denied = await changeAdfObject(asker, kind, object, async () => {
    result = await remove();
    if (result.deleted) await forgetObject(adfRef(kind, object));
  });
  return denied ? toolRefusal(denied) : result;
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
