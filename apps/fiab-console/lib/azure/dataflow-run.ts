/**
 * Dataflow Gen2 — Azure-native run dispatcher.
 *
 * Compiles an authored Power Query (M) mashup into an ADF `WranglingDataFlow`
 * and runs it via an `ExecuteWranglingDataflow` activity on ADF Spark. The
 * authored output query is written to the chosen destination (ADLS Gen2
 * Parquet/CSV or an Azure SQL table) by materialising the matching ADF
 * dataset + linked service, then wiring it as the dataflow sink.
 *
 * This is the only backend — Azure-native, no Fabric (per
 * no-fabric-dependency.md). No Fabric capacity or workspace is required.
 *
 * No mocks — every step is a real ARM call against the DLZ Data Factory.
 */

import { replaceItem } from './item-state-update';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { dfsUrl } from '@/lib/azure/cloud-endpoints';
import { resolveBoundDataflowAdls } from '@/lib/clients/azure-connections-client';
import {
  adfConfigGate,
  upsertLinkedService,
  upsertDataset,
  upsertWranglingDataFlow,
  runWranglingDataFlow,
  ensureWranglingIntegrationRuntime,
  type WranglingSink,
} from '@/lib/azure/adf-client';
import { parseSharedQueries, type DataflowSink } from '@/lib/components/pipeline/dataflow/m-script';
import type { WorkspaceItem } from '@/lib/types/workspace';
import type { SessionPayload } from '@/lib/auth/session';
import { refusedCopy, refusedPowerQuery, writeAdfObject } from '@/lib/api/adf-definition-access';
import { denyQuerySaver } from '@/lib/api/project-saver';
import { denyWithoutScaleRole } from '@/lib/api/scale-role';
import { trimSlashes } from '@/lib/util/trim';

export type RunResult =
  | { ok: true; backend: 'adf'; runId: string; pipelineName: string; dataFlowName: string; outputQuery: string }
  | { ok: false; status: number; error: string; hint?: string };

function fromB64(b: string): string {
  try { return Buffer.from(b, 'base64').toString('utf-8'); } catch { return ''; }
}

/** Extract the Power Query M script from a Cosmos dataflow item's definition. */
function extractM(item: WorkspaceItem): string | null {
  const def = (item.state as any)?.definition;
  const parts: Array<{ path?: string; payload?: string }> = def?.parts || [];
  const main =
    parts.find((p) => /mashup\.(pq|m)$/i.test(p.path || '')) ||
    parts.find((p) => /\.(pq|m)$/i.test(p.path || '')) ||
    parts[0];
  if (main?.payload) return fromB64(main.payload);
  return null;
}

/** Resolve the DLZ ADLS Gen2 account + dfs endpoint base from env. */
function resolveAdls(): { account: string; dfsBase: string } | null {
  for (const env of ['LOOM_BRONZE_URL', 'LOOM_SILVER_URL', 'LOOM_GOLD_URL', 'LOOM_LANDING_URL']) {
    const url = process.env[env];
    const m = url?.match(/^(https:\/\/([^/]+))\//i);
    if (m) return { account: m[2].split('.')[0], dfsBase: m[1] };
  }
  const acct = process.env.LOOM_ADLS_ACCOUNT;
  if (acct) {
    return { account: acct, dfsBase: dfsUrl(acct) };
  }
  return null;
}

/**
 * Materialise the ADF dataset + linked service for the configured sink and
 * return the WranglingSink binding. Returns a structured gate when the
 * required Azure infra env is missing.
 */
async function buildSink(
  session: SessionPayload,
  item: WorkspaceItem,
  outputQuery: string,
  sink: DataflowSink,
  boundAdls?: { account: string; dfsBase: string; container: string } | null,
): Promise<{ sink: WranglingSink } | { gate: { status: number; error: string; hint: string } }> {
  const datasetName = `loom-pqsink-${item.id}`;
  const refusedGate = (r: { refused: string; busy?: true }) => ({
    gate: { status: r.busy ? 409 : 403, error: r.refused, hint: 'Use a destination in a lakehouse you can edit, or ask someone with the Scale role to run this dataflow.' },
  });
  const writeDataset = async (properties: Parameters<typeof upsertDataset>[1]['properties']) => {
    const r = await writeAdfObject(session, item, 'dataset', datasetName, properties, () => upsertDataset(datasetName, { name: datasetName, properties }));
    return 'refused' in r ? refusedGate(r) : null;
  };
  if (sink.type === 'adls') {
    // F16: prefer the workspace's bound ADLS connection (Azure Connections pane)
    // over the global DLZ lake. Falls back to LOOM_*_URL env when no binding.
    const adls = boundAdls ?? resolveAdls();
    if (!adls) {
      return {
        gate: {
          status: 503,
          error: 'ADLS Gen2 destination is not configured in this deployment.',
          hint: 'Connect an ADLS Gen2 account on the workspace Azure Connections pane, or set LOOM_BRONZE_URL (or LOOM_ADLS_ACCOUNT) on the Console app — deployed by platform/fiab/bicep/modules/landing-zone/storage.bicep.',
        },
      };
    }
    // One per lake account, the same for every item that writes to it.
    const lsName = adls.dfsBase === resolveAdls()?.dfsBase ? 'loom-adls-mi' : `loom-adls-mi-${adls.account}`;
    const lake = {
      type: 'AzureBlobFS',
      description: 'Loom ADLS Gen2 (factory managed identity auth).',
      // No credential field → ADF authenticates with the factory's
      // system-assigned MI (granted Storage Blob Data Contributor in bicep).
      typeProperties: { url: adls.dfsBase },
    };
    const service = await writeAdfObject(session, null, 'linkedservice', lsName, lake, () => upsertLinkedService(lsName, { name: lsName, properties: lake }), { shared: true });
    if ('refused' in service) return refusedGate(service);
    const container = sink.container || ('container' in adls && adls.container) || 'silver';
    const folderPath = trimSlashes(sink.path || `dataflows/${item.id}`);
    const format = sink.format || 'parquet';
    const refused = await writeDataset({
      type: format === 'csv' ? 'DelimitedText' : 'Parquet',
      linkedServiceName: { referenceName: lsName, type: 'LinkedServiceReference' },
      typeProperties: {
        location: { type: 'AzureBlobFSLocation', fileSystem: container, folderPath },
        ...(format === 'csv' ? { columnDelimiter: ',', firstRowAsHeader: true, quoteChar: '"' } : {}),
      },
    });
    if (refused) return refused;
    return { sink: { queryName: outputQuery, sinkName: 'AdlsSink', datasetName } };
  }
  // Azure SQL
  if (!sink.linkedService || !sink.table) {
    return {
      gate: {
        status: 400,
        error: 'Azure SQL destination requires a linked service and a table.',
        hint: 'Pick a SQL linked service and enter schema.table on the Output tab, then Run.',
      },
    };
  }
  const refused = await writeDataset({
    type: 'AzureSqlTable',
    linkedServiceName: { referenceName: sink.linkedService, type: 'LinkedServiceReference' },
    typeProperties: { schema: sink.schema || 'dbo', table: sink.table },
  });
  if (refused) return refused;
  return { sink: { queryName: outputQuery, sinkName: 'SqlSink', datasetName } };
}

/**
 * Run a Cosmos-backed Dataflow Gen2 item on the Azure-native ADF backend.
 * The caller has already checked that `session` can edit the item, and the
 * destination must be one that `session` may use in the factory. A script that does
 * more than compute runs when the person who last saved it has the Scale role.
 */
export async function runDataflowAdf(itemId: string, workspaceId: string, session: SessionPayload): Promise<RunResult> {
  const gate = adfConfigGate();
  if (gate) {
    return {
      ok: false, status: 503,
      error: `ADF not configured — missing ${gate.missing}.`,
      hint: 'Set LOOM_SUBSCRIPTION_ID, LOOM_DLZ_RG and LOOM_ADF_NAME on the Console app (deployed by platform/fiab/bicep/modules/landing-zone/adf.bicep).',
    };
  }
  const items = await itemsContainer();
  const { resource } = await items.item(itemId, workspaceId).read<WorkspaceItem>();
  if (!resource || resource.itemType !== 'dataflow') {
    return { ok: false, status: 404, error: 'dataflow not found' };
  }
  const m = extractM(resource);
  if (!m) {
    return { ok: false, status: 400, error: 'Dataflow has no Power Query (M) script to run. Author a query and Save first.' };
  }
  const queries = parseSharedQueries(m);
  if (queries.length === 0) {
    return { ok: false, status: 400, error: 'No queries found in the Power Query script. Add at least one query.' };
  }
  const sink = (resource.state as any)?.sink as DataflowSink | undefined;
  if (!sink) {
    return {
      ok: false, status: 400,
      error: 'No destination set. Choose an ADLS or Azure SQL destination on the Output tab before running.',
    };
  }
  const refused = (error: string, hint = 'Use a destination in a lakehouse you can edit, or ask someone with the Scale role to run this dataflow.'): RunResult => ({
    ok: false, status: 403, error, hint,
  });
  const script = await refusedPowerQuery(null, m);
  const saver = script && await denyQuerySaver(session, resource, (who) => denyWithoutScaleRole(who, script));
  if (saver) return refused(`${script} ${((await saver.json()) as { error: string }).error}`, 'Ask someone with the Scale role to check the script and save this dataflow with a change, such as a comment. After that, everyone who can edit it can run it.');
  const outputQuery = (sink.query && queries.some((q) => q.name === sink.query) ? sink.query : queries[queries.length - 1].name);
  // F16: resolve a workspace-bound ADLS staging account (if connected) so the
  // ADF sink writes there instead of the global DLZ lake. Null → env fallback.
  const boundAdls = await resolveBoundDataflowAdls(workspaceId);
  const built = await buildSink(session, resource, outputQuery, sink, boundAdls);
  if ('gate' in built) {
    return { ok: false, status: built.gate.status, error: built.gate.error, hint: built.gate.hint };
  }
  // Every dataflow has a folder of its own.
  const ownFolder = sink.type === 'adls' && !sink.path && !sink.container;
  const target = ownFolder ? null : await refusedCopy(session, null, built.sink.datasetName);
  if (target) return refused(target);
  const dataFlowName = `loom-pq-${itemId}`;
  await upsertWranglingDataFlow(dataFlowName, m);
  // Resolve an Integration Runtime that actually resolves in THIS factory. The
  // built-in AutoResolveIntegrationRuntime is rejected by some factories for
  // ExecuteWranglingDataflow ("invalid reference 'autoresolveintegrationruntime'"),
  // so discover/create a Managed IR. Honest-gate if that fails (no opaque 502).
  let integrationRuntimeName: string;
  try {
    integrationRuntimeName = await ensureWranglingIntegrationRuntime();
  } catch (e: any) {
    return {
      ok: false, status: 503,
      error: `No usable Integration Runtime in Data Factory '${process.env.LOOM_ADF_NAME || ''}' for the Power Query run.`,
      hint: 'The factory has no Managed Integration Runtime and one could not be created. Create a Managed (Azure) Integration Runtime in the Data Factory (Manage → Integration runtimes → New → Azure, AutoResolve), then Run again. Detail: ' + (e?.message || String(e)),
    };
  }
  const run = await runWranglingDataFlow(dataFlowName, [built.sink], { integrationRuntimeName });
  // Best-effort: persist the last run id for the editor's status pane.
  try {
    const next: WorkspaceItem = {
      ...resource,
      state: { ...(resource.state || {}), lastRunId: run.runId, lastRunAt: new Date().toISOString() },
      updatedAt: new Date().toISOString(),
    };
    await replaceItem(next);
  } catch { /* non-fatal — the run is already dispatched */ }
  return {
    ok: true, backend: 'adf', runId: run.runId, pipelineName: run.pipelineName, dataFlowName, outputQuery,
  };
}
