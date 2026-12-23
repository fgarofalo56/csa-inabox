/**
 * The admin-approved AI Search indexes for data agents and chat (tenant admins).
 *
 *   GET  /api/admin/search-indexes → { ok, service, enforced, indexes, incomplete }
 *   POST /api/admin/search-indexes
 *        { action: 'approve'|'remove', index }  | { action: 'enforce'|'report-only' }
 *
 * Every change is written to the audit log.
 */
import { randomSuffix } from '@/lib/util/random-id';
import { logSafeError } from '@/lib/util/log-safe';
import { NextRequest } from 'next/server';
import { apiError, apiOk, apiServerError } from '@/lib/api/respond';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { emitAuditEvent } from '@/lib/admin/audit-stream';
import { auditLogContainer } from '@/lib/azure/cosmos-client';
import { getIndex, resolveServiceName, searchConfigGate } from '@/lib/azure/search-index-client';
import { isLoomInternalIndex, LOOM_INTERNAL_INDEX_REFUSAL } from '@/lib/azure/loom-internal-indexes';
import { approvalScopeId, approveIndex, removeApproval, setEnforced } from '@/lib/azure/search-index-approvals-store';
import { searchIndexInventory } from '@/lib/azure/search-index-discovery';
import type { SessionPayload } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const REFUSAL = { reason: 'Only tenant admins approve search indexes for agents.' };
const ACTIONS = ['approve', 'remove', 'enforce', 'report-only'] as const;
type Action = (typeof ACTIONS)[number];

async function audit(session: SessionPayload, action: Action, target: string): Promise<void> {
  const who = session.claims.upn || session.claims.email || session.claims.oid;
  const tenantId = approvalScopeId();
  try {
    const log = await auditLogContainer();
    await log.items.create({
      id: `audit-${Date.now()}-${randomSuffix()}`,
      itemId: `search-index-approval:${target}`,
      tenantId,
      who,
      actorOid: session.claims.oid,
      at: new Date().toISOString(),
      kind: 'search-index-approval',
      action,
      target,
    });
  } catch (e) {
    console.warn('[search-index-approvals] audit row not written', logSafeError(e));
  }
  emitAuditEvent({
    actorOid: session.claims.oid,
    actorUpn: who,
    action: `search-index-approval.${action}`,
    targetType: 'search-index-approval',
    targetId: target,
    tenantId,
  });
}

export const GET = withTenantAdmin(async () => {
  try {
    return apiOk({ ...(await searchIndexInventory()) });
  } catch (e) {
    return apiServerError(e, 'Could not read the approved search indexes, so none are shown.');
  }
}, REFUSAL);

export const POST = withTenantAdmin(async (req: NextRequest, { session }) => {
  const body = await req.json().catch(() => ({}));
  const action = body?.action as Action;
  if (!ACTIONS.includes(action)) return apiError(`action must be one of ${ACTIONS.join(', ')}`, 400);

  try {
    if (action === 'enforce' || action === 'report-only') {
      await setEnforced(action === 'enforce', session.claims.oid);
      await audit(session, action, 'all');
      return apiOk({ enforced: action === 'enforce' });
    }

    const name = typeof body?.index === 'string' ? body.index.trim() : '';
    if (!name) return apiError('index is required', 400);
    const gate = searchConfigGate();
    if (gate) return apiError(`Azure AI Search is not configured: set ${gate.missing}.`, 503, { code: 'not_configured' });
    const service = resolveServiceName();

    if (action === 'approve') {
      if (isLoomInternalIndex(name)) return apiError(LOOM_INTERNAL_INDEX_REFUSAL, 403, { code: 'loom_internal_index' });
      // Only a real index is approved: never an alias, which can be repointed.
      const def = await getIndex(name);
      if (!def) return apiError(`AI Search index "${name}" was not found on the service.`, 404);
      await approveIndex({
        service,
        index: String(def.name || name),
        approvedBy: session.claims.oid,
        approvedByName: session.claims.upn || session.claims.email || session.claims.name,
        approvedAt: new Date().toISOString(),
      });
    } else {
      await removeApproval(service, name);
    }
    await audit(session, action, `${service}/${name}`);
    return apiOk({ index: name });
  } catch (e) {
    return apiServerError(e, 'The change was not saved.');
  }
}, REFUSAL);
