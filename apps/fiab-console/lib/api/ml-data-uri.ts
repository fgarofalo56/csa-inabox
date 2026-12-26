/**
 * The address of the data that a data asset or a training job reads. The Azure ML
 * workspace reads it with its own identity, so it is checked for the caller:
 *
 *   - a path on Azure Storage, or in a datastore of the workspace, must be in a
 *     lakehouse the caller can open. A datastore outside the lake needs the Scale
 *     role instead;
 *   - `azureml:<asset>:<version>` and the output of a job follow the item that
 *     recorded the asset or the job, and the data behind an asset is checked too;
 *   - a web address, and a SAS address, must be outside the storage accounts of
 *     this deployment.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { refusalOf } from '@/lib/api/dq-access';
import { denyMlRead, mlRef } from '@/lib/api/ml-object-access';
import { apiError } from '@/lib/api/respond';
import { dfsSuffix } from '@/lib/azure/cloud-endpoints';
import { admitStorageAccount, endpointHost, EndpointRefusedError, isLakeAccount, isStorageAccountName, storageAccountOf } from '@/lib/azure/endpoint-host-policy';
import { admitSasUrl, admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';

type Admitted = { uri: string; denied?: undefined } | { denied: NextResponse };

/** Where a datastore of the ML workspace keeps its files. */
export interface DataStore { name: string; accountName?: string; containerName?: string; filesystem?: string }
/** A data asset of the workspace, with the address of each version. */
export interface DataAssetInfo { container: { latestVersion?: string } | null; versions: Array<{ version?: unknown; dataUri?: string }> }
/** The ML workspace that will read the data. */
export interface DataWorkspace {
  name?: string;
  store: (name: string) => Promise<DataStore | null>;
  asset: (name: string) => Promise<DataAssetInfo>;
}

const ASSET = /^azureml:([A-Za-z0-9_.-]+)(?::([A-Za-z0-9_.-]+)|@([A-Za-z0-9_.-]+))$/i;
const JOB_OUTPUT = /^azureml:\/\/jobs\/([A-Za-z0-9_.-]+)\/outputs\/[A-Za-z0-9_./ =-]*$/i;
/** How Azure ML stores the address of a datastore path in a data asset. */
const STORED = /^azureml:\/\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/(?:providers\/Microsoft\.MachineLearningServices\/)?workspaces\/([^/]+)\/(datastores\/.*)$/i;
const DATASTORE = /^azureml:\/\/datastores\/([A-Za-z0-9_]+)\/paths\/(.*)$/i;

/** The storage account a host of any storage service of this cloud belongs to, or ''. */
function accountOfHost(host: string): string {
  const domain = dfsSuffix().slice(dfsSuffix().indexOf('.'));
  const account = host.split('.')[0].replace(/-secondary$/, '');
  return (host.endsWith(domain) || host.endsWith('.storage.azure.net')) && isStorageAccountName(account) ? account : '';
}

/** Throws when `host` is a storage account of this deployment, or when that cannot be told. */
async function refuseOwnAccount(host: string): Promise<void> {
  const account = accountOfHost(host);
  if (!account) return;
  try {
    await admitStorageAccount(account);
  } catch (e) {
    if (e instanceof EndpointRefusedError && e.status === 403) return;
    throw e;
  }
  throw new EndpointRefusedError(`'${host}' is in a storage account of this deployment. Give the path of a folder or file in a lakehouse you can open, without a SAS signature.`);
}

async function admitDatastorePath(session: SessionPayload, name: string, path: string, workspace: DataWorkspace): Promise<Admitted> {
  const store = await workspace.store(name);
  const container = store?.filesystem || store?.containerName;
  if (!store?.accountName || !container) {
    return { denied: apiError(`The datastore "${name}" was not found, or is not on Azure Storage, so Loom cannot check who may read it.`, 400) };
  }
  let at = '';
  const denied = await refusalOf(async () => {
    at = (await admitStorageRead(`abfss://${container}@${store.accountName}.${dfsSuffix()}/${path}`, session)).path;
  });
  const uri = `azureml://datastores/${name}/paths/${at || path}`;
  if (!denied) return { uri };
  // The workspace's own files are not in the lake, so no lakehouse says who may read them. A path with '..', '%', '?' or '#' got a 400 above.
  if (denied.status === 403 && !isLakeAccount(store.accountName) && !path.includes('\\') && !(await denyIfNoDlzAccess(session, 'scaling'))) return { uri };
  return { denied };
}

/** A version of a data asset, once the caller may read the data behind it. */
async function admitAsset(session: SessionPayload, name: string, version: string, label: string, workspace: DataWorkspace): Promise<Admitted> {
  const denied = await denyMlRead(session, 'aml-data', name, workspace.name);
  if (denied) return { denied };
  if (label && label.toLowerCase() !== 'latest') return { denied: apiError('Name a version of the data asset (azureml:name:version) or @latest.', 400) };
  const { container, versions } = await workspace.asset(name);
  const wanted = version || String(container?.latestVersion || versions[0]?.version || '');
  const found = versions.find((v) => String(v.version) === wanted);
  if (!found?.dataUri) return { denied: apiError(`The data asset "${name}" has no version "${wanted || label}" that Loom can check.`, 404) };
  const uri = `azureml:${name}:${wanted}`;
  if (!requireTenantAdmin(session)) return { uri };
  const stored = STORED.exec(found.dataUri);
  const here = stored && mlRef('aml-data', 'x', stored[1]) === mlRef('aml-data', 'x', workspace.name);
  const address = here ? `azureml://${stored[2]}` : found.dataUri;
  if (ASSET.test(address)) return { denied: apiError(`The data asset "${name}" points to another data asset, so Loom cannot check who may read it.`, 400) };
  const data = await admitDataUri(session, address, workspace);
  return data.denied ? data : { uri };
}

async function admitReference(session: SessionPayload, text: string, workspace: DataWorkspace): Promise<Admitted> {
  const asset = ASSET.exec(text);
  const job = JOB_OUTPUT.exec(text)?.[1];
  const store = DATASTORE.exec(text);
  if (store) return admitDatastorePath(session, store[1], store[2], workspace);
  if (asset) return admitAsset(session, asset[1], asset[2] ?? '', asset[3] ?? '', workspace);
  const denied = job && !text.includes('..') ? await denyMlRead(session, 'aml-job', job)
    : requireTenantAdmin(session, {
      reason: 'Loom can check a data asset (azureml:name:version), a job output and a datastore path of this workspace, so only a tenant admin can use another azureml: address.',
      remediation: 'Pick the data with Browse, or ask a tenant admin.',
    });
  return denied ? { denied } : { uri: text };
}

/** The address to register or train on as it was checked, or the refusal. */
export async function admitDataUri(session: SessionPayload, raw: string, workspace: DataWorkspace): Promise<Admitted> {
  const text = raw.trim();
  if (/^azureml:/i.test(text)) return admitReference(session, text, workspace);
  // An address that two readers could split into different hosts is not used.
  if (/[\\\p{Cc}]/u.test(text)) return { denied: apiError('An address cannot contain a backslash or a control character.', 400) };
  if (/^https?:/i.test(text) && (/^https:\/\/([a-z0-9.-]+)(?:[/?#]|$)/i.exec(text)?.[1].toLowerCase() ?? '-') !== endpointHost(text)) {
    return { denied: apiError('A web address starts with https:// and a host name, without a user name or a port.', 400) };
  }
  let uri = text;
  const denied = await refusalOf(async () => {
    const host = /^https:/i.test(text) ? endpointHost(text) : '';
    const signed = host && storageAccountOf(host) ? admitSasUrl(text) : null;
    if (host && (signed || !storageAccountOf(host))) {
      await refuseOwnAccount(host);
      uri = signed ?? text;
      return;
    }
    const at = await admitStorageRead(text, session);
    uri = host ? at.url : at.abfss;
  });
  return denied ? { denied } : { uri };
}
