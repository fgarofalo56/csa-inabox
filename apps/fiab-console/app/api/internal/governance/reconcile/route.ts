/**
 * POST /api/internal/governance/reconcile: the governance autopilot sweep (W5a, DESIGN s5.2 ii).
 *
 * Body (all optional): `{ cursor?: string, limit?: number, trigger?: 'sweep' | 'manual' }`.
 * One call processes one bounded page and returns `nextCursor` (null when the sweep is done), so a
 * caller (the W5b Container App Job, W8a "Reconcile now") loops until it is null.
 *
 * Auth: the shared, bicep-wired internal trust token (LOOM_INTERNAL_TOKEN) as
 * `Authorization: Bearer <token>` or `x-loom-internal-token`, like the other internal timer routes.
 * It is deliberately NOT cookie-authenticated: a signed-in user's session cookie is never read here,
 * so a user cannot trigger or widen a sweep that enumerates workspaces they do not own. It FAILS
 * CLOSED (401) when the token env var is unset or the token differs.
 *
 * Response carries counts and binding ids only: no Purview payloads, no item contents, no secrets.
 */
import { NextRequest } from 'next/server';
import { isValidInternalToken, INTERNAL_TOKEN_HEADER } from '@/lib/auth/internal-token';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { governanceEnrollEnabled } from '@/lib/azure/governance-triggers';
import { CursorError, runGovernanceSweep } from '@/lib/azure/governance-reconcile';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function authed(req: NextRequest): boolean {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  return isValidInternalToken(bearer || null) || isValidInternalToken(req.headers.get(INTERNAL_TOKEN_HEADER));
}

export async function POST(req: NextRequest) {
  if (!authed(req)) return apiError('invalid internal token', 401, { code: 'bad_internal_token' });
  if (!governanceEnrollEnabled()) return apiOk({ status: 'disabled', reason: 'LOOM_GOVERNANCE_ENROLL=off' });
  if (!process.env.LOOM_PURVIEW_ACCOUNT) {
    return apiOk({ status: 'disabled', reason: 'Microsoft Purview is not provisioned in this deployment (LOOM_PURVIEW_ACCOUNT is unset)' });
  }

  const body = (await req.json().catch(() => ({}))) as { cursor?: unknown; limit?: unknown; trigger?: unknown };
  const cursor = typeof body.cursor === 'string' ? body.cursor : undefined;
  const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : undefined;
  const trigger = body.trigger === 'manual' ? 'manual' : 'sweep';
  try {
    return apiOk({ status: 'ok', ...(await runGovernanceSweep({ cursor, limit, trigger })) });
  } catch (e) {
    if (e instanceof CursorError) return apiError(e.message, 400, { code: 'bad_cursor' });
    return apiServerError(e);
  }
}
