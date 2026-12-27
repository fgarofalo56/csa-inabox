/**
 * GET /api/governance/dlp/schemas
 *
 * Enumerate user schemas in the env-bound Synapse dedicated SQL pool so the DLP
 * restrict-access wizard can offer a schema dropdown (no free-text schema, per
 * loom-no-freeform-config). Returns an honest config-gate when the Azure-native
 * warehouse is not configured (LOOM_SYNAPSE_WORKSPACE / LOOM_SYNAPSE_DEDICATED_POOL).
 *
 * ACCESS: tenant admin, like the restriction that the schema is picked for.
 */
import { NextResponse } from 'next/server';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { listWarehouseSchemas } from '@/lib/azure/access-policy-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async (_req, { session: s }) => {
  const denied = requireTenantAdmin(s, {
    reason: 'The schemas of the shared warehouse are shown to a tenant admin.',
    remediation: 'Ask a tenant admin to restrict access to the schema.',
  });
  if (denied) return denied;
  try {
    const res = await listWarehouseSchemas();
    if ('gate' in res) {
      return NextResponse.json({ ok: false, code: 'warehouse_not_configured', error: res.gate }, { status: 503 });
    }
    return NextResponse.json({ ok: true, schemas: res.schemas });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: (e?.message || String(e)).slice(0, 400) }, { status: 502 });
  }
});
