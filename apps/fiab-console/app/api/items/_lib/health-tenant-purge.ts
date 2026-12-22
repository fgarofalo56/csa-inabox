/**
 * Recycle-bin purge gate for health tenants (#5942). Purge is the permanent
 * step, so this is where a recycled health tenant is destroyed. A caller with no
 * user session cannot be checked for health.tenant-admin, so the item is kept.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { apiError } from '@/lib/api/respond';
import { readBinding } from '@/lib/install/provisioners/health-tenant';
import { healthTenantDeleteGate } from './health-tenant-delete';

export class HealthTenantPurgeRefused extends Error {
  constructor(readonly response: NextResponse) {
    super('health-tenant purge refused');
    this.name = 'HealthTenantPurgeRefused';
  }
}

export async function assertHealthTenantPurgeable(
  item: Pick<WorkspaceItem, 'id' | 'itemType' | 'state'>,
  session: SessionPayload | undefined,
): Promise<void> {
  if (!session) {
    const tenantId = readBinding(item.state as Record<string, unknown> | undefined)?.tenantId;
    if (!tenantId) return;
    const message = `The item was NOT purged: it has a health tenant "${tenantId}" and this purge has no signed-in user to authorize destroying it.`;
    console.warn(`[health-tenant] kept recycled item ${item.id}: ${message}`);
    throw new HealthTenantPurgeRefused(apiError(message, 403, { code: 'health_purge_needs_session' }));
  }
  const { refusal } = await healthTenantDeleteGate(item, session);
  if (refusal) throw new HealthTenantPurgeRefused(refusal);
}
