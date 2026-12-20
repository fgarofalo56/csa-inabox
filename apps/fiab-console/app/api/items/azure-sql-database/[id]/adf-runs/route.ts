/**
 * GET /api/items/azure-sql-database/[id]/adf-runs?days=7
 *
 *   -> { ok, factoryName, databaseScope, runs: [{ runId, pipelineName, status,
 *        runStart, runEnd }], truncated }
 *
 * Feeds the "Pipeline run receipt" Dropdown in the unified SQL database editor
 * (#3626), which used to be a typed GUID. Real ARM: ADF queryPipelineRuns on the
 * env-pinned default factory (the same factory the sibling `get-data` route plants
 * its artifacts in). No mock rows.
 *
 * AUTHORITY. The factory is env-pinned and NEVER a request value. The item's
 * binding supplies the database (`withBoundSqlServer`), and only runs of
 * pipelines THIS database's Get-data minted (`loom_ingest_<database>_<14-digit ts>`, matched exactly) are
 * returned, so an owner of one SQL item cannot enumerate the run ids of any other
 * pipeline in the shared factory. A `factory` query parameter that names any
 * factory other than the pinned one is refused 403 (`factory_mismatch`) rather
 * than ignored, so a caller probing for a foreign factory gets an answer instead
 * of silently seeing the default one.
 *
 * Read-scoped (`allowReadRoles`): it lists run metadata only; the write that
 * plants a pipeline stays owner-only on `get-data`.
 *
 * Cloud parity: ARM host and factory come from `adf-client` (cloud-aware), so
 * Commercial and Government resolve through the same code. Verified only by unit
 * test here; no live ARM run in any boundary.
 */

import { NextResponse } from 'next/server';
import { adfConfigGate, defaultFactoryName, listPipelineRuns, listPipelines } from '@/lib/azure/adf-client';
import { withBoundSqlServer } from '@/app/api/items/_lib/sql-server-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Same sanitiser `get-data` applies to the names it mints (letters, digits, `_`, <=120). */
function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 120);
}

/** ADF keeps 45 days of run history; `listPipelineRuns` returns at most 50. */
const MAX_DAYS = 45;
const RUN_CAP = 50;
/** Newest pipelines queried per request (each Get-data click mints one). */
const MAX_PIPELINES = 10;

export const GET = withBoundSqlServer(
  { provider: 'sql', requireDatabase: true, allowReadRoles: true },
  async (req, { database }) => {
    const g = adfConfigGate();
    if (g) {
      return NextResponse.json(
        {
          ok: false, code: 'not_configured',
          error: `Azure Data Factory not configured for this deployment: set ${g.missing}. ` +
            'The factory is deployed by platform/fiab/bicep/modules/landing-zone/adf.bicep.',
          missing: g.missing,
        },
        { status: 503 },
      );
    }

    const factoryName = defaultFactoryName();
    const requestedFactory = req.nextUrl.searchParams.get('factory');
    if (requestedFactory !== null && requestedFactory.trim().toLowerCase() !== factoryName.toLowerCase()) {
      return NextResponse.json(
        { ok: false, code: 'factory_mismatch', error: 'Run history is only available for this deployment’s own Data Factory.' },
        { status: 403 },
      );
    }

    const rawDays = Number(req.nextUrl.searchParams.get('days') || 7);
    const days = Number.isFinite(rawDays) ? Math.min(MAX_DAYS, Math.max(1, Math.floor(rawDays))) : 7;

    try {
      // Pipelines THIS database minted: the name is exactly
      // safeName('loom_ingest_<database>_') + the 14-digit timestamp get-data
      // appends. A bare startsWith would also match 'loom_ingest_db_x_<ts>'
      // (database 'db_x'), which is another item's pipeline.
      const prefix = safeName(`loom_ingest_${database}_`);
      // safeName truncates at 120 chars, so a very long database name loses part of the ts.
      const tsLen = Math.min(14, 120 - prefix.length);
      const tsRe = new RegExp(`^\\d{${tsLen}}$`);
      const mine = (n: unknown): n is string =>
        typeof n === 'string' && n.startsWith(prefix) && tsRe.test(n.slice(prefix.length));
      const names = (await listPipelines()).map((p) => p.name).filter(mine).sort().reverse();
      const capped = names.slice(0, MAX_PIPELINES);
      // Server-side PipelineName filter per pipeline, so the factory-wide 50-run
      // cap cannot hide this database's runs behind other pipelines' runs.
      const perPipeline = await Promise.all(capped.map((n) => listPipelineRuns(n, days)));
      const runs = perPipeline.flat()
        .filter((r) => mine(r.pipelineName))
        .sort((a, b) => String(b.runStart || '').localeCompare(String(a.runStart || '')))
        .slice(0, RUN_CAP)
        .map((r) => ({
          runId: r.runId, pipelineName: r.pipelineName, status: r.status ?? null,
          runStart: r.runStart ?? null, runEnd: r.runEnd ?? null,
        }));
      return NextResponse.json({
        ok: true, factoryName, databaseScope: database, days, runs,
        // Say so when pipelines or runs were dropped by a cap.
        truncated: names.length > capped.length || perPipeline.some((l) => l.length >= RUN_CAP),
      });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  },
);
