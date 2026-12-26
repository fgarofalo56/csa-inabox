/**
 * Governance-as-Code BFF — the reconcile loop. This is the route `loom policy
 * apply` calls.
 *
 *   GET  /api/admin/policy-code/reconcile  → a DRY RUN: compiles the stored set,
 *        reads live backend state, and returns the per-backend drift (nothing is
 *        mutated).
 *   POST /api/admin/policy-code/reconcile  → body `{ apply?: boolean }`.
 *        apply:false (default) = dry run; apply:true = converge every configured
 *        backend with REAL calls (self-heals drift), persist the snapshot, audit.
 *
 * Tenant-admin only. Honest-gated per backend (unconfigured backends report a
 * gate, never a silent no-op). OSS-UC path works with no Databricks/Fabric.
 */

import { NextRequest } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { loadPolicySet } from '@/lib/governance/policy-code/store';
import { PolicySetRefusedError, reconcilePolicyCode } from '@/lib/governance/policy-code/reconcile';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function tenantScope(claims: { tid?: string; oid: string }): string {
  return claims.tid || claims.oid;
}

async function run(s: SessionPayload, apply: boolean) {
  const tenantId = tenantScope(s.claims);
  const { set, exists } = await loadPolicySet(tenantId);
  if (!exists || set.statements.length === 0) {
    return apiError('no policy set has been authored yet', 409, {
      hint: 'Author or import a policy set on /admin/policy-code first.',
    });
  }
  try {
    const receipt = await reconcilePolicyCode(set, {
      apply,
      tenantId,
      updatedBy: s.claims.upn || s.claims.oid,
    });
    return apiOk({ receipt });
  } catch (e) {
    if (e instanceof PolicySetRefusedError) return apiError(e.message, 422, { code: 'row_filter_refused' });
    throw e;
  }
}

export const GET = withTenantAdmin(async (_req: NextRequest, { session: s }) => {
  try {
    return await run(s, false);
  } catch (e) {
    return apiServerError(e, 'Reconcile dry run failed');
  }
});

export const POST = withTenantAdmin(async (req: NextRequest, { session: s }) => {
  const body = await req.json().catch(() => ({}));
  const apply = body?.apply === true;
  try {
    return await run(s, apply);
  } catch (e) {
    return apiServerError(e, 'Reconcile failed');
  }
});
