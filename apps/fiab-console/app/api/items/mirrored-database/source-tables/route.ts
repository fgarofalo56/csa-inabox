/**
 * POST /api/items/mirrored-database/source-tables
 *   body: { workspaceId, sourceType, server, database, connectionId?, itemId? }
 *   → { ok, tables: [{schema, table}] }   — enumerate the mirror source's
 *     tables/containers so the create/edit wizard can offer a real multi-select
 *     (pick a subset to mirror) instead of always mirroring everything.
 *
 * Uses the same per-family enumerators the mirror engine uses (SQL catalog /
 * PostgreSQL information_schema / Cosmos containers). Honest gate when the
 * source family isn't directly enumerable.
 *
 * It runs before the mirror exists, so it takes the workspace the mirror will
 * be created in, which the caller must be able to edit. A SQL source is read with
 * the connection's own login, or with the Console identity when `sqlSourceAccess`
 * allows it.
 */
import { NextRequest, NextResponse } from 'next/server';
import { listTablesWithAuth } from '@/lib/azure/sql-objects-client';
import { listPostgresTables } from '@/lib/azure/postgres-flex-client';
import { listContainers } from '@/lib/azure/cosmos-account-client';
import { MIRROR_SQL_FAMILY, MIRROR_PG_FAMILY, MIRROR_COSMOS_FAMILY, MIRROR_ADF_COPY_FAMILY } from '@/lib/azure/mirror-engine';
import { listSnowflakeTables } from '@/lib/azure/snowflake-adf';
import { mirrorBindingMismatch } from '@/lib/azure/connection-auth';
import { apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { postgresSourceAccess, sqlSourceAccess } from '@/app/api/items/_lib/sql-source-access';
import { denyWorkspaceEdit, sqlPolicyResponse } from '@/lib/api/sql-refusal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession(async (req: NextRequest, { session: s }) => {
  const body = await req.json().catch(() => ({}));
  const sourceType = String(body?.sourceType || '').trim();
  const server = String(body?.server || '').trim();
  const database = String(body?.database || '').trim();
  const connectionId = body?.connectionId ? String(body.connectionId).trim() : undefined;

  if (!database) return NextResponse.json({ ok: false, error: 'database is required' }, { status: 400 });
  const denied = await denyWorkspaceEdit(s, body?.workspaceId);
  if (denied) return denied;

  try {
    // Refuse a source-type/connection mismatch BEFORE the family dispatch below,
    // which is what decides whether we speak TDS, the pg wire protocol, or ADF.
    // Dispatching on `sourceType` alone is how a Snowflake account identifier
    // reached the Azure SQL client, which appended the Azure SQL host suffix and
    // surfaced the resulting DNS failure as though the user had typed that host.
    {
      const mismatch = await mirrorBindingMismatch(s.claims.oid, sourceType, connectionId);
      if (mismatch) return NextResponse.json({ ok: false, gate: true, error: mismatch.message }, { status: 200 });
    }
    let tables: Array<{ schema: string; table: string; isIceberg?: boolean }> = [];
    if (MIRROR_SQL_FAMILY.has(sourceType)) {
      if (!server) return NextResponse.json({ ok: false, error: 'server is required for SQL sources' }, { status: 400 });
      const access = await sqlSourceAccess(s, { server, database, connectionId, itemId: body?.itemId, itemType: 'mirrored-database' });
      if (access.denied) return access.denied;
      tables = (await listTablesWithAuth(server, database, access.auth)).map((t) => ({ schema: t.schema, table: t.name }));
    } else if (MIRROR_PG_FAMILY.has(sourceType)) {
      if (!server) return NextResponse.json({ ok: false, error: 'server is required for PostgreSQL' }, { status: 400 });
      const access = await postgresSourceAccess(s, { server, connectionId, itemId: body?.itemId, itemType: 'mirrored-database' });
      if (access.denied) return access.denied;
      tables = await listPostgresTables(server, database, access.auth);
    } else if (MIRROR_COSMOS_FAMILY.has(sourceType)) {
      tables = (await listContainers(database)).map((c: any) => ({ schema: 'cosmos', table: c.name || c.id }));
    } else if (MIRROR_ADF_COPY_FAMILY.has(sourceType)) {
      // Snowflake. Enumerated through the SAME ADF runtime that will replicate
      // it, using the auto-bound linked service, so "Load tables" and Start can
      // never disagree about what is readable. IS_ICEBERG rides along so the
      // wizard can label (and the engine can filter) Snowflake-managed Iceberg
      // tables. Previously Snowflake fell through to the generic branch and
      // returned "can't be enumerated here", while Start refused to run without
      // a table list -- a closed loop with no way out of it.
      const listed = await listSnowflakeTables(s.claims.oid, connectionId, database);
      if ('gate' in listed) {
        return NextResponse.json({ ok: false, gate: true, error: listed.gate.message }, { status: 200 });
      }
      const sf = listed.tables
        .map((t) => ({ schema: t.schema, table: t.table, isIceberg: t.isIceberg }))
        .sort((a, b) => `${a.schema}.${a.table}`.localeCompare(`${b.schema}.${b.table}`));
      return NextResponse.json({ ok: true, tables: sf, icebergKnown: listed.icebergKnown });
    } else if (sourceType === 'GoogleBigQuery') {
      return NextResponse.json(
        { ok: false, gate: true, error: 'BigQuery datasets are enumerated by the Azure-native copy (ADF Google BigQuery V2 connector) at run time. Leave the table list empty to mirror every table in the dataset, or list them as schema.table (schema = dataset).' },
        { status: 200 },
      );
    } else if (sourceType === 'Oracle') {
      return NextResponse.json(
        { ok: false, gate: true, error: 'Oracle tables are read through the on-prem data gateway by the Azure-native copy (ADF Oracle connector) at run time. Leave the table list empty to mirror everything, or list them as SCHEMA.TABLE (the schema/owner is required for Oracle).' },
        { status: 200 },
      );
    } else {
      return NextResponse.json(
        { ok: false, gate: true, error: `${sourceType || 'This source'} can't be enumerated here — leave the table list empty to mirror everything the engine discovers.` },
        { status: 200 },
      );
    }
    tables.sort((a, b) => `${a.schema}.${a.table}`.localeCompare(`${b.schema}.${b.table}`));
    return NextResponse.json({ ok: true, tables });
  } catch (e: any) {
    return ownStoreResponse(e) ?? sqlPolicyResponse(e) ?? apiServerError(e);
  }
});
