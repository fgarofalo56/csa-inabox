/**
 * ML-model PREDICT — run-history list (FGC-18 "run history persisted").
 *
 *   GET /api/items/ml-model/[id]/predict/history
 *     → { ok, runs: PredictHistoryEntry[] }   // newest submission first
 *
 * Reads the batch-scoring run history persisted on the bound model item
 * (`state.predictHistory`, written by the predict POST + status routes). Owner-
 * scoped via resolveModelBinding(session) — a signed-in caller only
 * ever sees their own item's runs. No mocks; an item with no runs returns [].
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import {
  resolveModelBinding, modelBindingErrorResponse, ML_MODEL_ITEM_TYPE,
} from '@/lib/azure/model-binding';
import { sortHistory } from '@/lib/azure/predict-history';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (_req, { session, params }) => {
  const { id } = params;

  let binding;
  try {
    binding = await resolveModelBinding(id, ML_MODEL_ITEM_TYPE, session, 'read');
  } catch (e) {
    const { status, body } = modelBindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }

  const state = (binding.item.state as any) || {};
  const runs = sortHistory(state.predictHistory);
  return NextResponse.json({ ok: true, runs });
});
