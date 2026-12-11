/**
 * POST /api/items/spark-job-definition/[id]/submit
 *
 * Loads the persisted spec from Cosmos (state.spec) and submits a Livy
 * batch job against the configured Synapse Spark pool. Optional body
 * fields override the persisted spec for a one-off run:
 *   { pool?, file?, className?, args?, conf?, name? }
 *
 * Environments are merged into the batch at submit time (the batch's own
 * conf/jars win on conflict), and are read from the item's STORED state only —
 * a body `environmentId` is ignored (#5614):
 *   - `state.environmentId` (stamped by /api/spark-environment/[id]/attach):
 *     the attached `spark-environment`'s PUBLISHED Spark conf + custom JARs,
 *     same workspace only — lib/spark/spark-environment-session.ts.
 *   - `state.spec.environmentId`: the legacy hidden `environment` item the SJD
 *     editor's Environment dropdown selects (`state.conf` / `state.jars`), same
 *     workspace only.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { submitSparkBatchJob, type SparkBatchRequest } from '@/lib/azure/synapse-dev-client';
import { jerr, loadOwnedItem } from '../../../_lib/item-crud';
import { mergeSessionConf, resolveSessionEnvironment } from '@/lib/spark/spark-environment-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'spark-job-definition';

type SparkLanguage = 'PySpark' | 'Spark' | 'SparkR';

interface SparkSpec {
  language?: SparkLanguage;
  file?: string;
  className?: string;
  args?: string[];
  jars?: string[];
  pyFiles?: string[];
  files?: string[];
  conf?: Record<string, string>;
  pool?: string;
  environmentId?: string;
  driverMemory?: string;
  driverCores?: number;
  executorMemory?: string;
  executorCores?: number;
  numExecutors?: number;
}

/** Drop empty / whitespace entries from a string array; undefined if none remain. */
function clean(arr?: string[]): string[] | undefined {
  if (!arr) return undefined;
  const out = arr.map((s) => (s || '').trim()).filter(Boolean);
  return out.length ? out : undefined;
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = getSession();
  if (!session) return jerr('unauthenticated', 401);
  const override = (await req.json().catch(() => ({}))) as Partial<SparkSpec> & { name?: string };
  // #5614 — the environment a job runs with is read from the item's STORED
  // state only. A request body cannot name one: `environmentId` is dropped from
  // the one-off override before it is merged.
  delete (override as Partial<SparkSpec>).environmentId;
  try {
    const item = await loadOwnedItem((await ctx.params).id, ITEM_TYPE, session.claims.oid);
    if (!item) return jerr('not found', 404);
    const storedSpec: SparkSpec = (item.state as any)?.spec || {};
    const spec: SparkSpec = { ...storedSpec, ...override, environmentId: storedSpec.environmentId };
    if (!spec.pool) return jerr('spec.pool is required', 400);
    if (!spec.file) return jerr('spec.file is required', 400);

    // --- Environment merge (optional) ----------------------------------------
    // The SJD's own conf/jars take precedence over every environment.
    const mergedConf: Record<string, string> = { ...(spec.conf || {}) };
    const mergedJars: string[] = [...(clean(spec.jars) || [])];

    // (1) An attached Loom `spark-environment` (attach route stamps
    // `state.environmentId`): its PUBLISHED Spark conf + custom JARs, same
    // workspace only (lib/spark/spark-environment-session.ts).
    const sparkEnv = await resolveSessionEnvironment({ id: item.id, workspaceId: item.workspaceId, state: item.state });
    if (sparkEnv.applied) {
      const envConf = { ...sparkEnv.conf };
      delete envConf['spark.jars']; // a batch carries JARs in `jars`, below
      Object.assign(mergedConf, mergeSessionConf(envConf, mergedConf));
      for (const j of sparkEnv.jars) if (!mergedJars.includes(j)) mergedJars.push(j);
    }

    // (2) The legacy hidden `environment` item type the SJD editor's
    // Environment dropdown selects (`spec.environmentId`, from STORED spec).
    if (spec.environmentId) {
      const env = await loadOwnedItem(spec.environmentId, 'environment', session.claims.oid);
      if (env && env.workspaceId === item.workspaceId) {
        const envState: any = env.state || {};
        const envConf: Record<string, string> = envState.conf || {};
        for (const [k, v] of Object.entries(envConf)) {
          if (!(k in mergedConf)) mergedConf[k] = String(v);
        }
        const envJars = clean(envState.jars) || [];
        for (const j of envJars) if (!mergedJars.includes(j)) mergedJars.push(j);
      }
    }

    const job: SparkBatchRequest = {
      name: override.name || `loom-${item.displayName.replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}`,
      file: spec.file,
      // className is only meaningful for Scala/Java jars; never send it for
      // PySpark / SparkR where the "main class" field is hidden in the editor.
      className: spec.language === 'Spark' ? (spec.className || undefined) : undefined,
      args: clean(spec.args),
      jars: mergedJars.length ? mergedJars : undefined,
      pyFiles: clean(spec.pyFiles),
      files: clean(spec.files),
      conf: Object.keys(mergedConf).length ? mergedConf : undefined,
      driverMemory: spec.driverMemory || undefined,
      driverCores: spec.driverCores,
      executorMemory: spec.executorMemory || undefined,
      executorCores: spec.executorCores,
      numExecutors: spec.numExecutors,
    };
    const submitted = await submitSparkBatchJob(spec.pool, job);
    return NextResponse.json({
      ok: true,
      pool: spec.pool,
      job: submitted,
      // #5614 — what the attached Spark environment contributed (or why not).
      ...(sparkEnv.environmentId
        ? { environment: { id: sparkEnv.environmentId, applied: sparkEnv.applied, ...(sparkEnv.notApplied.length ? { notApplied: sparkEnv.notApplied } : {}), ...(sparkEnv.reason ? { reason: sparkEnv.reason } : {}) } }
        : {}),
    });
  } catch (e: any) {
    return jerr(e?.message || String(e), 502);
  }
}
