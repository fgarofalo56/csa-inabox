/**
 * POST /api/items/automl/submit
 *
 * Submit a real Azure ML AutoML job from the wizard. Real ARM PUT of an AutoML
 * job (jobType:'AutoML') against the workspace's /jobs collection.
 *
 * Body (from the wizard):
 *   { task: 'Classification'|'Regression'|'Forecasting',
 *     trainingDataUri, targetColumnName, computeName,
 *     primaryMetric?, experimentTimeoutMinutes?, maxTrials?,
 *     maxConcurrentTrials?, nCrossValidations?, displayName?, experimentName?,
 *     forecastingSettings?: { timeColumnName, forecastHorizon?, timeSeriesIdColumnNames? } }
 *
 * Honest gate: 200 + { ok:false, configured:false, hint } when env unset.
 * Azure-native default — no Fabric dependency.
 */
import { NextRequest, NextResponse } from 'next/server';
import { admitDataUri } from '@/lib/api/ml-data-uri';
import { mlWorkItem, recordMlObject } from '@/lib/api/ml-object-access';
import { listDatastores } from '@/lib/azure/aml-client';
import { getDataAsset } from '@/lib/azure/foundry-client';
import { resolveAmlTarget } from '@/lib/azure/resolve-aml-target';
import {
  submitAutoMlJob,
  automlConfigGate,
  AutoMlError,
  type AutoMlTaskType,
  type SubmitAutoMlInput,
} from '@/lib/azure/aml-automl-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VALID_TASKS: AutoMlTaskType[] = ['Classification', 'Regression', 'Forecasting'];

function num(v: unknown): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export const POST = withSession(async (req: NextRequest, { session }) => {

  const gate = automlConfigGate();
  if (gate) {
    return NextResponse.json(
      {
        ok: false,
        configured: false,
        error: 'Azure ML workspace not configured',
        hint: `Set ${gate.missing} so AutoML jobs can be submitted to the workspace.`,
      },
      { status: 200 },
    );
  }

  const work = await mlWorkItem(req, session);
  if ('denied' in work) return work.denied;

  let body: any = {};
  try { body = await req.json(); } catch { /* validated below */ }

  const task = String(body?.task || '') as AutoMlTaskType;
  if (!VALID_TASKS.includes(task)) {
    return NextResponse.json({ ok: false, error: `task must be one of ${VALID_TASKS.join(', ')}` }, { status: 400 });
  }
  if (!body?.trainingDataUri) return NextResponse.json({ ok: false, error: 'trainingDataUri is required' }, { status: 400 });
  if (!body?.targetColumnName) return NextResponse.json({ ok: false, error: 'targetColumnName is required' }, { status: 400 });
  if (!body?.computeName) return NextResponse.json({ ok: false, error: 'computeName is required' }, { status: 400 });
  if (task === 'Forecasting' && !body?.forecastingSettings?.timeColumnName) {
    return NextResponse.json({ ok: false, error: 'forecastingSettings.timeColumnName is required for forecasting' }, { status: 400 });
  }

  let training;
  try {
    training = await admitDataUri(session, String(body.trainingDataUri), {
      name: resolveAmlTarget().workspace,
      store: async (store) => (await listDatastores()).find((d) => d.name === store) ?? null,
      asset: (name) => getDataAsset(name, resolveAmlTarget().workspace),
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
  if (training.denied) return training.denied;

  const input: SubmitAutoMlInput = {
    task,
    trainingDataUri: training.uri,
    targetColumnName: String(body.targetColumnName),
    computeName: String(body.computeName),
    primaryMetric: body.primaryMetric ? String(body.primaryMetric) : undefined,
    experimentTimeoutMinutes: num(body.experimentTimeoutMinutes),
    maxTrials: num(body.maxTrials),
    maxConcurrentTrials: num(body.maxConcurrentTrials),
    nCrossValidations: num(body.nCrossValidations),
    displayName: body.displayName ? String(body.displayName) : undefined,
    experimentName: body.experimentName ? String(body.experimentName) : undefined,
    forecastingSettings:
      task === 'Forecasting'
        ? {
            timeColumnName: String(body.forecastingSettings.timeColumnName),
            forecastHorizon: num(body.forecastingSettings?.forecastHorizon),
            timeSeriesIdColumnNames: Array.isArray(body.forecastingSettings?.timeSeriesIdColumnNames)
              ? body.forecastingSettings.timeSeriesIdColumnNames.map((x: unknown) => String(x)).filter(Boolean)
              : undefined,
          }
        : undefined,
  };

  try {
    const job = await submitAutoMlJob(input);
    await recordMlObject(work.item, 'aml-job', job.name);
    return NextResponse.json({ ok: true, configured: true, job });
  } catch (e: any) {
    const status = e instanceof AutoMlError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
