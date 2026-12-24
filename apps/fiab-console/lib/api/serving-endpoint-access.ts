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
import { forgetObject, objectRef, type OwnerItem } from '@/lib/azure/created-objects';
import { armFetch, FoundryError, hubName, workspaceArmBase } from '@/lib/azure/foundry-client';
import { getServingEndpoint, resolveServingBackend } from '@/lib/azure/model-serving-client';
import { resolveAmlTarget } from '@/lib/azure/resolve-aml-target';

const WHAT = 'serving endpoint';

/** An endpoint of a named Azure ML workspace, by default the Foundry hub's. */
export const amlEndpointRef = (name: string, workspace?: string): string => objectRef('aml-endpoint', `${workspace || hubName()}/${name}`);

/** An endpoint of the backend that model serving uses. */
export const servingEndpointRef = (name: string): string => (
  resolveServingBackend() === 'databricks' ? objectRef('dbx-endpoint', name) : amlEndpointRef(name, resolveAmlTarget().workspace)
);

export const denyServingEndpoint = (session: SessionPayload, name: string, ref = servingEndpointRef(name)): Promise<NextResponse | null> =>
  denyUnlessOwnOrScale(session, ref, WHAT, name);

/** Create a model serving endpoint for `item`. */
export const createServingFor = <T>(session: SessionPayload, item: OwnerItem, name: string, create: () => Promise<T>): Promise<T> =>
  createForItem(session, item, servingEndpointRef(name), WHAT, name, async () => !!(await getServingEndpoint(name)), create);

/** Create an endpoint in the Azure ML workspace a model is registered in. */
export const createAmlEndpointFor = <T>(
  session: SessionPayload, item: OwnerItem, name: string, workspace: string | undefined, create: () => Promise<T>,
): Promise<T> => createForItem(session, item, amlEndpointRef(name, workspace), WHAT, name, async () => {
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
