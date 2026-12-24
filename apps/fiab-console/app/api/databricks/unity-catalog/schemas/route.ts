/**
 * Unity Catalog WRITE — schemas.
 *
 *   GET    /api/databricks/unity-catalog/schemas?catalog=main         → { ok, schemas }
 *   POST   /api/databricks/unity-catalog/schemas                      → create schema (+ tags)
 *   PATCH  /api/databricks/unity-catalog/schemas                      → change owner / comment
 *   DELETE /api/databricks/unity-catalog/schemas?full_name=main.sales&force= → drop schema
 *
 * Real Databricks Unity Catalog REST (api 2.1):
 *   GET/POST /api/2.1/unity-catalog/schemas
 *   PATCH    /api/2.1/unity-catalog/schemas/{full_name}
 *   DELETE   /api/2.1/unity-catalog/schemas/{full_name}
 * Learn: https://learn.microsoft.com/azure/databricks/schemas/create-schema
 *
 * Console UAMI needs `CREATE SCHEMA` + `USE CATALOG` on the parent catalog.
 * Ownership transfer needs current-owner / metastore-admin / MANAGE.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  databricksConfigGate, listUcSchemas, createUcSchema, deleteUcSchema, patchUcSchema,
} from '@/lib/azure/databricks-client';
import { isOssUc } from '@/lib/azure/uc-backend';
import {
  primaryWorkspaceHost,
  listSchemas as listSchemasUc, createSchema as createSchemaUc,
  updateSchema as updateSchemaUc, deleteSchema as deleteSchemaUc,
} from '@/lib/azure/unity-catalog-client';
import { toSafeStringMap } from '@/lib/security/safe-object';
import { withSession } from '@/lib/api/route-toolkit';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import {
  FORCE_DELETE_ADMIN_ONLY, OWNER_AND_NAME_ADMIN_ONLY, OWN_STORAGE_ADMIN_ONLY, createDatabricksObject, deleteDatabricksObject, denyDatabricksObject,
} from '@/lib/api/databricks-access';

// Coerce a free-form object into a Record<string,string> (drops empty keys).
// NULL-PROTOTYPE record via the audited `toSafeStringMap` — see the sibling in
// ../catalogs/route.ts: the keys are caller-supplied, so an object literal here
// lets `toString` / `valueOf` / `hasOwnProperty` be shadowed by a string and
// lets `__proto__` be silently dropped. `Object.create(null)` has neither hazard.
const toStringMap = toSafeStringMap;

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
  const catalog = req.nextUrl.searchParams.get('catalog')?.trim();
  if (!catalog) return NextResponse.json({ ok: false, error: 'catalog is required' }, { status: 400 });
  try {
    const schemas = isOssUc()
      ? await listSchemasUc(await primaryWorkspaceHost(), catalog)
      : await listUcSchemas(catalog);
    return NextResponse.json({ ok: true, schemas });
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
  if (!name || !catalog_name) {
    return NextResponse.json({ ok: false, error: 'name and catalog_name are required' }, { status: 400 });
  }
  const denied = body?.storage_root ? requireTenantAdmin(session, OWN_STORAGE_ADMIN_ONLY) : null;
  if (denied) return denied;
  try {
    const r = await createDatabricksObject(req, session, 'schema', `${catalog_name}.${name}`, async () => (isOssUc()
      ? createSchemaUc(await primaryWorkspaceHost(), {
          name, catalog_name,
          comment: body?.comment ? String(body.comment) : undefined,
          storage_root: body?.storage_root ? String(body.storage_root) : undefined,
        })
      : createUcSchema({
          name,
          catalog_name,
          comment: body?.comment ? String(body.comment) : undefined,
          storage_root: body?.storage_root ? String(body.storage_root) : undefined,
          properties: toStringMap(body?.properties),
        })));
    if ('denied' in r) return r.denied;
    return NextResponse.json({ ok: true, schema: r.made });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});

export const PATCH = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }
  const fullName = String(body?.full_name || '').trim();
  if (!fullName || fullName.split('.').length !== 2) {
    return NextResponse.json({ ok: false, error: 'full_name (catalog.schema) is required' }, { status: 400 });
  }
  const owner = body?.owner !== undefined ? String(body.owner).trim() : undefined;
  const comment = body?.comment !== undefined ? String(body.comment) : undefined;
  // Rename (UC `new_name`). Requires the caller to own the schema + USE CATALOG
  // on the parent catalog (Learn: Manage schemas). A UC 403 surfaces verbatim.
  const newName = body?.new_name !== undefined ? String(body.new_name).trim() : undefined;
  if (owner === undefined && comment === undefined && !newName) {
    return NextResponse.json({ ok: false, error: 'provide owner, comment, and/or new_name to update' }, { status: 400 });
  }
  const denied = owner !== undefined || newName
    ? requireTenantAdmin(session, OWNER_AND_NAME_ADMIN_ONLY)
    : await denyDatabricksObject(session, 'schema', fullName);
  if (denied) return denied;
  try {
    const schema = isOssUc()
      ? await updateSchemaUc(await primaryWorkspaceHost(), fullName, { owner, comment, new_name: newName })
      : await patchUcSchema(fullName, { owner, comment, new_name: newName });
    return NextResponse.json({ ok: true, schema });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});

export const DELETE = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const fullName = req.nextUrl.searchParams.get('full_name')?.trim();
  const force = req.nextUrl.searchParams.get('force') === 'true';
  if (!fullName || fullName.split('.').length !== 2) {
    return NextResponse.json({ ok: false, error: 'full_name (catalog.schema) is required' }, { status: 400 });
  }
  const denied = force
    ? requireTenantAdmin(session, FORCE_DELETE_ADMIN_ONLY)
    : await denyDatabricksObject(session, 'schema', fullName);
  if (denied) return denied;
  try {
    await deleteDatabricksObject('schema', fullName, async () => (isOssUc()
      ? deleteSchemaUc(await primaryWorkspaceHost(), fullName, force)
      : deleteUcSchema(fullName, force)));
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: e?.status || 502 });
  }
});
