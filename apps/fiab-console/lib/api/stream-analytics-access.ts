/**
 * The access rule of the shared Stream Analytics jobs, in one place. Reads are
 * open to any signed-in user.
 *
 * A job belongs to the item that Loom recorded as its creator, or to the
 * eventstream named in the job's own owner tag: write access to that item is
 * needed to change it. The Scale role can also start and stop a job. Every other
 * job needs a tenant admin.
 */
import type { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { mayUseRecordedObject } from '@/lib/api/recorded-object-access';
import { denyItemHub } from '@/lib/api/messaging-entity-access';
import { pageItemAccess } from '@/lib/api/page-item-access';
import { objectRef, type OwnerItem } from '@/lib/azure/created-objects';
import { getJobTags, type AsaInputCreateSpec, type AsaOutputCreateSpec } from '@/lib/azure/stream-analytics-client';
import { apiError } from '@/lib/api/respond';
import { admitCallerDatabase } from '@/app/api/items/_lib/adx-caller-databases';
import { admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';
import { dfsSuffix } from '@/lib/azure/cloud-endpoints';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import type { WorkspaceItem } from '@/lib/types/workspace';

async function mayChangeJob(session: SessionPayload, name: string): Promise<boolean> {
  if (isTenantAdmin(session) || (await mayUseRecordedObject(session, objectRef('asa', name), 'write'))) return true;
  const owner = (await getJobTags(name))?.loomItemId;
  return !!owner && !!(await resolveItemAccessByOid(session, owner, 'eventstream'))?.canWrite;
}

/** A refusal, or null when `session` may change the job, or start and stop it (`run`). */
export async function denyAsaJob(session: SessionPayload, name: string, mode: 'change' | 'run' = 'change'): Promise<NextResponse | null> {
  if (await mayChangeJob(session, name)) return null;
  if (mode === 'run' && !(await denyIfNoDlzAccess(session, 'scaling'))) return null;
  return requireTenantAdmin(session, {
    reason: `Loom has no record that an item you can edit created the Stream Analytics job "${name}", so only a tenant admin can change it.`,
    remediation: 'Use a job that your item created, or ask a tenant admin.',
  });
}

const ASA_ITEM_TYPES: ReadonlySet<string> = new Set(['stream-analytics-job', 'eventstream']);

type AsaTarget = Partial<Omit<AsaInputCreateSpec, 'datasourceType' | 'authenticationMode'>> & Partial<Omit<AsaOutputCreateSpec, 'datasourceType'>> & { datasourceType: string };

/** The kinds a job signs in to only with a key, password or token of their own. */
const OWN_SECRET: Record<string, keyof AsaTarget> = {
  'microsoft.devices/iothubs': 'sharedAccessPolicyKey',
  'microsoft.storage/table': 'storageAccountKey',
  'microsoft.servicebus/queue': 'sharedAccessPolicyKey',
  'microsoft.servicebus/topic': 'sharedAccessPolicyKey',
  'microsoft.sql/server/database': 'password',
  powerbi: 'refreshToken',
};

/**
 * The folder a blob pattern stays in: the part before the first `{token}`, up to
 * its last "/". An input reads every blob whose name starts with the pattern.
 */
function fixedFolder(pattern: string): string {
  if (/\\|(^|\/)\.{1,2}(\/|$)/.test(pattern)) throw new EndpointRefusedError('The path pattern cannot contain "." or ".." segments or a backslash.', 400);
  const fixed = pattern.split('{', 1)[0];
  return fixed.slice(0, Math.max(0, fixed.lastIndexOf('/')));
}

/** The sign-ins a blob or KQL connection can ask for. None means: the key when there is one, else the identity. */
const AUTH_MODES: ReadonlySet<unknown> = new Set([undefined, '', 'ConnectionString', 'Msi']);

/** Throws unless `session` may use the storage folder or KQL database with the deployment's identity. */
async function admitData(session: SessionPayload, item: OwnerItem, spec: AsaTarget, write: boolean): Promise<void> {
  if (/^microsoft\.storage\/blob$/i.test(spec.datasourceType)) {
    const account = String(spec.storageAccount ?? '');
    if (!/^[a-z0-9]{3,24}$/.test(account)) throw new EndpointRefusedError('Enter the name of the storage account: 3 to 24 lowercase letters and digits.', 400);
    await admitStorageRead(`abfss://${spec.container ?? ''}@${account}.${dfsSuffix()}/${fixedFolder(String(spec.pathPattern ?? ''))}`, session, { write });
  } else {
    await admitCallerDatabase({ database: String(spec.kustoDatabase ?? ''), clusterUri: spec.kustoClusterUrl, item: item as Pick<WorkspaceItem, 'state'> }, session, { write });
  }
}

/**
 * A refusal, or null when a job of `item` may read (inputs) or write (outputs)
 * what each spec names. A spec with its own key uses that key. Without one the
 * job signs in with the deployment's identity: the event hub must be one the
 * item may use, a storage folder must be in a lakehouse and a database must
 * belong to a KQL item that `session` can open, or edit for an output. A tenant
 * admin may use any.
 */
export async function denyAsaTargets(
  session: SessionPayload, item: OwnerItem, specs: readonly AsaTarget[], mode: 'read' | 'write',
): Promise<NextResponse | null> {
  for (const spec of specs) {
    const kind = spec.datasourceType.toLowerCase();
    if (/eventhub/.test(kind)) {
      if (spec.sharedAccessPolicyKey) continue;
      // Inputs and outputs name their namespace in different fields; the other field is not sent.
      const namespace = mode === 'read' ? spec.serviceBusNamespace : spec.namespace;
      const denied = await denyItemHub(session, item, spec.eventHubName ?? '', mode, namespace?.split('.')[0]);
      if (denied) return denied;
      continue;
    }
    if (isTenantAdmin(session)) continue;
    const secret = OWN_SECRET[kind];
    if (secret) {
      if (spec[secret]) continue;
      return requireTenantAdmin(session, {
        reason: `The input or output "${spec.name ?? ''}" has no key, password or sign-in of its own.`,
        remediation: 'Enter the one of the service it connects to, or ask a tenant admin.',
      });
    }
    const blob = kind === 'microsoft.storage/blob';
    if (!blob && !kind.startsWith('microsoft.kusto/')) {
      return requireTenantAdmin(session, { reason: `Only a tenant admin can connect a job to "${spec.datasourceType}".`, remediation: 'Choose another kind, or ask a tenant admin.' });
    }
    // The mode goes to the job as it is, so one Loom does not know could use the identity next to a key.
    if (!AUTH_MODES.has(spec.authenticationMode)) {
      return apiError('The authentication mode must be "Msi" or "ConnectionString".', 400);
    }
    if (blob && spec.storageAccountKey && spec.authenticationMode !== 'Msi') continue;
    try {
      await admitData(session, item, spec, mode === 'write');
    } catch (e) {
      if (!(e instanceof EndpointRefusedError)) throw e;
      return apiError(e.message, e.status, { code: e.code });
    }
  }
  return null;
}

/** `denyAsaTargets` for the item page the request came from. */
export async function denyAsaTarget(
  req: NextRequest, session: SessionPayload, spec: AsaTarget, mode: 'read' | 'write',
): Promise<NextResponse | null> {
  const access = await pageItemAccess(req, session, ASA_ITEM_TYPES);
  return denyAsaTargets(session, access?.canWrite ? access.item : { id: '', workspaceId: '' }, [spec], mode);
}
