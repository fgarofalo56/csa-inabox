/**
 * Which Fabric workspace the Console's own identity uses for a Loom workspace.
 *
 * It is the workspace's Power BI / Fabric mapping, when a tenant admin saved it
 * (`consoleAccess`, set by the server). A mapping saved by anyone else, and the
 * workspace's free-text `capacity`, name a workspace and permit nothing: a tenant
 * admin may still use the one they name, everyone else is refused.
 */
import type { NextResponse } from 'next/server';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import type { Workspace } from '@/lib/types/workspace';

export const FABRIC_WORKSPACE_ADMIN_ONLY = {
  reason:
    'Loom reads this Fabric workspace with its own identity, so a tenant admin has to approve it. '
    + 'Ask a tenant admin to save it under Workspace settings, Power BI.',
};

function namedByCapacity(ws: Workspace): string {
  const cap: unknown = ws.capacity;
  if (cap && typeof cap === 'object') {
    const c = cap as { fabricWorkspaceId?: unknown; id?: unknown };
    return String(c.fabricWorkspaceId || c.id || '');
  }
  return typeof cap === 'string' ? cap.trim() : '';
}

/** The Fabric workspace a Loom workspace names, and whether a tenant admin approved it. */
export function consoleFabricTarget(ws: Workspace | null): { id: string; approved: boolean } {
  const mapping = ws?.pbiWorkspaceMapping;
  const id = mapping?.pbiWorkspaceId || (ws ? namedByCapacity(ws) : '');
  return { id, approved: !!mapping?.pbiWorkspaceId && mapping.consoleAccess === true };
}

/** `null` when this caller may have the Console identity use the target. Access to the Loom workspace is checked first, by the route. */
export function denyFabricTarget(session: SessionPayload, target: { id: string; approved: boolean }): NextResponse | null {
  return target.id && !target.approved ? requireTenantAdmin(session, FABRIC_WORKSPACE_ADMIN_ONLY) : null;
}
