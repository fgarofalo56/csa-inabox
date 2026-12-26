/**
 * Unity Catalog TAGS — plain object/column tag assignments.
 *
 *   GET  /api/databricks/unity-catalog/tags?catalog=&schema=&table=[&warehouseId=]
 *          → { ok, tableTags[], columnTags[] }   (read information_schema)
 *   POST /api/databricks/unity-catalog/tags
 *          body { action:'set'|'unset', catalog, schema?, name, column?, kind?,
 *                 tags?:[{key,value}], keys?:[], warehouseId? }
 *          → { ok, sql, executionMs }
 *
 * Real Databricks SQL DDL (Learn-grounded), executed over the SQL Statement
 * Execution API — no mocks:
 *   ALTER {CATALOG|SCHEMA|TABLE|VIEW|VOLUME} … SET/UNSET TAGS (…)
 *   ALTER TABLE … ALTER COLUMN c SET/UNSET TAGS (…)
 *   read: information_schema.{table_tags,column_tags}
 *   https://learn.microsoft.com/azure/databricks/database-objects/tags
 *
 * Console UAMI needs `APPLY TAG` (+ `USE SCHEMA`/`USE CATALOG`) on the object —
 * UC 403s are surfaced verbatim. Unity Catalog is a Commercial/GCC capability;
 * at the GCC-High / DoD boundary the route returns an honest gate.
 */

import { NextRequest, NextResponse } from 'next/server';
import { databricksConfigGate } from '@/lib/azure/databricks-client';
import { isGovCloud, cloudBoundaryLabel } from '@/lib/azure/cloud-endpoints';
import { readUcObjectTags, applyUcTags, type UcTagPair } from '@/lib/azure/unity-catalog-client';
import { UcBuildError } from '@/lib/sql/uc-security-builders';
import { withSession } from '@/lib/api/route-toolkit';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { CATALOG_TAGS_ADMIN_ONLY, READABLE_TABLES_ONLY, denyDatabricksObject, denyTables, readableTableRows, usableWarehouse } from '@/lib/api/databricks-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Gate { gated: true; error: string }

function resolveGate(): Gate | null {
  const cfg = databricksConfigGate();
  if (cfg) {
    return { gated: true, error: `Databricks is not configured in this deployment. Set ${cfg.missing} on the Console (landing-zone bicep deploys the Databricks workspace).` };
  }
  if (isGovCloud()) {
    return {
      gated: true,
      error:
        `Unity Catalog tag governance is not available at the ${cloudBoundaryLabel()} boundary. ` +
        `UC tags require a Commercial or GCC Databricks workspace (Microsoft Entra-connected metastore).`,
    };
  }
  return null;
}

const NO_WAREHOUSE = 'No SQL warehouse found. Create or start a SQL warehouse in the Databricks workspace.';

export const GET = withSession(async (req: NextRequest, { session }) => {
  const gate = resolveGate();
  if (gate) return NextResponse.json({ ok: false, gated: true, error: gate.error }, { status: 200 });

  const catalog = req.nextUrl.searchParams.get('catalog')?.trim();
  const schema = req.nextUrl.searchParams.get('schema')?.trim() || undefined;
  const table = req.nextUrl.searchParams.get('table')?.trim() || undefined;
  if (!catalog) return NextResponse.json({ ok: false, error: 'catalog is required' }, { status: 400 });
  if (schema && table) {
    const denied = await denyTables(session, [`${catalog}.${schema}.${table}`], 'read');
    if (denied) return denied;
  }

  let warehouseId: string;
  try {
    const warehouse = await usableWarehouse(session, req.nextUrl.searchParams.get('warehouseId')?.trim() || undefined);
    if (!warehouse) throw new Error(NO_WAREHOUSE);
    if (warehouse.denied) return warehouse.denied;
    warehouseId = warehouse.id;
  } catch (e: any) {
    return NextResponse.json({ ok: false, gated: true, error: e?.message || String(e) }, { status: 200 });
  }

  try {
    const found = await readUcObjectTags(warehouseId, catalog, { schema, table });
    const [tableTags, columnTags] = await Promise.all([found.tableTags, found.columnTags].map((rows) => readableTableRows(session, rows)));
    return NextResponse.json({
      ok: true, catalog, schema: schema || null, table: table || null, tableTags, columnTags,
      ...(isTenantAdmin(session) || (schema && table) ? {} : { note: READABLE_TABLES_ONLY }),
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const gate = resolveGate();
  if (gate) return NextResponse.json({ ok: false, gated: true, error: gate.error }, { status: 200 });

  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }

  const action = body?.action === 'unset' ? 'unset' : 'set';
  const catalog = String(body?.catalog || '').trim();
  const schema = body?.schema ? String(body.schema).trim() : undefined;
  const name = String(body?.name || '').trim();
  const column = body?.column ? String(body.column).trim() : undefined;
  const kind = body?.kind ? String(body.kind).toUpperCase().trim() : undefined;
  if (!catalog || !name) return NextResponse.json({ ok: false, error: 'catalog and name are required' }, { status: 400 });

  const tags: UcTagPair[] = Array.isArray(body?.tags)
    ? body.tags.map((t: any) => ({ key: String(t?.key || '').trim(), value: String(t?.value ?? '') })).filter((t: UcTagPair) => t.key)
    : [];
  const keys: string[] = Array.isArray(body?.keys) ? body.keys.map((k: any) => String(k || '').trim()).filter(Boolean) : [];

  if (action === 'set' && tags.length === 0) return NextResponse.json({ ok: false, error: 'tags[] (key+value) is required to set tags' }, { status: 400 });
  if (action === 'unset' && keys.length === 0) return NextResponse.json({ ok: false, error: 'keys[] is required to unset tags' }, { status: 400 });

  const full = `${catalog}.${schema}.${name}`;
  const onObject = !!schema && (!kind || kind === 'TABLE' || kind === 'VIEW' || kind === 'VOLUME');
  const denied = !onObject
    ? requireTenantAdmin(session, CATALOG_TAGS_ADMIN_ONLY)
    : await denyDatabricksObject(session, kind === 'VOLUME' ? 'volume' : 'table', full);
  if (denied) return denied;

  let warehouseId: string;
  try {
    const warehouse = await usableWarehouse(session, body?.warehouseId ? String(body.warehouseId).trim() : undefined);
    if (!warehouse) throw new Error(NO_WAREHOUSE);
    if (warehouse.denied) return warehouse.denied;
    warehouseId = warehouse.id;
  } catch (e: any) {
    return NextResponse.json({ ok: false, gated: true, error: e?.message || String(e) }, { status: 200 });
  }

  try {
    const r = await applyUcTags(warehouseId, {
      action, catalog, schema, name, column,
      kind: (kind as any) || undefined,
      tags, keys,
    });
    return NextResponse.json({ ok: true, sql: r.sql, executionMs: r.executionMs, executedBy: session.claims.upn });
  } catch (e: any) {
    const status = e instanceof UcBuildError ? 400 : (e?.status || 502);
    return NextResponse.json({ ok: false, error: e?.message || String(e), code: e?.code }, { status });
  }
});
