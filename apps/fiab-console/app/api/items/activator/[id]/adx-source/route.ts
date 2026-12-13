/**
 * GET /api/items/activator/[id]/adx-source
 * GET /api/items/activator/[id]/adx-source?database=<db>
 *
 * Source-picker metadata for authoring an Activator rule over an Eventhouse /
 * KQL Database (Azure Data Explorer). Returns the real cluster URI + default
 * database, the databases bound to this activator's workspace, and
 * — when ?database is supplied — the tables in that database. This
 * is what lets the editor's Eventhouse source picker offer a real cluster +
 * database + table selection (RTI streams land in ADX, not Log Analytics).
 *
 * Everything comes from live Kusto control commands (kusto-client) — no mocks.
 * When LOOM_KUSTO_* is unset (a non-ADX deploy) or the Console UAMI lacks
 * cluster rights, the call fails and we surface an honest Azure infra-gate
 * (NOT a Fabric gate) so the picker shows a precise MessageBar and the LA source
 * remains available.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { scopeRequestedDatabase } from '../../../_lib/adx-item-db';
import { guardAdxItemRequest, workspaceAdxScope } from '../../../_lib/adx-item-scope';
import { clusterUri, listTables, KustoError } from '@/lib/azure/kusto-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'activator';

function kustoGate(e: any): NextResponse {
  if (e instanceof KustoError && (e.status === 401 || e.status === 403)) {
    return NextResponse.json({
      ok: false,
      error: `Azure Data Explorer ${e.status}: not authorized to browse the Eventhouse cluster.`,
      gate: { reason: 'The Console UAMI needs query rights on the ADX / Eventhouse cluster.', remediation: 'Grant the Console UAMI AllDatabasesViewer (or Database Viewer) on the ADX cluster. No Microsoft Fabric required.' },
    }, { status: 403 });
  }
  return NextResponse.json({
    ok: false,
    error: `Eventhouse / ADX not reachable: ${e?.message || String(e)}`,
    gate: { reason: 'The ADX / Eventhouse cluster is not configured or reachable.', remediation: 'Set LOOM_KUSTO_CLUSTER_URI (and LOOM_KUSTO_DEFAULT_DB) to your Eventhouse cluster, or author the rule over a Log Analytics source instead. No Microsoft Fabric required.' },
  }, { status: e instanceof KustoError && e.status >= 400 ? e.status : 503 });
}

export const GET = withSession<{ id: string }>(async (req: NextRequest, { params }) => {
  // #5614: browsing is scoped to the databases bound to THIS activator's
  // workspace. An unsaved activator has no workspace, so there is nothing to
  // scope the browse to and it is refused (it used to list the whole cluster).
  const { id } = params;
  if (!id || id === 'new') {
    return NextResponse.json(
      { ok: false, error: 'Save the activator first: the Eventhouse picker lists only the databases of the workspace the activator belongs to.' },
      { status: 400 },
    );
  }
  const which = req.nextUrl.searchParams.get('database')?.trim() || '';
  const scopedGuard = await guardAdxItemRequest({
    itemId: id, itemType: ITEM_TYPE, notFound: 'activator not found or not owned by you',
    allowReadRoles: true
  });
  if (scopedGuard.res) return scopedGuard.res;
  const scopedDb = await scopeRequestedDatabase(scopedGuard.ctx, which);
  if (scopedDb.res) return scopedDb.res;
  const scoped = { ctx: scopedGuard.ctx, database: scopedDb.database };
  try {
    if (which) {
      const tables = await listTables(scoped.database);
      return NextResponse.json({ ok: true, cluster: clusterUri(), database: scoped.database, tables });
    }
    const names = [...(await workspaceAdxScope(scoped.ctx.item))].sort();
    return NextResponse.json({
      ok: true,
      cluster: clusterUri(),
      defaultDatabase: scoped.ctx.database,
      databases: names.map((name) => ({ name })),
      configured: !!process.env.LOOM_KUSTO_CLUSTER_URI,
    });
  } catch (e: any) {
    return kustoGate(e);
  }
});
