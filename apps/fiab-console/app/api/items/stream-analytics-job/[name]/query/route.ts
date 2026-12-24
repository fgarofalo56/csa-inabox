/**
 * PUT /api/items/stream-analytics-job/[name]/query
 *   Body: { query: string }
 *   Persists a new ASA query (transformation) via ARM. Real PUT, no mocks.
 *
 * #5614 - a job whose input reads a SHARED workspace Event Hub (`loom-ws-<ws>`)
 * belongs to an eventstream, and its query is the one thing keeping that item
 * from reading every sibling eventstream's events. This generic editor cannot
 * know which item the job serves, so it REFUSES (409) to replace such a query
 * and points at the eventstream's own SQL operator, which builds the scoped
 * query server-side. If the job's inputs cannot be read, nothing is saved
 * (fail closed).
 */
import { NextRequest, NextResponse } from 'next/server';
import { saveTransformation, AsaNotConfiguredError } from '@/lib/azure/stream-analytics-client';
import { listAsaJobInputs, sharedHubInputs } from '@/lib/azure/asa-job-inputs';
import { withSession } from '@/lib/api/route-toolkit';
import { denyAsaJob } from '@/lib/api/stream-analytics-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Applies to the NOT-CONFIGURED condition only — the one case where the env
 * vars really are the remediation.
 *
 * #3573 / `deploy-integrity.md` R7: this hint used to ride the generic 502 as
 * well, so a 403, a throttle or a DNS failure on a deployment where LOOM_ASA_RG
 * was set correctly told the operator to go set LOOM_ASA_RG — a cause the code
 * had established nothing about. The 502 below now carries the ARM error and
 * nothing else.
 */
const HINT =
  'Provision an ASA job (bicep: platform/fiab/bicep/modules/landing-zone/stream-analytics.bicep, ' +
  'flag enableStreamAnalytics=true) and set LOOM_ASA_RG (and LOOM_ASA_SUB if different).';

export const PUT = withSession<{ name: string }>(async (req: NextRequest, { session, params }) => {
  const name = params?.name;
  if (!name) return NextResponse.json({ ok: false, error: 'name required' }, { status: 400 });
  const body = await req.json().catch(() => null) as { query?: string } | null;
  if (!body || typeof body.query !== 'string') {
    return NextResponse.json({ ok: false, error: 'body must be { query: string }' }, { status: 400 });
  }
  try {
    const denied = await denyAsaJob(session, name);
    if (denied) return denied;
    let inputs;
    try {
      inputs = await listAsaJobInputs(name);
    } catch (e: any) {
      if (e instanceof AsaNotConfiguredError) throw e;
      return NextResponse.json({
        ok: false,
        code: 'asa_inputs_unreadable',
        error: `The query was not saved: the inputs of job '${name}' could not be read (${e?.message || String(e)}), `
          + 'so Loom could not check whether the job reads a shared workspace Event Hub.',
      }, { status: 502 });
    }
    const shared = sharedHubInputs(inputs);
    if (shared.length) {
      return NextResponse.json({
        ok: false,
        code: 'shared_hub_query_refused',
        error: `Job '${name}' reads the shared workspace Event Hub '${shared[0].eventHubName}' (input '${shared[0].name}'), `
          + "which carries other eventstreams' events; its query is what keeps one eventstream's events apart. Edit it from "
          + 'the eventstream\'s SQL operator tab, which scopes the query to that eventstream, or select "Dedicated Event Hub" '
          + 'on the eventstream to give it its own hub.',
      }, { status: 409 });
    }
    await saveTransformation(name, body.query);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    if (e instanceof AsaNotConfiguredError) {
      return NextResponse.json({ ok: false, error: e.message, hint: HINT }, { status: 501 });
    }
    return NextResponse.json(
      { ok: false, error: e?.message || String(e) },
      { status: 502 },
    );
  }
});
