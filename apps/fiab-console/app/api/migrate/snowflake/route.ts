/**
 * POST /api/migrate/snowflake — browse a Snowflake account over a saved Loom
 * connection: `{ connectionId, op, ...params }`.
 *
 * Contract (ops, params, response shapes): `apps/loom-migrate/README.md`.
 *
 * Guards & gates, as `/api/migrate/assess`:
 *   - withTenantAdmin — reading an external estate is a tenant-admin action.
 *   - FLAG0 `n-m1-estate-assess` — kill-switch; OFF → honest 503.
 *   - svc-loom-migrate gate — LOOM_MIGRATE_URL unset → the gate envelope.
 *   - A session with no tenant id (`tid`) is refused.
 *
 * AUDITED DATA-ACCESS: every call that reaches the connection store emits an
 * audit event and then writes a `_auditLog` row. SQL text is recorded as a
 * hash and a length, because it can carry data values. A failure is recorded as
 * a code and a status, never the source's error text, which can quote data
 * values; the caller still gets the text. Results are not logged.
 *
 * 200 → { ok:true, data, truncated, cappedBy? }
 * 200 → { ok:false, gated:true, gate }        (connection cannot be used)
 * 4xx/5xx → { ok:false, error, code, readerCode?, data? }
 */
import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { apiHonestGateError, backendGateResponse } from '@/lib/api/gate-envelope';
import { runtimeFlag } from '@/lib/admin/runtime-flags';
import { auditLogContainer } from '@/lib/azure/cosmos-client';
import { emitAuditEvent } from '@/lib/admin/audit-stream';
import { KeyVaultError } from '@/lib/azure/kv-secrets-client';
import { isMigrateConfigured, MigrateReaderError } from '@/lib/migrate/migrate-client';
import {
  runSnowflakeOp,
  SNOWFLAKE_OPS,
  SNOWFLAKE_PARAMS,
  type SnowflakeOp,
} from '@/lib/migrate/snowflake-reader';
import { logSafe } from '@/lib/util/log-safe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 90;

/** Write the durable data-access audit row (best-effort; never fails the read). */
async function writeAuditRow(row: Record<string, unknown>): Promise<void> {
  try {
    const al = await auditLogContainer();
    await al.items.create({ id: crypto.randomUUID(), ...row });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn('[migrate] audit row write failed:', logSafe((e as Error)?.message || e));
  }
}

export const POST = withTenantAdmin(async (req: NextRequest, { session }) => {
  if (!(await runtimeFlag('n-m1-estate-assess'))) {
    return apiError(
      'Estate assessment is turned off (runtime flag n-m1-estate-assess). Re-enable it on /admin/runtime-flags.',
      503,
      { code: 'feature_disabled' },
    );
  }
  if (!isMigrateConfigured()) {
    return apiHonestGateError('svc-loom-migrate');
  }
  const gated = backendGateResponse('svc-loom-migrate');
  if (gated) return gated;

  // No fallback to the object id: without a tenant id the call is refused.
  const tenantId = session.claims.tid;
  if (!tenantId) {
    return apiError('This session carries no tenant id. Sign out, sign in again and retry.', 403, {
      code: 'tenant_required',
    });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const connectionId = typeof body?.connectionId === 'string' ? body.connectionId : '';
  if (!/^[A-Za-z0-9-]{1,64}$/.test(connectionId)) {
    return apiError('connectionId is required.', 400, { code: 'invalid_connection_id' });
  }
  const op = body?.op as SnowflakeOp;
  if (!SNOWFLAKE_OPS.includes(op)) {
    return apiError(`op must be one of: ${SNOWFLAKE_OPS.join(', ')}.`, 400, { code: 'invalid_op' });
  }
  const params: Record<string, unknown> = {};
  for (const key of SNOWFLAKE_PARAMS) {
    if (body?.[key] !== undefined) params[key] = body[key];
  }
  const statement =
    typeof params.sql === 'string'
      ? { sqlSha256: createHash('sha256').update(params.sql).digest('hex'), sqlLength: params.sql.length }
      : {};

  const at = new Date().toISOString();
  const emit = (outcome: 'success' | 'failure' | 'denied', detail: Record<string, unknown>) => {
    const full = { op, connectionId, ...statement, ...detail };
    // AUDIT: emit FIRST (synchronous fan-out to SIEM + webhooks) …
    emitAuditEvent({
      actorOid: session.claims.oid,
      actorUpn: session.claims.upn,
      action: 'migrate.snowflake',
      targetType: 'snowflake-connection',
      targetId: connectionId,
      outcome,
      tenantId,
      timestamp: at,
      detail: full,
    });
    // … then persist the durable Cosmos row.
    return writeAuditRow({
      tenantId,
      itemType: 'snowflake-connection',
      itemId: `migrate:snowflake:${connectionId}`,
      action: 'migrate.snowflake',
      upn: session.claims.upn,
      actorOid: session.claims.oid,
      at,
      outcome,
      summary: `Snowflake ${op} by ${session.claims.upn}`,
      ...full,
    });
  };

  try {
    const result = await runSnowflakeOp(session.claims.oid, connectionId, op, params);

    if (result.kind === 'not-found') {
      await emit('denied', { reason: 'connection_not_found' });
      return apiError('Connection not found.', 404, { code: 'connection_not_found' });
    }
    if (result.kind === 'gate') {
      await emit('denied', { gated: true, prerequisite: result.missing });
      return apiOk({
        ok: false,
        gated: true,
        gate: {
          id: 'svc-loom-migrate',
          title: 'Snowflake connection required',
          remediation: result.message,
          missing: result.missing,
          fixItHref: '/connections',
        },
      });
    }

    const reply = result.body;
    if (reply.ok === true) {
      await emit('success', { truncated: reply.truncated === true });
      return apiOk({
        data: reply.data,
        truncated: reply.truncated === true,
        ...(reply.cappedBy ? { cappedBy: reply.cappedBy } : {}),
      });
    }
    if (reply.gated === true) {
      await emit('denied', { gated: true });
      return apiOk({ ok: false, gated: true, gate: reply.gate });
    }
    const error = String(reply.error || 'The Snowflake operation failed.');
    const status = result.status >= 400 ? result.status : 502;
    // A code is kept only when it has the shape of one, so no text rides in it.
    const readerCode = /^[a-z0-9_]{1,64}$/i.test(String(reply.code || '')) ? String(reply.code) : undefined;
    await emit('failure', { code: 'reader_error', status, ...(readerCode ? { readerCode } : {}) });
    return apiError(error, status, {
      code: 'reader_error',
      ...(reply.code ? { readerCode: reply.code } : {}),
      ...(reply.data ? { data: reply.data } : {}),
    });
  } catch (e) {
    if (e instanceof MigrateReaderError || e instanceof KeyVaultError) {
      const status = e.status >= 500 ? e.status : 502;
      await emit('failure', { code: e instanceof KeyVaultError ? 'key_vault_error' : 'reader_error', status });
      return apiError(e.message, status, { code: 'reader_error' });
    }
    await emit('failure', { code: 'unexpected', status: 500 });
    return apiServerError(e, 'Snowflake browse failed', 'migrate_snowflake_failed');
  }
});
