/**
 * Who may call, change or delete a model serving endpoint of the shared Azure ML
 * or Databricks workspace, in one place.
 *
 * An endpoint belongs to the item that Loom recorded as its creator: write
 * access to that item is needed. Every other endpoint needs the Scale role or a
 * tenant admin, who can also bind it to a model serving item; the item's editors
 * can use it from then on.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { createForItem, denyUnlessOwnOrScale } from '@/lib/api/recorded-object-access';
import { forgetObject, itemsRecording, objectRef, type OwnerItem } from '@/lib/azure/created-objects';
import { armFetch, FoundryError, workspaceArmBase } from '@/lib/azure/foundry-client';
import { getServingEndpoint, resolveServingBackend } from '@/lib/azure/model-serving-client';
import { amlWorkspaceArmPath, isAmlConfigured } from '@/lib/azure/resolve-aml-target';

const WHAT = 'serving endpoint';

/** `<subscription>/<resource group>/<workspace>` of a workspace's ARM path. */
function locationOf(armPath: string): string {
  const [, sub, rg, workspace] = /^\/subscriptions\/([^/]*)\/resourceGroups\/([^/]*)\/.*\/workspaces\/([^/]*)$/i.exec(armPath) ?? [];
  return [sub, rg, workspace].join('/').toLowerCase();
}

/** Where a workspace of this name is configured: beside the Foundry hub, and as the model serving target. */
const configuredLocations = (workspace: string): string[] => [
  workspaceArmBase(workspace), ...(isAmlConfigured() ? [amlWorkspaceArmPath()] : []),
].map(locationOf);

/**
 * The record of an endpoint, by the full location of its workspace. A record by
 * workspace name alone still counts, unless that name is configured in more than
 * one resource group.
 */
async function endpointRef(armPath: string, name: string): Promise<string> {
  const location = locationOf(armPath);
  const workspace = location.split('/')[2];
  const ref = objectRef('aml-endpoint', `${location}/${name}`);
  const byName = objectRef('aml-endpoint', `${workspace}/${name}`);
  const elsewhere = configuredLocations(workspace).some((l) => l !== location && l.endsWith(`/${workspace}`));
  if (elsewhere || (await itemsRecording(ref)).length) return ref;
  return (await itemsRecording(byName)).length ? byName : ref;
}

/** An endpoint of a named Azure ML workspace, by default the Foundry hub's. */
export const amlEndpointRef = (name: string, workspace?: string): Promise<string> => endpointRef(workspaceArmBase(workspace), name);

/** An endpoint of the backend that model serving uses. */
export const servingEndpointRef = async (name: string): Promise<string> => (
  resolveServingBackend() === 'databricks' ? objectRef('dbx-endpoint', name) : endpointRef(amlWorkspaceArmPath(), name)
);

export const denyServingEndpoint = async (session: SessionPayload, name: string, ref?: string): Promise<NextResponse | null> =>
  denyUnlessOwnOrScale(session, ref ?? await servingEndpointRef(name), WHAT, name);

/** Create a model serving endpoint for `item`. */
export const createServingFor = async <T>(session: SessionPayload, item: OwnerItem, name: string, create: () => Promise<T>): Promise<T> =>
  createForItem(session, item, await servingEndpointRef(name), WHAT, name, async () => !!(await getServingEndpoint(name)), create);

/** Create an endpoint in the Azure ML workspace a model is registered in. */
export const createAmlEndpointFor = async <T>(
  session: SessionPayload, item: OwnerItem, name: string, workspace: string | undefined, create: () => Promise<T>,
): Promise<T> => createForItem(session, item, await amlEndpointRef(name, workspace), WHAT, name, async () => {
  const res = await armFetch(`${workspaceArmBase(workspace)}/onlineEndpoints/${encodeURIComponent(name)}`);
  if (res.status === 404) return false;
  if (!res.ok) throw new FoundryError(res.status, undefined, `Loom could not check whether the endpoint name is free (HTTP ${res.status}), so nothing was created.`);
  return true;
}, create);

/** Delete an endpoint, then drop its records. */
export async function deleteEndpointAndRecord(ref: string, remove: () => Promise<void>): Promise<void> {
  await remove();
  await forgetObject(ref);
}
