/**
 * GET /api/search-indexes/status?name=<index>&name=<index>
 *   → { ok, enforced, statuses: { <name>: 'approved'|'own-source'|'not-approved' } }
 *
 * For builders: whether the names they already hold are approved for agents. It
 * lists nothing, and a name that does not exist reads as not approved.
 */
import { NextRequest } from 'next/server';
import { apiError, apiOk, apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';
import { checkSearchIndex } from '@/lib/azure/search-index-gate';
import { readApprovalList } from '@/lib/azure/search-index-approvals-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_NAMES = 100;

export const GET = withSession(async (req: NextRequest, { session }) => {
  const names = [...new Set(req.nextUrl.searchParams.getAll('name').filter(Boolean))];
  if (names.length > MAX_NAMES) return apiError(`At most ${MAX_NAMES} names per request.`, 400);
  try {
    const { enforced } = await readApprovalList();
    const statuses: Record<string, 'approved' | 'own-source' | 'not-approved'> = {};
    for (const name of names) {
      const check = await checkSearchIndex({ name, via: 'picker', userOid: session.claims.oid, record: false });
      if (!check.ok && check.code === 'approval_unavailable') return apiError(check.message, 503, { code: check.code });
      statuses[name] = check.ok && check.approval !== 'report-only' ? check.approval : 'not-approved';
    }
    return apiOk({ enforced, statuses });
  } catch (e) {
    return apiServerError(e, 'Could not read the approved search indexes');
  }
});
