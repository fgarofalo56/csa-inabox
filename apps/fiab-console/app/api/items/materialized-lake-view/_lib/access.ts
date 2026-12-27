/**
 * Whose Delta folder a definition points at. The folder follows from the names in the
 * definition, and a materialized lake view uses one that it recorded, or that no other
 * item records or defines. The caches of reports have a schema of their own.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { canUseAnItem } from '@/lib/api/recorded-object-access';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { itemsRecording, objectRef } from '@/lib/azure/created-objects';
import { resolveMlvDeltaUrl } from '@/lib/azure/materialized-lake-view-engine';
import type { MlvSpec } from '@/lib/azure/materialized-lake-view-model';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { MLV_TYPE, specFromItem } from './load';

const REPORT_CACHE = /^report_/i;

const folderOf = (spec: MlvSpec): string | null => {
  try { return resolveMlvDeltaUrl(spec); } catch { return null; }
};

/** The record of the folder that `spec` writes. */
export const mlvRef = (spec: MlvSpec): string => objectRef('mlv-table', folderOf(spec) ?? '');

/** A refusal, or null when `session` may read (or refresh) the folder of `spec` for the view `mlvId`. */
export async function denyMlvFolder(session: SessionPayload, mlvId: string, spec: MlvSpec, mode: 'read' | 'write'): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  const folder = folderOf(spec);
  if (!folder) return null; // The lake is not configured. The route says so.
  if (!REPORT_CACHE.test(spec.schema)) {
    const owners = await itemsRecording(mlvRef(spec));
    if (owners.some((o) => o.id === mlvId) || (await canUseAnItem(session, owners, mode))) return null;
    if (!owners.length) {
      const { resources } = await (await itemsContainer()).items
        .query<WorkspaceItem>({
          query: 'SELECT c.id, c.workspaceId, c.itemType, c.state FROM c WHERE c.itemType = @t',
          parameters: [{ name: '@t', value: MLV_TYPE }],
        })
        .fetchAll();
      const same = (i: WorkspaceItem) => { const s = specFromItem(i); return !!s && folderOf(s)?.toLowerCase() === folder.toLowerCase(); };
      if (!resources.some((i) => i.id !== mlvId && same(i))) return null;
    }
  }
  return requireTenantAdmin(session, {
    reason: `The view "${spec.schema}.${spec.viewName}" belongs to another item, so only a tenant admin can use it here.`,
    remediation: 'Give the view a schema or a name of its own, or ask a tenant admin.',
  });
}
