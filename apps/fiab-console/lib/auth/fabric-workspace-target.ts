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

/** The Fabric workspace to use, a refusal, or neither when the workspace names none. */
export function fabricWorkspaceTarget(
  session: SessionPayload,
  ws: Workspace | null,
): { id?: string; denied?: undefined } | { id?: undefined; denied: NextResponse } {
  const mapping = ws?.pbiWorkspaceMapping;
  if (mapping?.consoleAccess === true && mapping.pbiWorkspaceId) return { id: mapping.pbiWorkspaceId };
  const named = mapping?.pbiWorkspaceId || (ws ? namedByCapacity(ws) : '');
  if (!named) return {};
  const denied = requireTenantAdmin(session, FABRIC_WORKSPACE_ADMIN_ONLY);
  return denied ? { denied } : { id: named };
}
