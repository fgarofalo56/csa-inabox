/**
 * #5614 - read a Stream Analytics job's inputs WITH their datasource, so a
 * query save can tell whether the job reads a SHARED workspace Event Hub
 * (`loom-ws-<ws>`) and which aliases name a raw stream.
 *
 * `stream-analytics-client.getJob` maps inputs down to `{ name, type }` and
 * drops the datasource; this is the one read that keeps `eventHubName`. A read
 * failure THROWS (with the real status) - callers fail closed rather than
 * assuming "no shared input".
 */
import { armGet } from './arm-client';
import { readAsaConfig } from './stream-analytics-client';
import { isSharedWorkspaceHubName } from './backing-name';

const API = '2021-10-01-preview';
const MAX_PAGES = 10;

export interface AsaJobInputRef {
  name: string;
  /** 'Stream' | 'Reference' (missing -> treated as Stream). */
  type: string;
  datasourceType: string;
  eventHubName?: string;
}

export async function listAsaJobInputs(jobName: string): Promise<AsaJobInputRef[]> {
  if (!jobName) throw new Error('listAsaJobInputs: jobName is required');
  const cfg = readAsaConfig();
  let path: string | undefined =
    `/subscriptions/${cfg.subscriptionId}/resourceGroups/${cfg.resourceGroup}/providers/Microsoft.StreamAnalytics/streamingjobs/${encodeURIComponent(jobName)}/inputs?api-version=${API}`;
  const out: AsaJobInputRef[] = [];
  for (let page = 0; path; page++) {
    if (page >= MAX_PAGES) throw new Error(`ASA inputs of '${jobName}' did not fit in ${MAX_PAGES} pages; refusing to judge a partial list.`);
    const body: { value?: any[]; nextLink?: string } = await armGet(path);
    for (const i of body?.value || []) {
      const ds = i?.properties?.datasource || {};
      out.push({
        name: String(i?.name || ''),
        type: String(i?.properties?.type || 'Stream'),
        datasourceType: String(ds?.type || ''),
        ...(typeof ds?.properties?.eventHubName === 'string' ? { eventHubName: ds.properties.eventHubName } : {}),
      });
    }
    path = body?.nextLink || undefined;
  }
  return out;
}

/** Inputs that read a shared workspace hub (`loom-ws-` prefix). */
export function sharedHubInputs(inputs: readonly AsaJobInputRef[]): AsaJobInputRef[] {
  return inputs.filter((i) => isSharedWorkspaceHubName(i.eventHubName));
}

/** Aliases of every input that is not reference data - each one is a raw event stream. */
export function streamInputAliases(inputs: readonly AsaJobInputRef[]): string[] {
  return inputs.filter((i) => i.type.toLowerCase() !== 'reference').map((i) => i.name).filter(Boolean);
}
