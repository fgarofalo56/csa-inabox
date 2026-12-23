/**
 * GET  /api/items/ai-search-index/[id]/indexers
 *      → { ok, indexers, dataSources, skillsets } for the bound search service.
 *        Indexers are filtered to those targeting the bound index when possible.
 *
 * POST /api/items/ai-search-index/[id]/indexers
 *      body: { action: 'run' | 'reset', indexer: <name> }  → real run/reset REST
 *
 * `[id]` is the Loom item GUID; we resolve its bound service (the index name is
 * used to scope the indexer list). Real AI Search REST. 412 when unbound.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  listIndexers, listDataSources, listSkillsets, runIndexer, resetIndexer,
  getIndexer, updateIndexerSchedule, validateScheduleInterval,
  resetIndexerDocs, resetIndexerSkills, resyncIndexer, updateIndexerFieldMappings,
  SearchNotDeployedError, SearchDataError,
} from '@/lib/azure/search-index-client';
import { buildFieldMappings, normalizeResyncOptions } from '@/lib/azure/search-indexer-shapes';
import { readIndexerHealth } from '@/lib/azure/search-indexer-health';
import {
  resolveSearchBinding, searchBindingErrorResponse, SEARCH_ITEM_TYPE,
} from '@/lib/azure/search-binding';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { AI_SEARCH_ADMIN_ONLY, internalIndexRefusal, internalReachRefusal } from '@/lib/api/ai-search-access';
import { indexerReachesInternalIndex } from '@/lib/azure/search-internal-reach';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gateOr(e: any) {
  if (e instanceof SearchNotDeployedError) {
    return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  }
  const status = e instanceof SearchDataError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withTenantAdmin<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  let indexName: string; let service: string | undefined;
  try {
    ({ indexName, service } = await resolveSearchBinding(id, SEARCH_ITEM_TYPE, session.claims.oid));
  } catch (e) {
    const { status, body } = searchBindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  { const own = internalIndexRefusal(indexName); if (own) return own; }
  try {
    const [allIndexers, dataSources, skillsets] = await Promise.all([
      listIndexers(service),
      listDataSources(service).catch(() => []),
      listSkillsets(service).catch(() => []),
    ]);
    // Surface indexers targeting THIS index first, but include all so the
    // operator sees the full service surface (parity with the portal).
    const indexers = allIndexers
      .map((ix) => ({ ...ix, targetsThisIndex: ix.targetIndexName === indexName }))
      .sort((a, b) => Number(b.targetsThisIndex) - Number(a.targetsThisIndex));
    return NextResponse.json({ ok: true, indexers, dataSources, skillsets, boundTo: indexName });
  } catch (e: any) { return gateOr(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const POST = withTenantAdmin<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const body = await req.json().catch(() => ({}));
  const action = body?.action;
  const indexer = typeof body?.indexer === 'string' ? body.indexer.trim() : '';
  if (!['run', 'reset', 'resetDocs', 'resetSkills', 'resync', 'setFieldMappings', 'status', 'get', 'setSchedule'].includes(action)) {
    return NextResponse.json({ ok: false, error: "action must be 'run', 'reset', 'resetDocs', 'resetSkills', 'resync', 'setFieldMappings', 'status', 'get' or 'setSchedule'" }, { status: 400 });
  }
  if (!indexer) return NextResponse.json({ ok: false, error: 'indexer name is required' }, { status: 400 });
  // Validate schedule interval up front (before resolving the binding).
  if (action === 'setSchedule' && body?.schedule && body.schedule.interval) {
    const err = validateScheduleInterval(String(body.schedule.interval));
    if (err) return NextResponse.json({ ok: false, error: err }, { status: 400 });
  }
  let indexName: string; let service: string | undefined;
  try {
    ({ indexName, service } = await resolveSearchBinding(id, SEARCH_ITEM_TYPE, session.claims.oid));
  } catch (e) {
    const { status, body: errBody } = searchBindingErrorResponse(e);
    return NextResponse.json(errBody, { status });
  }
  { const own = internalIndexRefusal(indexName); if (own) return own; }
  try {
    if (action !== 'get' && action !== 'status' && await indexerReachesInternalIndex(indexer, service)) return internalReachRefusal();
    if (action === 'run') { await runIndexer(indexer, service); return NextResponse.json({ ok: true, action: 'run', indexer }); }
    if (action === 'reset') { await resetIndexer(indexer, service); return NextResponse.json({ ok: true, action: 'reset', indexer }); }
    if (action === 'resetDocs') {
      const documentKeys = Array.isArray(body?.documentKeys) ? body.documentKeys.map((k: any) => String(k)).filter(Boolean) : undefined;
      const overwrite = typeof body?.overwrite === 'boolean' ? body.overwrite : undefined;
      await resetIndexerDocs(indexer, { documentKeys, overwrite }, service);
      return NextResponse.json({ ok: true, action: 'resetDocs', indexer });
    }
    if (action === 'resetSkills') {
      const skillNames = Array.isArray(body?.skillNames) ? body.skillNames.map((k: any) => String(k)).filter(Boolean) : undefined;
      await resetIndexerSkills(indexer, { skillNames }, service);
      return NextResponse.json({ ok: true, action: 'resetSkills', indexer });
    }
    if (action === 'resync') {
      const options = normalizeResyncOptions(Array.isArray(body?.options) ? body.options.map((o: any) => String(o)) : undefined);
      await resyncIndexer(indexer, { options }, service);
      return NextResponse.json({ ok: true, action: 'resync', indexer, options });
    }
    if (action === 'setFieldMappings') {
      const fieldMappings = Array.isArray(body?.fieldMappings) ? buildFieldMappings(body.fieldMappings) : undefined;
      const outputFieldMappings = Array.isArray(body?.outputFieldMappings) ? buildFieldMappings(body.outputFieldMappings) : undefined;
      const def = await updateIndexerFieldMappings(indexer, { fieldMappings, outputFieldMappings }, service);
      return NextResponse.json({ ok: true, action: 'setFieldMappings', indexer, definition: def });
    }
    if (action === 'get') {
      const def = await getIndexer(indexer, service);
      if (!def) return NextResponse.json({ ok: false, error: `indexer ${indexer} not found` }, { status: 404 });
      return NextResponse.json({ ok: true, action: 'get', indexer, definition: def });
    }
    if (action === 'setSchedule') {
      const sched = body?.schedule ?? null;
      const disabled = typeof body?.disabled === 'boolean' ? body.disabled : undefined;
      const def = await updateIndexerSchedule(
        indexer,
        sched && sched.interval ? { interval: String(sched.interval).toUpperCase(), startTime: sched.startTime || undefined } : null,
        disabled,
        service,
      );
      return NextResponse.json({ ok: true, action: 'setSchedule', indexer, definition: def });
    }
    // #3384 — `status.status` is 'running' on an indexer that has failed every
    // retained run. Callers branch on `health`, never on the raw field.
    const { status, health } = await readIndexerHealth(indexer, service);
    return NextResponse.json({ ok: true, action: 'status', indexer, status, health });
  } catch (e: any) { return gateOr(e); }
}, AI_SEARCH_ADMIN_ONLY);
