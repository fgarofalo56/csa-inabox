/**
 * GET    /api/connections/[id]   → return one connection doc (no secret)
 * PATCH  /api/connections/[id]   → update editable fields; rotate KV secret only when a new one is supplied
 * DELETE /api/connections/[id]   → remove from Cosmos + best-effort KV secret delete
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  loadConnection, deleteConnection, authNeedsSecret, consoleIdentityTargetFor,
  type AuthMethod,
} from '@/lib/azure/connections-store';
import { postgresTargetFor } from '@/lib/azure/postgres-sign-in';
import { putKeyVaultSecret, kvSecretsConfigGate } from '@/lib/azure/kv-secrets-client';
import { connectionsContainer } from '@/lib/azure/cosmos-client';
import type { LoomConnection } from '@/lib/azure/connections-store';
import { apiServerError, apiError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';
import { adxTargetRecord, recordsAdxTarget } from '@/lib/azure/adx-target-record';
import { sqlPolicyResponse } from '@/lib/api/sql-refusal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// ─── helpers ────────────────────────────────────────────────────────────────

function toView(c: LoomConnection) {
  const { secretRef, ...rest } = c;
  return { ...rest, hasSecret: !!secretRef };
}

// ─── GET ─────────────────────────────────────────────────────────────────────

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    const conn = await loadConnection(session.claims.oid, params.id);
    if (!conn) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
    return NextResponse.json({ ok: true, connection: toView(conn) });
  } catch (e: any) {
    return apiServerError(e);
  }
});

// ─── PATCH ───────────────────────────────────────────────────────────────────

export const PATCH = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const tenantId = session.claims.oid;

  let body: any;
  try { body = await req.json(); } catch { body = {}; }

  try {
    // Load the existing document so we can merge edits.
    const existing = await loadConnection(tenantId, params.id);
    if (!existing) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });

    // Only update the subset of editable fields that were explicitly supplied.
    const name = body?.name !== undefined ? String(body.name).trim() : existing.name;
    const host = body?.host !== undefined ? (String(body.host).trim() || undefined) : existing.host;
    const database = body?.database !== undefined ? (String(body.database).trim() || undefined) : existing.database;
    const username = body?.username !== undefined ? (String(body.username).trim() || undefined) : existing.username;
    const spnTenantId = body?.spnTenantId !== undefined ? (String(body.spnTenantId).trim() || undefined) : existing.spnTenantId;
    const spnClientId = body?.spnClientId !== undefined ? (String(body.spnClientId).trim() || undefined) : existing.spnClientId;
    const description = body?.description !== undefined ? (String(body.description).trim() || undefined) : existing.description;
    // Non-secret source coordinates for the non-Azure connectors. Same
    // supplied-only merge rule: an absent key keeps the stored value, an
    // explicit empty string clears it.
    const pick = (k: keyof typeof body, cur: string | undefined) =>
      body?.[k] !== undefined ? (String(body[k]).trim() || undefined) : cur;
    const warehouse = pick('warehouse', existing.warehouse);
    const role = pick('role', existing.role);
    const schema = pick('schema', existing.schema);
    const projectId = pick('projectId', existing.projectId);
    const serviceName = pick('serviceName', existing.serviceName);
    const gateway = pick('gateway', existing.gateway);
    const authMethod: AuthMethod = body?.authMethod ?? existing.authMethod;


    if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });

    const consoleIdentityTarget = consoleIdentityTargetFor(
      session, { ...existing, authMethod, host, database }, existing,
    );
    const postgresTarget = await postgresTargetFor(session, { ...existing, authMethod, host }, existing);

    // Rotate KV secret ONLY when a new non-empty secret is supplied.
    let secretRef = existing.secretRef;
    const newSecret = body?.secret ? String(body.secret) : undefined;
    if (newSecret) {
      if (!authNeedsSecret(authMethod)) {
        return NextResponse.json(
          { ok: false, error: `The "${authMethod}" auth method does not use a Key Vault secret` },
          { status: 400 },
        );
      }
      const gate = kvSecretsConfigGate();
      if (gate) {
        const e: any = new Error(gate.detail);
        e.status = 503;
        e.missing = gate.missing;
        throw e;
      }
      // Reuse the existing secret name so we overwrite in place (no orphaned KV secrets).
      const kvName = existing.secretRef || `loom-conn-${params.id}`;
      const { name: storedName } = await putKeyVaultSecret(kvName, newSecret);
      secretRef = storedName;
    }

    const now = new Date().toISOString();
    const updated: LoomConnection = {
      ...existing,
      consoleIdentityTarget,
      postgresTarget,
      name,
      authMethod,
      host,
      database,
      username,
      spnTenantId,
      spnClientId,
      warehouse,
      role,
      schema,
      projectId,
      serviceName,
      gateway,
      description,

      secretRef,
      // A tenant admin's save records the target; another change to it drops the record.
      adxTarget: existing.type !== 'adx' ? undefined
        : adxTargetRecord(session, host, database)
          ?? (recordsAdxTarget(existing.adxTarget, host, database) ? existing.adxTarget : undefined),
      updatedAt: now,
    };

    const c = await connectionsContainer();
    const { resource } = await c.items.upsert<LoomConnection>(updated);
    return NextResponse.json({ ok: true, connection: toView((resource as LoomConnection) ?? updated) });
  } catch (e: any) {
    const status = e?.status || 500;
    return sqlPolicyResponse(e)
      ?? NextResponse.json({ ok: false, error: e?.message || String(e), missing: e?.missing }, { status });
  }
});

// ─── DELETE ──────────────────────────────────────────────────────────────────

export const DELETE = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    await deleteConnection(session, params.id);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    // Referential-integrity gate: item(s) still bind this connection (409).
    if (e?.status === 409) return apiError(e.message, 409, { dependents: e.dependents });
    return apiServerError(e);
  }
});
