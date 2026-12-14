/**
 * Notepad (Foundry-parity row 3.3) — live-data document. POST runs one embedded
 * KQL query block against ADX and returns the result for inline rendering.
 *
 * POST /api/items/notepad/[id]/run-block   body: { kql }
 *   → { ok, columns, rows, rowCount, executionMs }
 *
 * Owner-scoped via loadOwnedItem; honest 503 gate when ADX unset. Azure-native
 * (Azure Data Explorer) — no Fabric.
 */
import { NextRequest, NextResponse } from 'next/server';
import { loadOwnedItem } from '../../../_lib/item-crud';
import { kustoConfigGate, executeQuery } from '@/lib/azure/kusto-client';
import { resolveItemDatabase } from '../../../_lib/adx-item-scope';
import { refuseOtherDatabaseKql } from '../../../_lib/adx-item-db';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session: s, params }) => {
  const { id } = params;
  if (!id || id === 'new') return NextResponse.json({ ok: false, error: 'save the notepad first' }, { status: 400 });
  const item = await loadOwnedItem(id, 'notepad', s.claims.oid);
  if (!item) return NextResponse.json({ ok: false, error: 'notepad not found' }, { status: 404 });

  const body = (await req.json().catch(() => ({}))) as { kql?: string };
  const kql = String(body.kql || '').trim();
  if (!kql) return NextResponse.json({ ok: false, error: 'kql is required' }, { status: 400 });
  if (/^\s*\./.test(kql)) return NextResponse.json({ ok: false, error: 'management commands are not allowed in notepad blocks' }, { status: 400 });

  const gate = kustoConfigGate();
  if (gate) {
    return NextResponse.json({ ok: false, code: 'adx_not_configured', error: `Azure Data Explorer not configured: set ${gate.missing}.`, gate: { remediation: `Set ${gate.missing}. No Microsoft Fabric required.` } }, { status: 503 });
  }
  // #5614: a notepad block runs on its own workspace database; its text may name no other.
  const db = resolveItemDatabase(item);
  const other = refuseOtherDatabaseKql(kql, db);
  if (other) return other;
  try {
    const res = await executeQuery(db, kql);
    return NextResponse.json({ ok: true, columns: res.columns, rows: res.rows, rowCount: res.rowCount, executionMs: res.executionMs });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e), code: 'run_failed' }, { status: 502 });
  }
});
