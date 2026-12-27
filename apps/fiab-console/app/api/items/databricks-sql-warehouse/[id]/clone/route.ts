/**
 * POST /api/items/databricks-sql-warehouse/[id]/clone
 * body { warehouseId, source, target, cloneType: 'SHALLOW'|'DEEP', replace?: boolean }
 *
 * Delta CLONE on the Databricks SQL Warehouse path:
 *
 *   CREATE [OR REPLACE] TABLE <target> [SHALLOW|DEEP] CLONE <source>
 *
 * SHALLOW: zero-copy — clones metadata only; the clone references the source's
 *   existing Delta data files (NO data files duplicated). Requires Databricks
 *   Runtime 13.3 LTS+ for Unity Catalog managed tables. Running VACUUM on the
 *   source can orphan a shallow clone if it removes files the clone references.
 * DEEP: full copy — data files are duplicated; the clone is independent of the
 *   source and survives source VACUUM.
 *
 * CLONE returns a single metrics row (source_table_size, source_num_of_files,
 * num_copied_files, …). We surface numCopiedFiles + sourceSizeBytes so the UI
 * can prove SHALLOW is zero-copy (num_copied_files == 0).
 *
 * ACCESS. The caller needs write access to the warehouse item, may use the
 * warehouse, can open the item that owns the source, and for `replace` can edit
 * the item that owns the target. Without `replace` a target that exists is an
 * error. The clone belongs to this item.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { guardSynapseItemRequest, UNSAVED_ITEM_ID } from '../../../_lib/synapse-item-scope';
import { executeStatement, getWarehouse, databricksConfigGate } from '@/lib/azure/databricks-client';
import { admitDatabricksSql, recordDatabricksSql } from '@/lib/api/databricks-sql-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'databricks-sql-warehouse';
/** One table name of up to three parts, each plain or in backquotes. */
const TABLE_NAME = /^(?:`[^`]+`|[^\s`'"(),;.]+)(?:\.(?:`[^`]+`|[^\s`'"(),;.]+)){0,2}$/;

/** 404 body naming BOTH causes and asserting neither (`deploy-integrity.md` R7). */
const ITEM_UNREACHABLE =
  'This SQL warehouse item is not available to you. Either it does not exist, or you have no ' +
  'role in its workspace. Ask a workspace owner to share it with you.';

/**
 * The unsaved-item honest gate — after authentication, before the guard.
 *
 * REACHABLE, checked at the call site: `app/items/[type]/[id]/page.tsx:164`
 * renders the editor unconditionally, so `/items/databricks-sql-warehouse/new`
 * mounts it with `id="new"`; `sql-warehouse-editor.tsx` has NO `isNew` anywhere
 * (measured: `grep -c isNew` = 0), and `submitClone` (:861) gates only on
 * `cloneSource`/`cloneTarget` — not even on `warehouseId` — so the Clone dialog
 * is submittable on an unsaved item. `submitClone` renders `j.error` verbatim
 * as the dialog's error text, so a bare 404 would be a dead end
 * (`auto-bind-by-default.md`) and a day-one red state (`ux-baseline.md`).
 *
 * Exact match only — real ids are `crypto.randomUUID()`
 * (`_lib/item-crud.ts:467`), so a substring test would let a real id skip the
 * ownership check.
 */
function unsavedItemGate(): NextResponse {
  return NextResponse.json({
    ok: false,
    code: 'unsaved_item',
    error:
      'Save this SQL warehouse item first — a clone runs in the name of the saved item, and an ' +
      'unsaved item has no owner to check that against yet.',
  }, { status: 200 });
}

export const POST = withSession<{ id: string }>(async (req: NextRequest, { params }) => {
  const { id: itemId } = params;
  if (itemId === UNSAVED_ITEM_ID) return unsavedItemGate();

  // Write access: CLONE creates a table, and `replace` overwrites one.
  const guard = await guardSynapseItemRequest({
    itemId,
    itemType: ITEM_TYPE,
    notFound: ITEM_UNREACHABLE,
  });
  if (guard.res) return guard.res;
  const { session, item } = guard.ctx;

  const gate = databricksConfigGate();
  if (gate) {
    return NextResponse.json(
      { ok: false, error: `Databricks not configured: ${gate.missing}`, code: 'not_configured' },
      { status: 503 },
    );
  }

  const body = await req.json().catch(() => ({}));
  const warehouseId = (body?.warehouseId || '').toString().trim();
  const source = (body?.source || '').toString().trim();
  const target = (body?.target || '').toString().trim();
  const cloneType = body?.cloneType === 'DEEP' ? 'DEEP' : 'SHALLOW';
  const replace = !!body?.replace;

  if (!warehouseId) return NextResponse.json({ ok: false, error: 'warehouseId is required' }, { status: 400 });
  if (!source) return NextResponse.json({ ok: false, error: 'source is required' }, { status: 400 });
  if (!target) return NextResponse.json({ ok: false, error: 'target is required' }, { status: 400 });

  const notNames = () => NextResponse.json({ ok: false, error: 'source and target must each be one table name, for example catalog.schema.table.' }, { status: 400 });
  if (!TABLE_NAME.test(source) || !TABLE_NAME.test(target)) return notNames();

  const createClause = replace ? 'CREATE OR REPLACE TABLE' : 'CREATE TABLE';
  // A clone reads and writes the same tables as this copy.
  const admitted = await admitDatabricksSql(session, warehouseId, `${createClause} ${target} AS SELECT * FROM ${source}`);
  if ('denied' in admitted) return admitted.denied;
  const { scope } = admitted;
  if (scope.problem || scope.reads.length !== 1) return notNames();

  // Bail fast with 409 if the warehouse isn't RUNNING so the UI can prompt Start.
  const w = await getWarehouse(warehouseId).catch(() => null);
  if (w && w.state !== 'RUNNING') {
    return NextResponse.json(
      { ok: false, error: `Warehouse is ${w.state}. Start it first.`, state: w.state },
      { status: 409 },
    );
  }

  const quoted = (name: string) => name.split('.').map((p) => `\`${p}\``).join('.');
  const cloneSql = `${createClause} ${quoted(scope.target!)} ${cloneType} CLONE ${quoted(scope.reads[0])}`;

  try {
    const result = await executeStatement(warehouseId, cloneSql);
    await recordDatabricksSql(item, scope);
    // CLONE returns a single metrics row keyed by column name.
    const idx = (name: string) => result.columns.findIndex((c) => c === name);
    const row = result.rows?.[0] ?? [];
    const num = (name: string) => {
      const i = idx(name);
      return i >= 0 ? Number(row[i] ?? 0) : 0;
    };
    return NextResponse.json({
      ok: true,
      source,
      target,
      cloneType,
      numCopiedFiles: num('num_copied_files'),
      sourceNumFiles: num('source_num_of_files'),
      sourceSizeBytes: num('source_table_size'),
      executionMs: result.executionMs,
      executedBy: session.claims?.upn,
    });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: e?.message || String(e), code: e?.code },
      { status: 502 },
    );
  }
});
