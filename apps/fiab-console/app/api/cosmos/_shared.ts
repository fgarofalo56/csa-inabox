/**
 * Shared helpers for the Cosmos DB account navigator BFF routes.
 *
 * Every route:
 *   1. requires a tenant admin (`withTenantAdmin`: 401 without a session, 403
 *      otherwise) before anything else,
 *   2. checks cosmosConfigGate() and emits an HONEST 503
 *      { ok:false, code:'not_configured', missing, hint } when the navigator
 *      account isn't wired (per no-vaporware.md — never a fake list),
 *   3. otherwise calls the real ARM control plane via cosmos-account-client.
 *
 * Writes additionally refuse Loom's own databases (`loomStoreWriteRefusal`).
 */

import { NextResponse } from 'next/server';
import type { TenantAdminRefusal } from '@/lib/auth/feature-gate';
import { isLoomOwnedDatabase } from '@/lib/azure/loom-own-store';
import { cosmosConfigGate, CosmosArmError } from '@/lib/azure/cosmos-account-client';
import { CosmosDataError, CosmosDataPlaneRbacError } from '@/lib/azure/cosmos-data-client';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** What the tenant-admin 403 says these routes administer. */
export const COSMOS_ADMIN_REFUSAL: TenantAdminRefusal = {
  reason:
    'The Cosmos DB navigator administers a shared deployment account and is restricted to tenant admins.',
};

/**
 * Call before any navigator write, with the database name and every other name
 * that goes into the request path. Returns the refusal, or null to proceed.
 */
export function loomStoreWriteRefusal(db: string, ...names: (string | undefined)[]): NextResponse | null {
  // "." and ".." are path segments to a URL parser, never resource names.
  if ([db, ...names].some((n) => n !== undefined && /^\s*\.{1,2}\s*$/.test(String(n)))) {
    return NextResponse.json({ ok: false, error: '"." and ".." are not valid resource names.' }, { status: 400 });
  }
  if (!isLoomOwnedDatabase(db)) return null;
  return NextResponse.json(
    {
      ok: false,
      code: 'loom_own_store',
      error: `"${db}" is a database CSA Loom stores its own data in. The navigator can read it but does not change it.`,
    },
    { status: 403 },
  );
}

/** Honest 503 gate response when the navigator account env isn't configured. */
export function gateResponse(): NextResponse | null {
  const gate = cosmosConfigGate();
  if (!gate) return null;
  return NextResponse.json(
    { ok: false, code: 'not_configured', missing: gate.missing, hint: gate.hint },
    { status: 503 },
  );
}

/** Map a thrown error (ARM or otherwise) to a structured { ok:false } JSON. */
export function errorResponse(e: unknown): NextResponse {
  const own = ownStoreResponse(e); if (own) return own;
  // Data-plane 403 → the UAMI has control-plane access but is missing the
  // Cosmos DB *data-plane* RBAC role. Honest-gate with the exact role to grant
  // (per no-vaporware.md), not a fake document. Surfaced as 403 so the UI can
  // render its data-plane MessageBar (full Data Explorer still renders).
  if (e instanceof CosmosDataPlaneRbacError) {
    return NextResponse.json(
      {
        ok: false,
        code: 'dataplane_rbac',
        error: e.message,
        role: e.role,
        hint: e.hint,
        status: 403,
        substatus: e.substatus,
      },
      { status: 403 },
    );
  }
  if (e instanceof CosmosDataError) {
    const status = e.status >= 400 && e.status < 600 ? e.status : 502;
    return NextResponse.json(
      { ok: false, error: e.message, status: e.status, substatus: e.substatus },
      { status },
    );
  }
  if (e instanceof CosmosArmError) {
    // 403 from ARM almost always means the UAMI lacks the Cosmos role.
    const hint = e.status === 403
      ? ' — the Console UAMI likely lacks the "Cosmos DB Operator" / "DocumentDB Account Contributor" role at the account scope.'
      : '';
    return NextResponse.json(
      { ok: false, error: `${e.message}${hint}`, status: e.status },
      { status: e.status >= 400 && e.status < 600 ? e.status : 502 },
    );
  }
  const msg = (e as any)?.message || String(e);
  return NextResponse.json({ ok: false, error: msg }, { status: 502 });
}

/** Read + parse the JSON body of a request, tolerating empty bodies. */
export async function readBody<T = any>(req: Request): Promise<T> {
  try {
    const text = await req.text();
    return text ? (JSON.parse(text) as T) : ({} as T);
  } catch {
    return {} as T;
  }
}
