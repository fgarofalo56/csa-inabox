/**
 * Which Foundry data asset a dataset item stands for: the one Loom recorded the
 * item as creating. Its details, preview and lineage need read access to the
 * item. A tenant admin may also open a data asset by name.
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { mlRef } from '@/lib/api/ml-object-access';
import { createdBy, type OwnerItem } from '@/lib/azure/created-objects';

/** The `code` the dataset editor recognises for this refusal. */
export const DATASET_ITEM_NOT_FOUND = 'dataset_item_not_found';

/** 404 for a caller who cannot read a dataset item with this id. */
export function datasetItemNotFound(): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: 'No dataset item you can read has this id.',
      code: DATASET_ITEM_NOT_FOUND,
      remediation: 'Open the dataset item that created the data asset, or ask its owner for access. A tenant admin can open a data asset by name.',
    },
    { status: 404 },
  );
}

export interface DatasetAsset { name: string; project?: string }

/** The newest asset the item recorded, in `project` when one is named. */
function recordedAsset(item: OwnerItem, project?: string): DatasetAsset | null {
  const prefix = 'aml-data:';
  const hub = mlRef('aml-data', '').slice(prefix.length, -1);
  const assets = createdBy(item).filter((ref) => ref.startsWith(prefix)).map((ref) => {
    const at = ref.slice(prefix.length);
    const slash = at.indexOf('/');
    return { workspace: at.slice(0, slash), name: at.slice(slash + 1) };
  });
  const asset = assets.filter((a) => !project || a.workspace === project.toLowerCase()).pop();
  return asset ? { name: asset.name, project: project || (asset.workspace === hub ? undefined : asset.workspace) } : null;
}

/** The asset of the route's `[id]`; null for an item without one. */
export async function datasetAssetOf(
  session: SessionPayload, id: string, project?: string,
): Promise<{ asset: DatasetAsset | null; byName?: boolean; denied?: undefined } | { denied: NextResponse }> {
  const access = await resolveItemAccessByOid(session, id, 'dataset');
  if (access) return { asset: recordedAsset(access.item, project) };
  return isTenantAdmin(session) ? { asset: { name: id, project }, byName: true } : { denied: datasetItemNotFound() };
}
