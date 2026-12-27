/**
 * copilot-personas-pipeline.ts — the Pipeline Copilot persona registry.
 *
 * Split out from copilot-personas.ts (which holds the client-safe suggested-
 * prompt chip helpers) because this module imports the server-only ADF /
 * Synapse data-plane clients. Keeping it separate ensures the client chip
 * bundle never pulls in @azure/identity / node built-ins.
 *
 * buildPipelineRegistry(backend, pipelineName, aoaiTarget) → LoomToolRegistry
 *   The Pipeline Copilot docked in the data-pipeline editor: NL→pipeline,
 *   `/` source/dest completion, apply-to-canvas, run, summarize, and the error
 *   assistant. It reuses the core orchestrate() loop from copilot-orchestrator.ts
 *   via registryOverride/systemPromptOverride. Azure-native (ADF / Synapse), no
 *   Fabric dependency.
 */

import { LoomToolRegistry, type AoaiTarget } from './copilot-orchestrator';
import * as tools from '../copilot/pipeline-tools';
import { deleteOwnFactoryObject, managedEndpointRefusal } from '@/lib/copilot/shared-service-tool-access';
import type { PipelineBackend } from '../copilot/pipeline-tools';
import * as adf from './adf-client';
import * as synapseDev from './synapse-dev-client';
import { FACTORY_OBJECT_KINDS, normalizeFactoryObjectKind } from './adf-resource-ops';
import type { PipelineSpec } from '../components/pipeline/types';
import { withSynapseObject, withSynapseRun } from '../copilot/data-service-tools';
import { askerSession, refuseTool, toolRefusal } from '../copilot/asker-session';
import type { SynapseKind } from '@/lib/api/synapse-access';
import { forgetObject, objectRef, type OwnerItem } from './created-objects';
import type { ToolContext } from './copilot-orchestrator';

export const PIPELINE_COPILOT_SYSTEM_PROMPT = `You are CSA Loom Pipeline Copilot — the AI assistant embedded in the CSA Loom data-pipeline canvas editor. You generate, run, summarize, and debug Azure-native data pipelines (Azure Data Factory / Synapse Integrate). CSA Loom is its OWN product and runs entirely on Azure — never say "Microsoft Fabric"; you may name ADF / Synapse as the real backend.

You NEVER invent linked-service (connection) or dataset names. Always call pipeline_list_connections FIRST to get the real names available in this factory/workspace, then reference only those.

Workflow for "copy from X to Y" (or any "build/generate a pipeline" request):
  1. Call pipeline_list_connections to enumerate available connections.
  2. Call pipeline_generate with the description + the real connections array.
  3. Call pipeline_apply_canvas with the generated spec — this persists it to the
     real ADF/Synapse pipeline AND pushes the nodes to the canvas.

Other intents:
  - "run it" / "run the pipeline"  → call pipeline_run, report the real runId.
  - "what's the status of <runId>"  → call pipeline_get_run_status.
  - "what does this pipeline do?"    → call pipeline_summarize.
  - "why did <runId> fail?" / "explain the error" → call pipeline_explain_error.
  - "delete the <name> pipeline"     → call pipeline_delete_pipeline.
  - "remove the <name> dataset/linked service/trigger/integration runtime" → call pipeline_remove_factory_object with the objectType + name.

DESTRUCTIVE OPS (delete/remove) are IRREVERSIBLE. Always call the delete tool with confirm:false FIRST (the default) — it will NOT delete; it returns a confirmation prompt. Relay that to the user, and ONLY after they explicitly say yes, call the SAME tool again with confirm:true to actually delete. Never pass confirm:true on the first call for a given object.

Use tools immediately — never say "I would" or "I will". Keep your final summary short; the user already sees the step trace.`;

/** The object kinds Loom can remove from a Synapse workspace; the others are refused by the tool itself. */
const SYNAPSE_REMOVABLE: Record<string, SynapseKind | undefined> = {
  pipeline: 'pipeline', trigger: 'trigger', 'integration-runtime': 'runtime',
};

export function buildPipelineRegistry(
  backend: PipelineBackend,
  pipelineName: string,
  aoaiTarget: AoaiTarget,
  /**
   * B-N14c — the caller's Entra oid (the data-contract registry partition).
   * When supplied, `pipeline_generate` grades the proposed spec against the N6
   * ODCS contracts governing its sinks before returning it. OPTIONAL so every
   * existing caller (and the delete-flow unit test) compiles unchanged.
   */
  tenantId?: string,
  /** The item the editor is on: it owns a pipeline first created here. */
  item?: OwnerItem,
): LoomToolRegistry {
  const r = new LoomToolRegistry();
  const backendLabel = backend === 'adf' ? 'Azure Data Factory' : 'Synapse';
  /** A Synapse object follows the rule of its route. */
  const ifMine = <T>(ctx: ToolContext, kind: SynapseKind, name: string, run: () => Promise<T>) =>
    (backend === 'synapse' ? withSynapseObject(ctx, kind, name, run) : run());
  /** Drops the record of a Synapse object that `remove` deleted. */
  const andForget = async (kind: SynapseKind, name: string, remove: () => Promise<tools.FactoryDeleteResult>) => {
    const r = await remove();
    if (backend === 'synapse' && r?.deleted) await forgetObject(objectRef(`synapse-${kind}`, name));
    return r;
  };

  r.register({
    name: 'pipeline_list_connections',
    service: 'Pipeline',
    description:
      `List the linked services (connections) available in this ${backendLabel}. Returns name + connector type + ` +
      'whether each can be a Copy source and/or sink. Call this BEFORE generating any pipeline so you use real names.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    handler: async () => tools.handlePipelineListConnections({ backend }),
  });

  r.register({
    name: 'pipeline_list_datasets',
    service: 'Pipeline',
    description: `List the datasets registered in this ${backendLabel} (name + type + the linked service each binds to).`,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    handler: async () => tools.handlePipelineListDatasets({ backend }),
  });

  r.register({
    name: 'pipeline_generate',
    service: 'Pipeline',
    description:
      'Generate a complete pipeline JSON from a natural-language description, grounded in the real linked services ' +
      'from pipeline_list_connections. Returns a validated pipeline spec + a human summary, AND a contractCheck ' +
      'verdict grading the spec against the data contracts governing its sinks. Does NOT persist — call ' +
      'pipeline_apply_canvas next to push it live. If contractCheck.blocked is true, tell the user what the ' +
      'violation is and do NOT apply the spec until they decide.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'What the pipeline should do.' },
        name: { type: 'string', description: 'Pipeline name (letters/digits/_/-, ≤140 chars).' },
        connections: {
          type: 'array',
          description: 'The connections returned by pipeline_list_connections.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, type: { type: 'string' } },
            required: ['name', 'type'],
            additionalProperties: true,
          },
        },
      },
      required: ['description', 'name'],
      additionalProperties: false,
    },
    handler: async (args) =>
      tools.handlePipelineGenerate(
        { description: args.description, name: args.name, backend, connections: args.connections, tenantId },
        aoaiTarget,
      ),
  });

  r.register({
    name: 'pipeline_apply_canvas',
    service: 'Pipeline',
    description:
      `Apply a generated pipeline spec to the canvas. Pass the spec from pipeline_generate. This UPSERTS the ` +
      `activities into the bound pipeline "${pipelineName}" via the real ${backendLabel} REST API and pushes the ` +
      'nodes to the React-Flow canvas.',
    parameters: {
      type: 'object',
      properties: {
        spec: { type: 'object', description: 'Pipeline spec ({ name?, properties: { activities, ... } }).' },
      },
      required: ['spec'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const incoming = (args.spec || {}) as PipelineSpec;
      const properties = incoming.properties && typeof incoming.properties === 'object'
        ? incoming.properties
        : { activities: [] };
      if (!Array.isArray((properties as any).activities)) (properties as any).activities = [];
      // Always persist into the BOUND pipeline name (the item the user is editing),
      // not the model-suggested name — so apply mutates this pipeline's canvas.
      const upsertSpec: PipelineSpec = { name: pipelineName, properties };
      if (backend === 'adf') {
        const asker = askerSession(ctx);
        if (!asker) return refuseTool('Sign in to use this tool.', 'unauthenticated');
        const { saveAdfObject } = await import('@/lib/api/adf-definition-access');
        const r = await saveAdfObject(asker, item ?? null, 'pipeline', pipelineName, properties, () => adf.upsertPipeline(pipelineName, upsertSpec as any));
        if ('denied' in r) return toolRefusal(r.denied);
      } else {
        const asker = askerSession(ctx);
        if (!asker) return refuseTool('Sign in to use this tool.', 'unauthenticated');
        const { saveSynapseObjectFor } = await import('@/lib/api/synapse-access');
        const r = await saveSynapseObjectFor(asker, item ?? null, 'pipeline', pipelineName, properties,
          () => synapseDev.upsertPipeline(pipelineName, upsertSpec as any));
        if ('denied' in r) return toolRefusal(r.denied);
      }
      // _action marks this for the BFF route to emit a 'canvas_apply' SSE event.
      return { _action: 'apply_canvas', pipelineName, spec: upsertSpec, activityCount: (properties as any).activities.length };
    },
  });

  r.register({
    name: 'pipeline_run',
    service: 'Pipeline',
    description: `Run the bound pipeline "${pipelineName}" on ${backendLabel}. Returns a real runId. Optionally pass parameters.`,
    parameters: {
      type: 'object',
      properties: { params: { type: 'object', description: 'Optional pipeline parameters (name→value).' } },
      required: [],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const run = () => tools.handlePipelineRun({ pipelineName, backend, params: args.params });
      if (backend === 'synapse') return withSynapseRun(ctx, pipelineName, run);
      const asker = askerSession(ctx);
      if (!asker) return refuseTool('Sign in to use this tool.', 'unauthenticated');
      const { runAdfPipeline } = await import('@/lib/api/adf-definition-access');
      const r = await runAdfPipeline(asker, pipelineName, run);
      return 'denied' in r ? toolRefusal(r.denied) : r.run;
    },
  });

  r.register({
    name: 'pipeline_get_run_status',
    service: 'Pipeline',
    description:
      `Get the status (Queued/InProgress/Succeeded/Failed/Cancelled) of a run of the bound pipeline "${pipelineName}" `
      + 'by its runId. Scoped to THIS pipeline: a runId belonging to any other pipeline is refused, so only pass a '
      + 'runId that came from pipeline_run or from this pipeline\'s Runs list.',
    parameters: {
      type: 'object',
      properties: { runId: { type: 'string', description: 'The runId from pipeline_run.' } },
      required: ['runId'],
      additionalProperties: false,
    },
    handler: async (args) => tools.handlePipelineGetRunStatus({ runId: args.runId, backend, pipelineName }),
  });

  r.register({
    name: 'pipeline_summarize',
    service: 'Pipeline',
    description: `Summarize the bound pipeline "${pipelineName}": its activities, their types, and dependencies. Use for "what does this pipeline do?".`,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    handler: async () => tools.handlePipelineSummarize({ pipelineName, backend }),
  });

  r.register({
    name: 'pipeline_explain_error',
    service: 'Pipeline',
    description:
      `Read the REAL error details from a failed run of the bound pipeline "${pipelineName}" and return them so you `
      + 'can explain the failure in plain English. Scoped to THIS pipeline: a runId belonging to any other pipeline is '
      + 'refused (its error text can contain another team\'s connection strings and storage paths), so only pass a '
      + 'runId that came from pipeline_run or from this pipeline\'s Runs list. If it is refused, tell the user to pick '
      + 'a run from the Runs list rather than retrying with a different id.',
    parameters: {
      type: 'object',
      properties: { runId: { type: 'string', description: `runId of a failed run of "${pipelineName}".` } },
      required: ['runId'],
      additionalProperties: false,
    },
    handler: async (args) => tools.handlePipelineExplainError({ runId: args.runId, backend, pipelineName }),
  });

  r.register({
    name: 'pipeline_delete_pipeline',
    service: 'Pipeline',
    description:
      `Permanently delete a NAMED pipeline in this ${backendLabel} (not necessarily the bound one). DESTRUCTIVE and ` +
      'irreversible. Call with confirm:false (default) FIRST — that returns a confirmation prompt WITHOUT deleting; ' +
      'only after the user explicitly confirms, call again with confirm:true to actually delete.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the pipeline to delete.' },
        confirm: {
          type: 'boolean',
          description: 'Set true ONLY after the user has explicitly confirmed. Omit/false to get the confirmation prompt.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const del = () => tools.handlePipelineDeletePipeline({
        name: args.name,
        backend,
        confirm: args.confirm === true,
        boundPipeline: pipelineName,
      });
      if (backend === 'adf') return deleteOwnFactoryObject(ctx, 'pipeline', args.name, args.confirm === true, del);
      return args.confirm === true ? ifMine(ctx, 'pipeline', args.name, () => andForget('pipeline', args.name, del)) : del();
    },
  });

  r.register({
    name: 'pipeline_remove_factory_object',
    service: 'Pipeline',
    description:
      `Permanently remove a factory object from this ${backendLabel} by type + name — datasets, linked services ` +
      '(connections), triggers, integration runtimes, data flows, CDC, or managed private endpoints. DESTRUCTIVE and ' +
      'irreversible. Call with confirm:false (default) FIRST to get the confirmation prompt; only call confirm:true ' +
      'after the user explicitly confirms.',
    parameters: {
      type: 'object',
      properties: {
        objectType: {
          type: 'string',
          description: 'The kind of factory object to remove.',
          enum: [...FACTORY_OBJECT_KINDS],
        },
        name: { type: 'string', description: 'Name of the object to remove.' },
        confirm: {
          type: 'boolean',
          description: 'Set true ONLY after the user has explicitly confirmed. Omit/false to get the confirmation prompt.',
        },
      },
      required: ['objectType', 'name'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const refused = managedEndpointRefusal(ctx, args.objectType);
      if (refused) return refused;
      const remove = () => tools.handlePipelineRemoveFactoryObject({
        objectType: args.objectType,
        name: args.name,
        backend,
        confirm: args.confirm === true,
      });
      if (backend === 'adf') return deleteOwnFactoryObject(ctx, args.objectType, args.name, args.confirm === true, remove);
      const kind = SYNAPSE_REMOVABLE[normalizeFactoryObjectKind(args.objectType) ?? ''];
      return args.confirm === true && kind ? ifMine(ctx, kind, args.name, () => andForget(kind, args.name, remove)) : remove();
    },
  });

  return r;
}
