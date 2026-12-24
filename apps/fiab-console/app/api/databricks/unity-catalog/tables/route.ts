/**
 * Unity Catalog WRITE — tables, volumes, functions.
 *
 *   GET    /api/databricks/unity-catalog/tables?catalog=&schema=        → { ok, tables, volumes, functions }
 *   GET    /api/databricks/unity-catalog/tables?full_name=c.s.t         → { ok, table } (with columns)
 *   POST   /api/databricks/unity-catalog/tables                         → create table (MANAGED/EXTERNAL)
 *   PATCH  /api/databricks/unity-catalog/tables                         → change owner / comment
 *   DELETE /api/databricks/unity-catalog/tables?full_name=c.s.t         → drop table
 *
 * Real Databricks Unity Catalog REST (api 2.1):
 *   GET/POST /api/2.1/unity-catalog/tables
 *   GET/PATCH/DELETE /api/2.1/unity-catalog/tables/{full_name}
 *   GET /api/2.1/unity-catalog/volumes, /functions
 * Learn: https://learn.microsoft.com/azure/databricks/tables/tables-concepts
 *
 * Console UAMI needs `CREATE TABLE` + `USE SCHEMA` + `USE CATALOG` on the parents.
 * Ownership transfer needs current-owner / metastore-admin / MANAGE.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  databricksConfigGate,
  listUcTables, listUcVolumes, listUcFunctions,
  getUcTable, createUcTable, createUcTableFromFile, deleteUcTable, patchUcTable,
  type UcColumnSpec,
} from '@/lib/azure/databricks-client';
import {
  createUcTableWithFormat,
  primaryWorkspaceHost, getTable as getTableUc, listTables as listTablesUc,
  listVolumes as listVolumesUc, listFunctionsUc, createTableUc, deleteTableUc,
} from '@/lib/azure/unity-catalog-client';
import { isOssUc } from '@/lib/azure/uc-backend';
import {
  TableFormatBuildError, UC_TABLE_FORMATS,
  type UcTableFormat, type UcTableFormatColumn,
} from '@/lib/sql/uc-table-format-builders';
import { withSession } from '@/lib/api/route-toolkit';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import {
  OWNER_AND_NAME_ADMIN_ONLY, OWN_STORAGE_ADMIN_ONLY, createDatabricksObject, deleteDatabricksObject, denyDatabricksObject, denyDatabricksWork,
} from '@/lib/api/databricks-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gate() {
  // OSS Unity Catalog backend (loom-unity — the Azure-Government default) has
  // no Databricks dependency; the UC client routes to LOOM_UNITY_URL.
  if (isOssUc()) return null;
  const g = databricksConfigGate();
  if (g) {
    return NextResponse.json(
      { ok: false, code: 'not_configured', error: `Databricks workspace not configured: set ${g.missing}.`, missing: g.missing },
      { status: 503 },
    );
  }
  return null;
}

export const GET = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const fullName = req.nextUrl.searchParams.get('full_name')?.trim();
  if (fullName) {
    if (fullName.split('.').length !== 3) {
      return NextResponse.json({ ok: false, error: 'full_name must be catalog.schema.table' }, { status: 400 });
    }
    try {
      const table = isOssUc()
        ? await getTableUc(await primaryWorkspaceHost(), fullName)
        : await getUcTable(fullName);
      return NextResponse.json({ ok: true, table });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
    }
  }
  const catalog = req.nextUrl.searchParams.get('catalog')?.trim();
  const schema = req.nextUrl.searchParams.get('schema')?.trim();
  if (!catalog || !schema) {
    return NextResponse.json({ ok: false, error: 'catalog and schema are required' }, { status: 400 });
  }
  try {
    if (isOssUc()) {
      const host = await primaryWorkspaceHost();
      const tables = await listTablesUc(host, catalog, schema);
      const [volumes, functions] = await Promise.all([
        listVolumesUc(host, catalog, schema).catch(() => []),
        listFunctionsUc(host, catalog, schema).catch(() => []),
      ]);
      return NextResponse.json({ ok: true, backend: 'oss', tables, volumes, functions });
    }
    // Tables always; volumes + functions best-effort (some workspaces gate them).
    const tables = await listUcTables(catalog, schema);
    const [volumes, functions] = await Promise.all([
      listUcVolumes(catalog, schema).catch(() => []),
      listUcFunctions(catalog, schema).catch(() => []),
    ]);
    return NextResponse.json({ ok: true, backend: 'databricks', tables, volumes, functions });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }
  const name = String(body?.name || '').trim();
  const catalog_name = String(body?.catalog_name || '').trim();
  const schema_name = String(body?.schema_name || '').trim();
  const denied = body?.table_type === 'EXTERNAL' || body?.storage_location
    ? requireTenantAdmin(session, OWN_STORAGE_ADMIN_ONLY)
    : await denyDatabricksWork(req, session);
  if (denied) return denied;
  const make = <T>(create: () => Promise<T>) =>
    createDatabricksObject(req, session, 'table', `${catalog_name}.${schema_name}.${name}`, create);

  // ---- Create table FROM a file (Catalog Explorer "Create table from file") ----
  // Upload the file to a UC Volume, then CREATE TABLE … AS read_files(…) with
  // schema inference on a SQL Warehouse. Real Databricks REST — no mock.
  if ((body?.mode === 'from_file' || body?.mode === 'ddl') && isOssUc()) {
    return NextResponse.json({
      ok: false,
      error: 'Create-from-file and Iceberg/UniForm DDL formats run on a Databricks SQL Warehouse. On the OSS Unity Catalog backend, create the table via REST (columns + format) or write data through a Loom lakehouse/notebook flow — the table registers in Unity Catalog automatically.',
    }, { status: 501 });
  }
  if (body?.mode === 'from_file') {
    const volume = String(body?.volume || '').trim();
    const file_name = String(body?.file_name || '').trim();
    const content = typeof body?.content === 'string' ? body.content : '';
    const format = String(body?.format || 'csv').toLowerCase();
    const warehouse_id = String(body?.warehouse_id || '').trim();
    const allowedFmt = ['csv', 'json', 'parquet', 'orc', 'avro', 'text'];
    if (!name || !catalog_name || !schema_name) {
      return NextResponse.json({ ok: false, error: 'name, catalog_name and schema_name are required' }, { status: 400 });
    }
    if (!volume || volume.split('.').length !== 3) {
      return NextResponse.json({ ok: false, error: 'volume (catalog.schema.volume) is required to stage the upload' }, { status: 400 });
    }
    if (!file_name || !content) {
      return NextResponse.json({ ok: false, error: 'file_name and content are required' }, { status: 400 });
    }
    if (!warehouse_id) {
      return NextResponse.json({ ok: false, error: 'warehouse_id is required to infer schema and create the table' }, { status: 400 });
    }
    if (!allowedFmt.includes(format)) {
      return NextResponse.json({ ok: false, error: `format must be one of ${allowedFmt.join(', ')}` }, { status: 400 });
    }
    // The file is staged in the volume first.
    const volumeDenied = await denyDatabricksObject(session, 'volume', volume); if (volumeDenied) return volumeDenied;
    try {
      const r = await make(() => createUcTableFromFile({
        catalog_name, schema_name, table_name: name, volume, file_name, content,
        format: format as 'csv' | 'json' | 'parquet' | 'orc' | 'avro' | 'text',
        warehouse_id,
        header: body?.header !== false,
      }));
      if ('denied' in r) return r.denied;
      return NextResponse.json({ ok: true, result: r.made });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
    }
  }

  // ---- Create table in a chosen TABLE FORMAT (DBX-11: Managed Iceberg /
  // UniForm / deletion vectors / row lineage) ----
  // These need TBLPROPERTIES the REST create API can't carry, so they compile to
  // real `CREATE TABLE … USING … TBLPROPERTIES(...)` DDL run on a SQL Warehouse.
  if (body?.mode === 'ddl') {
    const rawFmt = String(body?.table_format || 'DELTA').toUpperCase() as UcTableFormat;
    if (!UC_TABLE_FORMATS.includes(rawFmt)) {
      return NextResponse.json({ ok: false, error: `table_format must be one of ${UC_TABLE_FORMATS.join(', ')}` }, { status: 400 });
    }
    const warehouse_id = String(body?.warehouse_id || '').trim();
    if (!warehouse_id) {
      return NextResponse.json({ ok: false, error: 'warehouse_id is required — Iceberg / UniForm tables are created via SQL DDL on a SQL Warehouse. Bind or start a warehouse first.' }, { status: 400 });
    }
    if (!name || !catalog_name || !schema_name) {
      return NextResponse.json({ ok: false, error: 'name, catalog_name and schema_name are required' }, { status: 400 });
    }
    const columns: UcTableFormatColumn[] = (Array.isArray(body?.columns) ? body.columns : []).map((c: any) => ({
      name: String(c?.name || '').trim(),
      type: String(c?.type_name || c?.type || 'STRING').trim(),
      nullable: c?.nullable !== false,
      comment: c?.comment ? String(c.comment) : undefined,
    }));
    if (!columns.length) return NextResponse.json({ ok: false, error: 'at least one column is required' }, { status: 400 });
    try {
      const run = () => createUcTableWithFormat(warehouse_id, {
        catalog: catalog_name, schema: schema_name, name, columns,
        format: rawFmt,
        deletionVectors: body?.deletion_vectors === true,
        rowLineage: body?.row_lineage === true,
        comment: body?.comment ? String(body.comment) : undefined,
      }, body?.preview === true);
      const made = body?.preview === true ? { made: await run() } : await make(run);
      if ('denied' in made) return made.denied;
      const r = made.made;
      return NextResponse.json({ ok: true, preview: body?.preview === true, sql: r.sql, executionMs: r.executionMs });
    } catch (e: any) {
      const status = e instanceof TableFormatBuildError ? 400 : (e?.status || 502);
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
    }
  }

  const rawCols = Array.isArray(body?.columns) ? body.columns : [];
  if (!name || !catalog_name || !schema_name) {
    return NextResponse.json({ ok: false, error: 'name, catalog_name and schema_name are required' }, { status: 400 });
  }
  if (rawCols.length === 0) {
    return NextResponse.json({ ok: false, error: 'at least one column is required' }, { status: 400 });
  }
  const columns: UcColumnSpec[] = rawCols.map((c: any, i: number) => ({
    name: String(c?.name || '').trim(),
    type_name: String(c?.type_name || 'STRING').trim(),
    position: typeof c?.position === 'number' ? c.position : i,
    nullable: c?.nullable !== false,
    comment: c?.comment ? String(c.comment) : undefined,
  }));
  if (columns.some((c) => !c.name)) {
    return NextResponse.json({ ok: false, error: 'every column needs a name' }, { status: 400 });
  }
  try {
    if (isOssUc()) {
      const r = await make(async () => createTableUc(await primaryWorkspaceHost(), {
        name, catalog_name, schema_name,
        table_type: body?.table_type === 'EXTERNAL' ? 'EXTERNAL' : 'MANAGED',
        data_source_format: body?.data_source_format ? String(body.data_source_format) : 'DELTA',
        storage_location: body?.storage_location ? String(body.storage_location) : undefined,
        comment: body?.comment ? String(body.comment) : undefined,
        columns,
      }));
      if ('denied' in r) return r.denied;
      return NextResponse.json({ ok: true, table: r.made });
    }
    const r = await make(() => createUcTable({
      name, catalog_name, schema_name, columns,
      table_type: body?.table_type === 'EXTERNAL' ? 'EXTERNAL' : 'MANAGED',
      data_source_format: body?.data_source_format ? String(body.data_source_format) : 'DELTA',
      storage_location: body?.storage_location ? String(body.storage_location) : undefined,
      comment: body?.comment ? String(body.comment) : undefined,
    }));
    if ('denied' in r) return r.denied;
    return NextResponse.json({ ok: true, table: r.made });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});

export const PATCH = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }
  const fullName = String(body?.full_name || '').trim();
  if (!fullName || fullName.split('.').length !== 3) {
    return NextResponse.json({ ok: false, error: 'full_name (catalog.schema.table) is required' }, { status: 400 });
  }
  const owner = body?.owner !== undefined ? String(body.owner).trim() : undefined;
  const comment = body?.comment !== undefined ? String(body.comment) : undefined;
  if (owner === undefined && comment === undefined) {
    return NextResponse.json({ ok: false, error: 'provide owner and/or comment to update' }, { status: 400 });
  }
  if (isOssUc()) {
    // The OSS Unity Catalog REST surface has no PATCH /tables (spec: tables are
    // POST/GET/DELETE only). Honest capability note rather than an upstream 404.
    return NextResponse.json({
      ok: false,
      error: 'Table owner/comment updates are a Databricks Unity Catalog feature — the OSS Unity Catalog server does not implement PATCH /tables. Recreate the table with the new comment, or manage ownership through grants.',
    }, { status: 501 });
  }
  const denied = owner !== undefined
    ? requireTenantAdmin(session, OWNER_AND_NAME_ADMIN_ONLY)
    : await denyDatabricksObject(session, 'table', fullName);
  if (denied) return denied;
  try {
    const table = await patchUcTable(fullName, { owner, comment });
    return NextResponse.json({ ok: true, table });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});

export const DELETE = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const fullName = req.nextUrl.searchParams.get('full_name')?.trim();
  if (!fullName || fullName.split('.').length !== 3) {
    return NextResponse.json({ ok: false, error: 'full_name (catalog.schema.table) is required' }, { status: 400 });
  }
  const denied = await denyDatabricksObject(session, 'table', fullName); if (denied) return denied;
  try {
    await deleteDatabricksObject('table', fullName, async () => (isOssUc()
      ? deleteTableUc(await primaryWorkspaceHost(), fullName)
      : deleteUcTable(fullName)));
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});
