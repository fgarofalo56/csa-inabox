/**
 * POST /api/migrate/assess — M1 estate assessment (the inbound-migration on-ramp).
 *
 * Points Loom at a source estate (Snowflake / Databricks Unity Catalog /
 * Microsoft Fabric / Power BI), enumerates it through the `apps/loom-migrate`
 * reader, and returns a MIGRATION-READINESS REPORT: a per-object mapping to a
 * Loom item type with a `1:1` / `needs-review` effort flag (lib/migrate/
 * assessment.ts — the shared substrate M2/M3 consume).
 *
 * Snowflake takes `{ sourceType:'snowflake', connectionId, database? }`: a saved
 * Loom connection, opened for its owner only by the same code as
 * `/api/migrate/snowflake`. No credential is accepted from, or returned to, the
 * browser on that path. A session with no tenant id (`tid`) is refused.
 *
 * Guards & gates:
 *   - withTenantAdmin — reading an external estate is a tenant-admin action.
 *   - FLAG0 n-migrate (`n-m1-estate-assess`) — kill-switch; OFF → honest 503.
 *   - svc-loom-migrate gate — LOOM_MIGRATE_URL unset → the normalized gate
 *     envelope (Fix-it names the prerequisite). A source whose CONNECTION
 *     prerequisite is missing comes back as an honest connector gate (never
 *     fabricated counts) per no-vaporware / no-fabric-dependency.
 *
 * AUDITED DATA-ACCESS: every assess — success or failure — emits an audit
 * event FIRST (synchronous fan-out) then writes a durable `_auditLog` row.
 * There is no unaudited path to the reader. A failed Snowflake read is recorded
 * as a code and a status, never the source's error text, which can quote data
 * values; the caller still gets the text.
 *
 * 200 → { ok:true, report }                    (real readiness report)
 * 200 → { ok:false, gated:true, gate }         (honest connector gate)
 * 401 → unauthenticated · 403 → not tenant admin, or no tid with a connectionId
 * 404 → connection not found among the caller's own
 * 503 → feature flag off / reader not configured (gate envelope)
 */
import { NextRequest } from 'next/server';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { apiHonestGateError, backendGateResponse } from '@/lib/api/gate-envelope';
import { runtimeFlag } from '@/lib/admin/runtime-flags';
import { auditLogContainer } from '@/lib/azure/cosmos-client';
import { emitAuditEvent } from '@/lib/admin/audit-stream';
import {
  enumerateEstate,
  isMigrateConfigured,
  MigrateReaderError,
  type MigrateConnection,
  type EnumerateResult,
} from '@/lib/migrate/migrate-client';
import { enumerateSnowflake } from '@/lib/migrate/snowflake-reader';
import { KeyVaultError } from '@/lib/azure/kv-secrets-client';
import { assessInventory, type MigrationSourceType } from '@/lib/migrate/assessment';
import { logSafe } from '@/lib/util/log-safe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 90;

const SOURCE_TYPES: MigrationSourceType[] = ['snowflake', 'databricks-uc', 'fabric', 'powerbi'];

interface Body {
  sourceType?: unknown;
  connection?: unknown;
  connectionId?: unknown;
  database?: unknown;
}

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
  // FLAG0 — kill-switch. OFF reverts the on-ramp (no prior behavior → honest 503).
  if (!(await runtimeFlag('n-m1-estate-assess'))) {
    return apiError(
      'Estate assessment is turned off (runtime flag n-m1-estate-assess). Re-enable it on /admin/runtime-flags.',
      503,
      { code: 'feature_disabled' },
    );
  }

  // svc-loom-migrate infra gate — the reader must be wired.
  if (!isMigrateConfigured()) {
    return apiHonestGateError('svc-loom-migrate');
  }
  // Belt-and-braces: if the registry evaluates the gate as blocked, honor it.
  const gated = backendGateResponse('svc-loom-migrate');
  if (gated) return gated;

  const body = (await req.json().catch(() => ({}))) as Body;
  const sourceType = String(body.sourceType || '') as MigrationSourceType;
  if (!SOURCE_TYPES.includes(sourceType)) {
    return apiError(`sourceType must be one of: ${SOURCE_TYPES.join(', ')}.`, 400, { code: 'invalid_source_type' });
  }
  const connection: MigrateConnection =
    body.connection && typeof body.connection === 'object' ? (body.connection as MigrateConnection) : {};
  const connectionId = sourceType === 'snowflake' && body.connectionId !== undefined
    ? String(body.connectionId)
    : null;
  if (connectionId !== null) {
    // No fallback to the object id: without a tenant id the call is refused.
    if (!session.claims.tid) {
      return apiError('This session carries no tenant id. Sign out, sign in again and retry.', 403, {
        code: 'tenant_required',
      });
    }
    if (!/^[A-Za-z0-9-]{1,64}$/.test(connectionId)) {
      return apiError('connectionId is not a connection id.', 400, { code: 'invalid_connection_id' });
    }
  }
  const database = typeof body.database === 'string' ? body.database.slice(0, 255) : undefined;

  const tenantId = session.claims.tid || session.claims.oid;
  const auditBase = {
    tenantId,
    itemType: 'migration-assessment',
    itemId: `migrate:${sourceType}`,
    action: 'migrate.assess',
    upn: session.claims.upn,
    actorOid: session.claims.oid,
    sourceType,
    ...(connectionId !== null ? { connectionId } : {}),
    at: new Date().toISOString(),
  };
  const emit = (outcome: 'success' | 'failure' | 'denied', detail: Record<string, unknown>) => {
    // AUDIT: emit FIRST (synchronous fan-out to SIEM + webhooks) …
    emitAuditEvent({
      actorOid: session.claims.oid,
      actorUpn: session.claims.upn,
      action: 'migrate.assess',
      targetType: 'migration-assessment',
      targetId: `migrate:${sourceType}`,
      outcome,
      tenantId,
      timestamp: auditBase.at,
      detail: { sourceType, ...(connectionId !== null ? { connectionId } : {}), ...detail },
    });
    // … then persist the durable Cosmos row.
    return writeAuditRow({ ...auditBase, outcome, summary: `Estate assessment of ${sourceType} by ${session.claims.upn}`, ...detail });
  };

  try {
    let result: EnumerateResult;
    let fixItHref = '/admin/gates?gate=svc-loom-migrate';
    if (connectionId === null) {
      result = await enumerateEstate(sourceType, connection);
    } else {
      const opened = await enumerateSnowflake(session.claims.oid, connectionId, database);
      if (opened.kind === 'not-found') {
        await emit('denied', { reason: 'connection_not_found' });
        return apiError('Connection not found.', 404, { code: 'connection_not_found' });
      }
      if (opened.kind === 'gate') {
        fixItHref = '/connections';
        result = { ok: false, gate: { gated: true, sourceType, prerequisite: opened.missing, message: opened.message } };
      } else {
        result = opened.result;
      }
    }

    if (!result.ok) {
      // Honest connector gate — reader reachable, source needs a connection.
      await emit('denied', { gated: true, prerequisite: result.gate.prerequisite });
      return apiOk({
        ok: false,
        gated: true,
        gate: {
          id: 'svc-loom-migrate',
          title: 'Source connection required',
          remediation: result.gate.message,
          missing: result.gate.prerequisite,
          fixItHref,
        },
      });
    }

    const report = assessInventory(result.inventory);
    await emit('success', {
      objects: report.totals.objects,
      oneToOne: report.totals.oneToOne,
      needsReview: report.totals.needsReview,
    });
    return apiOk({ report });
  } catch (e) {
    if (e instanceof MigrateReaderError || e instanceof KeyVaultError) {
      const status = e.status >= 500 ? e.status : 502;
      await emit('failure', sourceType === 'snowflake'
        ? { code: e instanceof KeyVaultError ? 'key_vault_error' : 'reader_error', status }
        : { error: e.message.slice(0, 300) });
      return apiError(e.message, status, { code: 'reader_error' });
    }
    await emit('failure', { error: 'unexpected' });
    return apiServerError(e, 'Estate assessment failed', 'migrate_assess_failed');
  }
});
