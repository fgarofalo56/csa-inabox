/**
 * Objects that Loom's own identity creates in the Fabric workspace of the
 * deployment. Everyone's items share that workspace, and an object is found there
 * by its name, so a name alone does not say whose it is.
 *
 * The item that creates an object records its id (`lib/azure/created-objects`).
 * Fabric can accept a create without returning an id, so the item records the
 * name before it creates, and the next run changes that into the id. An object
 * that this item did not record is not updated, except for a tenant admin. When no
 * other item records the object, that update records it for this item, so the
 * people who can edit the item can update it afterwards.
 *
 * In any other workspace the caller's own account is used
 * (`lib/auth/own-account`), and Fabric decides what it may change.
 */
import { ownAccountOnly, refusedOwnAccount } from '@/lib/auth/own-account';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { createdBy, forgetObject, itemRecords, itemsRecording, loadOwner, objectRef, recordCreatedObject } from '@/lib/azure/created-objects';
import type { ProvisionerInput, ProvisionResult } from './provisioners/types';

type Owner = Pick<ProvisionerInput, 'session' | 'cosmosItemId' | 'workspaceId' | 'displayName'>;

const idRef = (ws: string, id: string) => objectRef('fabric-object', `${ws}/${id}`);
const nameRef = (ws: string, type: string, name: string) => objectRef('fabric-object', `${ws}/${type}/${name}`);

/** The result when Loom needed the caller's own account and could not use it, with the reason; null for any other error. */
export const ownAccountGate = (e: unknown, steps: string[]): ProvisionResult | null =>
  refusedOwnAccount(e)
    ? { status: 'remediation', gate: { reason: 'Loom could not use your own account for this workspace.', remediation: (e as Error).message }, steps }
    : null;

/** A refusal when the object with this item's name belongs to something else, or null when the item may update it. */
export async function denyForeignObject(input: Owner, ws: string, type: string, id: string): Promise<ProvisionResult | null> {
  if (ownAccountOnly()) return null;
  const item = await loadOwner(input.cosmosItemId, input.workspaceId);
  const ref = idRef(ws, id);
  if (itemRecords(item, ref)) return null;
  const name = nameRef(ws, type, input.displayName);
  const recorders = await itemsRecording(ref);
  const receipt = (item.state?.provisioning as { resourceId?: string } | undefined)?.resourceId;
  if (!recorders.length && (itemRecords(item, name) || receipt === id)) {
    await forgetObject(name);
    await recordCreatedObject(item, ref);
    return null;
  }
  if (requireTenantAdmin(input.session) === null) {
    if (!recorders.length) await recordCreatedObject(item, ref);
    return null;
  }
  return {
    status: 'failed',
    error: `The Fabric workspace of this deployment already has a ${type} named "${input.displayName}", and this item did not create it, `
      + 'so Loom did not change it. Rename this item, or ask a tenant admin to update the object.',
    steps: [],
  };
}

/**
 * Create the object and record it for the item. `outcome` reads the answer: the
 * id when there is one, and whether Fabric refused. A thrown error with a 4xx
 * status is a refusal too. After any other error the object may exist, so the
 * item keeps the name and a retry finds its own object.
 */
export async function createFabricObject<T>(
  input: Owner, ws: string, type: string, create: () => Promise<T>, outcome: (answer: T) => { id?: string; refused?: boolean },
): Promise<T> {
  if (ownAccountOnly()) return create();
  const item = await loadOwner(input.cosmosItemId, input.workspaceId);
  const name = nameRef(ws, type, input.displayName);
  const hadName = createdBy(item).includes(name);
  if (!hadName) await recordCreatedObject(item, name);
  let answer: T;
  try {
    answer = await create();
  } catch (e) {
    const status = Number((e as { status?: number } | null)?.status);
    if (!hadName && status >= 400 && status < 500 && status !== 408) await forgetObject(name);
    throw e;
  }
  const { id, refused } = outcome(answer);
  if (refused) { if (!hadName) await forgetObject(name); return answer; }
  if (id) {
    await forgetObject(name);
    await recordCreatedObject(item, idRef(ws, id));
  }
  return answer;
}
