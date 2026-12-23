/**
 * Service-level Indexers collection for the AI Search navigator.
 *
 *   GET    /api/ai-search/indexers              → { ok, indexers:[{name,targetIndexName,dataSourceName,skillsetName}] }
 *   POST   /api/ai-search/indexers
 *            body { name, dataSourceName, targetIndexName, skillsetName? }  → create-or-update (PUT /indexers/{name})
 *            body { action:'run'|'reset'|'status', indexer }                → lifecycle / status
 *   DELETE /api/ai-search/indexers?name=N        → delete
 *
 * Honest 503 gate when LOOM_AI_SEARCH_SERVICE is unset. Real AI Search REST.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  listIndexers, createIndexer, deleteIndexer, runIndexer, resetIndexer,
  getIndexer, updateIndexerSchedule, validateScheduleInterval,
  resetIndexerDocs, resetIndexerSkills, resyncIndexer, updateIndexerFieldMappings,
  searchConfigGate, SearchNotDeployedError, SearchDataError,
} from '@/lib/azure/search-index-client';
import { buildFieldMappings, normalizeResyncOptions } from '@/lib/azure/search-indexer-shapes';
import { readIndexerHealth } from '@/lib/azure/search-indexer-health';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { AI_SEARCH_ADMIN_ONLY, internalIndexRefusal, internalReachRefusal } from '@/lib/api/ai-search-access';
import { indexerReachesInternalIndex } from '@/lib/azure/search-internal-reach';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gate() {
  const g = searchConfigGate();
  if (g) return NextResponse.json({ ok: false, code: 'not_configured', error: `Azure AI Search not configured: set ${g.missing}.`, missing: g.missing }, { status: 503 });
  return null;
}
function fail(e: any) {
  if (e instanceof SearchNotDeployedError) {
    return NextResponse.json({ ok: false, code: 'not_configured', error: e.message, hint: e.hint, missing: 'LOOM_AI_SEARCH_SERVICE', notDeployed: true }, { status: 503 });
  }
  const status = e instanceof SearchDataError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withTenantAdmin(async (_req, { session }) => {
  const g = gate(); if (g) return g;
  try { return NextResponse.json({ ok: true, indexers: await listIndexers() }); }
  catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const POST = withTenantAdmin(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));

  // lifecycle + schedule actions
  if (body?.action) {
    const indexer = typeof body?.indexer === 'string' ? body.indexer.trim() : '';
    if (!indexer) return NextResponse.json({ ok: false, error: 'indexer name required' }, { status: 400 });
    if (!['run', 'reset', 'resetDocs', 'resetSkills', 'resync', 'setFieldMappings', 'status', 'get', 'setSchedule'].includes(body.action)) {
      return NextResponse.json({ ok: false, error: "action must be 'run', 'reset', 'resetDocs', 'resetSkills', 'resync', 'setFieldMappings', 'status', 'get' or 'setSchedule'" }, { status: 400 });
    }
    try {
      if (body.action !== 'get' && body.action !== 'status' && await indexerReachesInternalIndex(indexer)) return internalReachRefusal();
      if (body.action === 'run') { await runIndexer(indexer); return NextResponse.json({ ok: true, action: 'run', indexer }); }
      if (body.action === 'reset') { await resetIndexer(indexer); return NextResponse.json({ ok: true, action: 'reset', indexer }); }
      if (body.action === 'resetDocs') {
        const documentKeys = Array.isArray(body?.documentKeys) ? body.documentKeys.map((k: any) => String(k)).filter(Boolean) : undefined;
        const overwrite = typeof body?.overwrite === 'boolean' ? body.overwrite : undefined;
        await resetIndexerDocs(indexer, { documentKeys, overwrite });
        return NextResponse.json({ ok: true, action: 'resetDocs', indexer });
      }
      if (body.action === 'resetSkills') {
        const skillNames = Array.isArray(body?.skillNames) ? body.skillNames.map((k: any) => String(k)).filter(Boolean) : undefined;
        await resetIndexerSkills(indexer, { skillNames });
        return NextResponse.json({ ok: true, action: 'resetSkills', indexer });
      }
      if (body.action === 'resync') {
        const options = normalizeResyncOptions(Array.isArray(body?.options) ? body.options.map((o: any) => String(o)) : undefined);
        await resyncIndexer(indexer, { options });
        return NextResponse.json({ ok: true, action: 'resync', indexer, options });
      }
      if (body.action === 'setFieldMappings') {
        const fieldMappings = Array.isArray(body?.fieldMappings) ? buildFieldMappings(body.fieldMappings) : undefined;
        const outputFieldMappings = Array.isArray(body?.outputFieldMappings) ? buildFieldMappings(body.outputFieldMappings) : undefined;
        const def = await updateIndexerFieldMappings(indexer, { fieldMappings, outputFieldMappings });
        return NextResponse.json({ ok: true, action: 'setFieldMappings', indexer, definition: def });
      }
      if (body.action === 'get') {
        const def = await getIndexer(indexer);
        if (!def) return NextResponse.json({ ok: false, error: `indexer ${indexer} not found` }, { status: 404 });
        return NextResponse.json({ ok: true, action: 'get', indexer, definition: def });
      }
      if (body.action === 'setSchedule') {
        // schedule:null → remove recurrence; schedule:{interval,startTime} → set it.
        const sched = body?.schedule ?? null;
        if (sched && sched.interval) {
          const err = validateScheduleInterval(String(sched.interval));
          if (err) return NextResponse.json({ ok: false, error: err }, { status: 400 });
        }
        const disabled = typeof body?.disabled === 'boolean' ? body.disabled : undefined;
        const def = await updateIndexerSchedule(
          indexer,
          sched && sched.interval ? { interval: String(sched.interval).toUpperCase(), startTime: sched.startTime || undefined } : null,
          disabled,
        );
        return NextResponse.json({ ok: true, action: 'setSchedule', indexer, definition: def });
      }
      // #3384 — the raw payload's top-level `status` is 'running' for an
      // indexer that has failed 50 times in a row. It is still returned (it is
      // real service state), but the ONLY signal a caller may branch on is
      // `health`, derived from lastResult + executionHistory + doc count.
      const { status, health } = await readIndexerHealth(indexer);
      return NextResponse.json({ ok: true, action: 'status', indexer, status, health });
    } catch (e: any) { return fail(e); }
  }

  // create-or-update
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const dataSourceName = typeof body?.dataSourceName === 'string' ? body.dataSourceName.trim() : '';
  const targetIndexName = typeof body?.targetIndexName === 'string' ? body.targetIndexName.trim() : '';
  if (!name || !dataSourceName || !targetIndexName) {
    return NextResponse.json({ ok: false, error: 'name, dataSourceName and targetIndexName are required' }, { status: 400 });
  }
  // Optional schedule on create — validate the interval up front.
  let schedule: { interval: string; startTime?: string } | undefined;
  if (body?.schedule && body.schedule.interval) {
    const err = validateScheduleInterval(String(body.schedule.interval));
    if (err) return NextResponse.json({ ok: false, error: err }, { status: 400 });
    schedule = { interval: String(body.schedule.interval).toUpperCase(), startTime: body.schedule.startTime || undefined };
  }
  { const own = internalIndexRefusal(targetIndexName); if (own) return own; }
  try {
    if (await indexerReachesInternalIndex(name)) return internalReachRefusal();
    const indexer = await createIndexer({
      name, dataSourceName, targetIndexName,
      ...(body?.skillsetName ? { skillsetName: String(body.skillsetName).trim() } : {}),
      ...(schedule ? { schedule } : {}),
      ...(typeof body?.disabled === 'boolean' ? { disabled: body.disabled } : {}),
    });
    return NextResponse.json({ ok: true, indexer });
  } catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const DELETE = withTenantAdmin(async (req: NextRequest) => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name');
  if (!name) return NextResponse.json({ ok: false, error: 'name query param required' }, { status: 400 });
  try {
    if (await indexerReachesInternalIndex(name)) return internalReachRefusal();
    await deleteIndexer(name);
    return NextResponse.json({ ok: true });
  } catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);
