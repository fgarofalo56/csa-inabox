/**
 * Who may create, change or delete a job, registered model, data asset,
 * environment, agent or prompt flow of the shared Azure ML and AI Foundry
 * workspaces, in one place. Lists are open to any signed-in user.
 *
 * A new object needs edit access to the open machine learning or AI item, which
 * then owns it, or the Scale role. Changing one needs edit access to the item
 * that owns it, or the Scale role. Its output, and a run of it, need read access
 * to that item, or the Scale role.
 */
import type { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { pageItemAccess } from '@/lib/api/page-item-access';
import { createForItem, denyUnlessOwnOrScale, mayUseRecordedObject } from '@/lib/api/recorded-object-access';
import { apiError } from '@/lib/api/respond';
import { refusalOf } from '@/lib/api/dq-access';
import { NameInUseError, objectRef, recordCreatedObject, type OwnerItem } from '@/lib/azure/created-objects';
import { endpointHost, storageAccountOf } from '@/lib/azure/endpoint-host-policy';
import { hubName } from '@/lib/azure/foundry-client';
import { admitSasUrl, admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';

/** Each kind with its name in messages. */
const KINDS = {
  'aml-job': 'job or run',
  'aml-model': 'registered model',
  'aml-data': 'data asset',
  'aml-env': 'environment',
  'foundry-agent': 'agent',
  'prompt-flow': 'prompt flow',
} as const;
export type MlKind = keyof typeof KINDS;

const ML_ITEM_TYPES: ReadonlySet<string> = new Set([
  'ai-foundry-hub', 'ai-foundry-project', 'automl', 'data-agent', 'dataset', 'evaluation', 'ml-experiment', 'ml-model',
  'notebook', 'operations-agent', 'prompt-flow',
]);

/** Models, data assets and flows are named inside a workspace, by default the Foundry hub's. */
export const mlRef = (kind: MlKind, name: string, workspace?: string): string => (
  kind === 'aml-job' || kind === 'aml-env' || kind === 'foundry-agent'
    ? objectRef(kind, name)
    : objectRef(kind, `${(workspace || hubName()).toLowerCase()}/${name}`)
);

/** A refusal, or null when `session` may change or delete the object. */
export const denyMlObject = (session: SessionPayload, kind: MlKind, name: string, workspace?: string): Promise<NextResponse | null> =>
  denyUnlessOwnOrScale(session, mlRef(kind, name, workspace), KINDS[kind], name);

/** A refusal, or null when `session` may read what the object holds, or run it without changing it. */
export async function denyMlRead(session: SessionPayload, kind: MlKind, name: string, workspace?: string): Promise<NextResponse | null> {
  if (await mayUseRecordedObject(session, mlRef(kind, name, workspace), 'read')) return null;
  if (!(await denyIfNoDlzAccess(session, 'scaling'))) return null;
  return requireTenantAdmin(session, {
    reason: `Loom has no record that an item you can open created the ${KINDS[kind]} "${name}", so only a tenant admin or someone with the Scale role can open or run it here.`,
    remediation: `Ask for access to the item that created the ${KINDS[kind]}, or ask a tenant admin.`,
  });
}

/**
 * The address to register or train on. A path on Azure Storage must be in a
 * lakehouse `session` can open, and comes back as it was checked. A reference
 * into the ML workspace, a web address and a SAS address are used as they are.
 */
export async function admitDataUri(session: SessionPayload, raw: string): Promise<{ uri: string; denied?: undefined } | { denied: NextResponse }> {
  const text = raw.trim();
  if (/^azureml:/i.test(text)) return { uri: text };
  let uri = text;
  const denied = await refusalOf(async () => {
    if (/^https:/i.test(text)) {
      const host = endpointHost(text);
      if (host && !storageAccountOf(host)) return;
      const sas = admitSasUrl(text);
      if (sas) { uri = sas; return; }
    }
    const at = await admitStorageRead(text, session);
    uri = /^https:/i.test(text) ? at.url : at.abfss;
  });
  return denied ? { denied } : { uri };
}

/** The open item that new work belongs to; null for someone with the Scale role who works outside one. */
export async function mlWorkItem(req: NextRequest, session: SessionPayload): Promise<{ item: OwnerItem | null } | { denied: NextResponse }> {
  const access = await pageItemAccess(req, session, ML_ITEM_TYPES);
  if (access?.canWrite) return { item: access.item };
  if (!(await denyIfNoDlzAccess(session, 'scaling'))) return { item: null };
  const denied = requireTenantAdmin(session, {
    reason: 'This needs edit access to the machine learning or AI item you are working in, or the Scale role.',
    remediation: 'Open a saved item you can edit and try again, or ask a tenant admin.',
  });
  return denied ? { denied } : { item: null };
}

/** Create an object under a name the caller chose, for `item` when there is one. Requests for one name do not overlap. */
export const createMlObject = <T>(
  session: SessionPayload, item: OwnerItem | null, kind: MlKind, name: string, workspace: string | undefined,
  exists: () => Promise<boolean>, create: () => Promise<T>,
): Promise<T> => createForItem(session, item, mlRef(kind, name, workspace), KINDS[kind], name, exists, create);

/** Record an object whose name the service chose. */
export async function recordMlObject(item: OwnerItem | null, kind: MlKind, name: string | undefined, workspace?: string): Promise<void> {
  if (item && name) await recordCreatedObject(item, mlRef(kind, name, workspace));
}

/** The answer for a name that is in use, or null for any other error. */
export const nameInUse = (e: unknown): NextResponse | null =>
  (e instanceof NameInUseError ? apiError(e.message, e.status, { code: e.code }) : null);
