/**
 * POST /api/items/mirrored-database/verify
 *   body: { workspaceId, sourceType, server, database, connectionId?, itemId? }
 *   → { ok, verified, detail }  — pre-create reachability check for the mirror
 *     wizard's Verify step.
 *
 * For the SQL family (Azure SQL DB / MI / SQL Server) we do a REAL reachability
 * probe via sql-objects-client (listSchemas over the AAD-token TDS connection) —
 * if it returns, the server+database are reachable + the identity can read the
 * catalog. Sources that need their own credential (Postgres/Cosmos/Snowflake/
 * open-mirroring) return an honest 'validated on first sync' note rather than a
 * fake success (no-vaporware).
 *
 * It runs before the mirror exists, so it takes the workspace the mirror will
 * be created in, which the caller must be able to edit. A SQL source is read with
 * the connection's own login, or with the Console identity when `sqlSourceAccess`
 * allows it.
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { listSchemas, listTablesWithAuth, sqlConfigGate } from '@/lib/azure/sql-objects-client';
import { mirrorBindingMismatch } from '@/lib/azure/connection-auth';
import { sqlSourceAccess } from '@/app/api/items/_lib/sql-source-access';
import { denyWorkspaceEdit, sqlPolicyResponse } from '@/lib/api/sql-refusal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SQL_FAMILY = new Set(['AzureSqlDatabase', 'AzureSqlMI', 'SqlServer2025', 'MSSQL']);

export const POST = withSession(async (req, { session: s }) => {
  const body = await req.json().catch(() => ({}));
  const sourceType = String(body?.sourceType || '');
  const server = String(body?.server || '').trim();
  const database = String(body?.database || '').trim();

  if (!server || !database) {
    return NextResponse.json({ ok: false, error: 'server and database are required to verify' }, { status: 400 });
  }

  if (SQL_FAMILY.has(sourceType)) {
    const denied = await denyWorkspaceEdit(s, body?.workspaceId);
    if (denied) return denied;
    const gate = sqlConfigGate(server);
    if (gate) return NextResponse.json({ ok: false, verified: false, error: `Not configured: ${gate.missing}` }, { status: 200 });
    try {
      const connectionId = typeof body?.connectionId === 'string' ? body.connectionId.trim() || undefined : undefined;
      const mismatch = await mirrorBindingMismatch(s.claims.oid, sourceType, connectionId);
      if (mismatch) return NextResponse.json({ ok: false, verified: false, error: mismatch.message }, { status: 200 });
      const access = await sqlSourceAccess(s, { server, database, connectionId, itemId: body?.itemId, itemType: 'mirrored-database' });
      if (access.denied) return access.denied;
      if (access.auth) {
        const tables = await listTablesWithAuth(server, database, access.auth);
        return NextResponse.json({
          ok: true, verified: true,
          detail: `Reachable — ${tables.length} table(s) visible on ${server}/${database} with the connection's own login.`,
        });
      }
      const schemas = await listSchemas(server, database);
      return NextResponse.json({
        ok: true, verified: true,
        detail: `Reachable — ${schemas.length} schema(s) visible on ${server}/${database}. The Console identity can read the catalog; mirroring can enumerate tables.`,
      });
    } catch (e: any) {
      const refused = sqlPolicyResponse(e);
      if (refused) return refused;
      return NextResponse.json({
        ok: false, verified: false,
        error: e?.message || String(e),
        hint: 'Confirm the server FQDN + database name, that the source allows the Console identity (Entra) to connect, and that the firewall/private-endpoint permits it.',
      }, { status: 200 });
    }
  }

  // BigQuery + Oracle authenticate with their own credential / gateway at mirror
  // time. Return precise, source-specific guidance (no fake success).
  if (sourceType === 'GoogleBigQuery') {
    return NextResponse.json({
      ok: true, verified: false,
      detail: `BigQuery (project ${server}, dataset ${database}) authenticates with a Google service-account key — validated when the mirror first runs the Azure-native copy (ADF Google BigQuery V2 connector → ADLS Bronze). Confirm the service-account JSON is stored in the connection's Key Vault secret and the account has BigQuery Data Viewer + Job User on the project.`,
    });
  }
  if (sourceType === 'Oracle') {
    return NextResponse.json({
      ok: true, verified: false,
      detail: `Oracle (host ${server}, service ${database}) is reached through the on-prem data gateway / self-hosted integration runtime — validated when the mirror first runs the Azure-native copy (ADF Oracle connector → ADLS Bronze). Confirm the gateway is online and the sync user has the LogMiner + SELECT_CATALOG_ROLE + SELECT ANY TABLE grants.`,
    });
  }

  // Other non-SQL sources authenticate with their own credential at mirror time.
  return NextResponse.json({
    ok: true, verified: false,
    detail: `${sourceType || 'This source'} authenticates with its own credential — the connection is validated when the mirror first syncs. Ensure the server/database are correct and the credential (or managed identity) is granted read access.`,
  });
});
