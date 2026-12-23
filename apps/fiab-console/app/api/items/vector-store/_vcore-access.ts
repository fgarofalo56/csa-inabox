/**
 * The `cosmos-vcore` backend is a deployment cluster
 * (LOOM_COSMOS_VCORE_CONNECTION_STRING): tenant admin.
 */
import { NextResponse } from 'next/server';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';

export function vcoreRefusal(session: SessionPayload): NextResponse | null {
  if (!requireTenantAdmin(session)) return null;
  return NextResponse.json(
    {
      ok: false,
      code: 'admin_only',
      error: 'The Cosmos DB vCore vector store is a shared deployment cluster and is restricted to tenant admins.',
    },
    { status: 403 },
  );
}
