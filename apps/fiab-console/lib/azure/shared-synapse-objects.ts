/**
 * The linked services and datasets that Loom's installer made for every pipeline
 * of the shared Synapse workspace.
 *
 * The record is a document of its own, which no request can write. An annotation
 * in the definition is not enough, because the author of a definition writes it.
 * An object that an item records creating is that item's, also when it has the
 * name of a shared one.
 */
import { createHash } from 'node:crypto';
import { tenantSettingsContainer } from './cosmos-client';
import { itemsRecording, objectRef } from './created-objects';

export type SharedSynapseKind = 'linkedservice' | 'dataset';

/** The linked services that the installer always uses by these names. Only a tenant admin or the installer creates one. */
const INSTALLER_LINKED_SERVICES = ['azuredatabricks_linkedservice', 'ls_loom_adls'];
export const isInstallerLinkedService = (name: string): boolean =>
  [...INSTALLER_LINKED_SERVICES, process.env.LOOM_DATABRICKS_LINKED_SERVICE?.trim().toLowerCase()].includes(name.trim().toLowerCase());

const refOf = (kind: SharedSynapseKind, name: string) => objectRef(`synapse-${kind}`, name);
const idOf = (ref: string) => `shared-object:${createHash('sha256').update(ref).digest('hex')}`;

async function isRecorded(ref: string): Promise<boolean> {
  const id = idOf(ref);
  try {
    return !!(await (await tenantSettingsContainer()).item(id, id).read()).resource;
  } catch (e) {
    if ((e as { code?: number })?.code === 404) return false;
    throw e;
  }
}

/** True when every pipeline may use the object. */
export async function isSharedSynapseObject(kind: SharedSynapseKind, name: string): Promise<boolean> {
  const ref = refOf(kind, name);
  if (!(kind === 'linkedservice' && isInstallerLinkedService(name)) && !(await isRecorded(ref))) return false;
  return (await itemsRecording(ref)).length === 0;
}

/** For the installer, after it wrote the object itself. */
export async function recordSharedSynapseObject(kind: SharedSynapseKind, name: string): Promise<void> {
  const ref = refOf(kind, name);
  const id = idOf(ref);
  await (await tenantSettingsContainer()).items.upsert({ id, tenantId: id, ref });
}

/** When the object is deleted, or a caller creates another one under its name. */
export async function forgetSharedSynapseObject(kind: SharedSynapseKind, name: string): Promise<void> {
  const id = idOf(refOf(kind, name));
  await (await tenantSettingsContainer()).item(id, id).delete().catch((e: { code?: number }) => {
    if (e?.code !== 404) throw e;
  });
}

/** For the installer: may it replace this object with its own definition? Not when an item created it. */
export const installerMayReplace = async (kind: SharedSynapseKind, name: string): Promise<boolean> =>
  (await itemsRecording(refOf(kind, name))).length === 0;
