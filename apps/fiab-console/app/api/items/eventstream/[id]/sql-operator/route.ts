/**
 * Eventstream — code-first T-SQL (SAQL) operator with multiple named sinks.
 *
 * GET  /api/items/eventstream/[id]/sql-operator
 *   Read the persisted T-SQL operator from Cosmos state:
 *     { ok, sqlOperator: { query, sinks[], asaJobName } }
 *
 * POST /api/items/eventstream/[id]/sql-operator
 *   Body: { action, ... } — five actions, all real ARM (no mocks):
 *
 *   action='save'     { query, sinks[], asaJobName? }
 *     Persists the T-SQL + named sinks to Cosmos. When an ASA job name is
 *     present, also pushes the query to the live ASA job transformation
 *     (Microsoft.StreamAnalytics/streamingjobs/{job}/transformations — real PUT).
 *
 *   action='compile'  { query }
 *     Real ASA compileQuery (subscription-scoped action). Returns genuine
 *     compiler diagnostics for the WHOLE multi-INTO query. Always available
 *     with the Query Tester / Contributor role — no result storage needed.
 *
 *   action='test'     { query, outputAlias, sampleInput[] }
 *     PER-OUTPUT test. Rewrites the multi-INTO query down to ONLY the
 *     statements that write to `outputAlias`, then runs ASA testQuery over the
 *     sample events and returns just that sink's produced rows. Needs
 *     LOOM_ASA_TEST_WRITE_URI — honest 501 gate otherwise.
 *
 *   action='apply-sinks' { asaJobName, sinks[] }
 *     Materializes each named sink as a real ASA output (ARM PUT against
 *     .../streamingjobs/{job}/outputs). The query's `INTO [alias]` targets
 *     each output. Azure-native: ADX / ADLS Gen2 / Event Hub — no Fabric.
 *
 * Honest gating: AsaNotConfiguredError → 501 naming the bicep module +
 * LOOM_ASA_RG; AsaTestNotAvailableError → 501 naming LOOM_ASA_TEST_WRITE_URI.
 */

import { trimEdges } from '@/lib/util/trim';
import { NextRequest, NextResponse } from 'next/server';
import { loadKustoItem, saveItemState, KustoError } from '@/lib/azure/kusto-client';
import {
  compileQuery,
  testTransformation,
  saveTransformation,
  createOrUpdateOutput,
  AsaNotConfiguredError,
  AsaTestNotAvailableError,
  type AsaOutputCreateSpec,
} from '@/lib/azure/stream-analytics-client';
import { withSession } from '@/lib/api/route-toolkit';
import { denyAsaTargets } from '@/lib/api/stream-analytics-access';
import { asaJobNameForItem } from '@/lib/azure/asa-job-name';
import { SaqlScopeError, scopeUserQuery, LOOM_SCOPED_ALIAS, EVENTSTREAM_ASA_INPUT_ALIAS } from '@/lib/azure/eventstream-saql-scope';
import { eventstreamIsShared, eventstreamAsaProvisioned, pushEventstreamQuery } from '@/lib/azure/eventstream-asa-query';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HINT =
  'Provision an ASA job (bicep: platform/fiab/bicep/modules/landing-zone/stream-analytics.bicep, ' +
  'flag enableStreamAnalytics=true) and set LOOM_ASA_RG (and LOOM_ASA_SUB if different). ' +
  'Compile/Test Query use subscription-scoped actions Microsoft.StreamAnalytics/locations/*Query/action — ' +
  'grant the Loom Console UAMI the "Stream Analytics Query Tester" role ' +
  '(1ec5b3c1-b17e-4e25-8312-2acb3c3c5abf) at SUBSCRIPTION scope (one-time tenant action).';

/** One named sink ("INTO [alias]") of the T-SQL operator. */
interface SqlSink {
  /** ASA output alias referenced by `INTO [alias]` in the query. */
  alias?: string;
  /** kusto | lakehouse | eventhub | reflex */
  kind?: string;
  // kusto (ADX / Eventhouse)
  kustoClusterUrl?: string;
  database?: string;
  table?: string;
  // lakehouse (ADLS Gen2 Blob)
  storageAccount?: string;
  storageAccountKey?: string;
  container?: string;
  pathPattern?: string;
  dateFormat?: string;
  timeFormat?: string;
  // eventhub / reflex
  namespace?: string;
  eventHubName?: string;
  sharedAccessPolicyName?: string;
  sharedAccessPolicyKey?: string;
}

interface SqlOperator {
  query: string;
  sinks: SqlSink[];
  asaJobName?: string;
}

const DEFAULT_QUERY = `-- Code-first T-SQL (Stream Analytics SAQL) operator.
-- Write one SELECT ... INTO [<sink alias>] per named destination.
-- Each [alias] below must match a sink declared on the right.

SELECT *
INTO [hot-path]
FROM [eventstream-input]
WHERE [eventType] = 'order';

SELECT
  System.Timestamp() AS windowEnd,
  COUNT(*)           AS orders
INTO [aggregates]
FROM [eventstream-input]
GROUP BY TumblingWindow(minute, 5);`;

/**
 * #5614 - the default for an item on the SHARED workspace hub. Its job's input
 * carries every eventstream's events, so the query reads only from
 * [loomScoped], the server-built step that keeps this item's events (see
 * lib/azure/eventstream-saql-scope.ts).
 */
const SHARED_DEFAULT_QUERY = `-- Code-first T-SQL (Stream Analytics SAQL) operator.
-- This eventstream is on the shared workspace Event Hub: read from ${LOOM_SCOPED_ALIAS},
-- which the server defines as THIS item's events only. Naming the raw input is refused.
-- Write one SELECT ... INTO [<sink alias>] per named destination.

SELECT *
INTO [hot-path]
FROM ${LOOM_SCOPED_ALIAS}
WHERE [eventType] = 'order';`;

/** Sanitize a SqlSink from untrusted input. */
function cleanSink(raw: any): SqlSink {
  const out: SqlSink = {};
  const str = (v: any) => (typeof v === 'string' ? v : undefined);
  out.alias = str(raw?.alias);
  out.kind = str(raw?.kind);
  out.kustoClusterUrl = str(raw?.kustoClusterUrl);
  out.database = str(raw?.database);
  out.table = str(raw?.table);
  out.storageAccount = str(raw?.storageAccount);
  out.storageAccountKey = str(raw?.storageAccountKey);
  out.container = str(raw?.container);
  out.pathPattern = str(raw?.pathPattern);
  out.dateFormat = str(raw?.dateFormat);
  out.timeFormat = str(raw?.timeFormat);
  out.namespace = str(raw?.namespace);
  out.eventHubName = str(raw?.eventHubName);
  out.sharedAccessPolicyName = str(raw?.sharedAccessPolicyName);
  out.sharedAccessPolicyKey = str(raw?.sharedAccessPolicyKey);
  return out;
}

/** ASA output aliases must be alphanumeric + dashes/underscores. */
function aliasFor(name: string, idx: number): string {
  const cleaned = trimEdges((name || '').trim().replace(/[^A-Za-z0-9_-]/g, '-'), '-');
  return cleaned || `output-${idx + 1}`;
}

/** Map a named sink to an AsaOutputCreateSpec, or return a validation error. */
function sinkToOutputSpec(sink: SqlSink, idx: number): { spec: AsaOutputCreateSpec } | { error: string } {
  const kind = (sink.kind || '').toLowerCase();
  const name = aliasFor(sink.alias || '', idx);

  if (kind === 'kusto') {
    const cluster =
      (sink.kustoClusterUrl && sink.kustoClusterUrl.trim()) ||
      process.env.LOOM_KUSTO_CLUSTER_URI || '';
    if (!cluster) {
      return { error: `Sink "${name}" (KQL Database) needs an Azure Data Explorer cluster (set it here or LOOM_KUSTO_CLUSTER_URI).` };
    }
    if (!sink.table || !sink.table.trim()) {
      return { error: `Sink "${name}" (KQL Database) needs a Table name.` };
    }
    return {
      spec: {
        name,
        datasourceType: 'Microsoft.Kusto/clusters/databases',
        authenticationMode: 'Msi',
        kustoClusterUrl: cluster,
        kustoDatabase: (sink.database && sink.database.trim()) || 'loomdb-default',
        kustoTable: sink.table.trim(),
      },
    };
  }

  if (kind === 'lakehouse') {
    const account = (sink.storageAccount && sink.storageAccount.trim()) || process.env.LOOM_ADLS_ACCOUNT || '';
    const container = (sink.container && sink.container.trim()) || process.env.LOOM_ADLS_CONTAINER || '';
    if (!account) return { error: `Sink "${name}" (Lakehouse) needs an ADLS Gen2 storage account (set it here or LOOM_ADLS_ACCOUNT).` };
    if (!container) return { error: `Sink "${name}" (Lakehouse) needs a container / filesystem name.` };
    return {
      spec: {
        name,
        datasourceType: 'Microsoft.Storage/Blob',
        authenticationMode: sink.storageAccountKey ? 'ConnectionString' : 'Msi',
        storageAccount: account,
        storageAccountKey: sink.storageAccountKey,
        container,
        pathPattern: sink.pathPattern || 'events/{date}/{time}',
        dateFormat: sink.dateFormat || 'yyyy/MM/dd',
        timeFormat: sink.timeFormat || 'HH',
        serialization: 'Json',
      },
    };
  }

  if (kind === 'eventhub' || kind === 'reflex') {
    // Bicep emits the SINGULAR LOOM_EVENTHUB_NAMESPACE (what eventhubs-client.ts reads).
    const namespace = (sink.namespace && sink.namespace.trim())
      || process.env.LOOM_EVENTHUB_NAMESPACE || '';
    if (!namespace) return { error: `Sink "${name}" (${kind === 'reflex' ? 'Activator' : 'Event Hub'}) needs an Event Hubs namespace (set it here or LOOM_EVENTHUB_NAMESPACE).` };
    if (!sink.eventHubName || !sink.eventHubName.trim()) return { error: `Sink "${name}" needs an Event Hub name.` };
    return {
      spec: {
        name,
        datasourceType: 'Microsoft.EventHub/EventHub',
        authenticationMode: sink.sharedAccessPolicyKey ? 'ConnectionString' : 'Msi',
        namespace,
        eventHubName: sink.eventHubName.trim(),
        sharedAccessPolicyName: sink.sharedAccessPolicyName,
        sharedAccessPolicyKey: sink.sharedAccessPolicyKey,
        serialization: 'Json',
      },
    };
  }

  return { error: `Sink "${name}" has an unsupported kind "${sink.kind}". Use kusto, lakehouse, eventhub, or reflex.` };
}

/**
 * Reduce a multi-INTO SAQL query to ONLY the statements that write to the
 * given output alias, for per-output testing. SAQL statements are
 * semicolon-separated; each `SELECT ... INTO [alias] ...` is one statement.
 * We keep statements whose INTO target (case-insensitive, bracket-agnostic)
 * matches `alias`, plus any leading WITH common-table statements (no INTO).
 */
function filterQueryToOutput(query: string, alias: string): string {
  const target = alias.replace(/[[\]]/g, '').trim().toLowerCase();
  const statements = query.split(';').map((s) => s.trim()).filter(Boolean);
  const kept: string[] = [];
  for (const stmt of statements) {
    const m = stmt.match(/\binto\s+\[?([A-Za-z0-9_-]+)\]?/i);
    if (!m) {
      // WITH / sub-query helpers with no INTO are shared scaffolding — keep them.
      if (/^\s*with\b/i.test(stmt)) kept.push(stmt);
      continue;
    }
    if (m[1].trim().toLowerCase() === target) kept.push(stmt);
  }
  return kept.length ? kept.join(';\n') + ';' : query;
}

/** Distinct INTO aliases referenced by the query. */
function aliasesInQuery(query: string): string[] {
  const out = new Set<string>();
  const re = /\binto\s+\[?([A-Za-z0-9_-]+)\]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) out.add(m[1].trim());
  return [...out];
}

/**
 * The persisted operator. `asaJobName` is the item's OWN job (derived from the
 * item id) once a stand-up recorded one - never a name stored from a request.
 */
function readOperator(item: { id: string; state?: any; displayName?: string; workspaceId?: string }): SqlOperator {
  const state = item.state;
  const fallback = eventstreamIsShared(item) ? SHARED_DEFAULT_QUERY : DEFAULT_QUERY;
  const asaJobName = eventstreamAsaProvisioned(state) ? asaJobNameForItem(item.id) : undefined;
  const op = state?.sqlOperator;
  if (op && typeof op === 'object') {
    return {
      query: typeof op.query === 'string' && op.query.trim() ? op.query : fallback,
      sinks: Array.isArray(op.sinks) ? op.sinks.map(cleanSink) : [],
      asaJobName,
    };
  }
  return { query: fallback, sinks: [], asaJobName };
}

/** 409 when the item has no Stream Analytics job of its own yet. */
function asaNotProvisioned(): NextResponse {
  return NextResponse.json({
    ok: false,
    code: 'asa_not_provisioned',
    error: 'This eventstream has no Stream Analytics job yet. Add a transform, then Provision the eventstream; '
      + 'its job is created for it and used here (a job name in the request is ignored).',
  }, { status: 409 });
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    const id = params.id;
    const item = await loadKustoItem(id, 'eventstream', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
    return NextResponse.json({ ok: true, sqlOperator: readOperator(item) });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {

  const body = await req.json().catch(() => ({}));
  const action = typeof body?.action === 'string' ? body.action : '';

  try {
    const id = params.id;

    // -------- compile: validate the text ASA would run --------------------
    // On a shared item that is the user's query behind the server's
    // `loomScoped` step, so compile sees exactly what save pushes.
    if (action === 'compile') {
      const query = typeof body?.query === 'string' ? body.query : '';
      if (!query.trim()) return NextResponse.json({ ok: false, error: 'query is required' }, { status: 400 });
      let inputNames: string[] = Array.isArray(body?.inputNames)
        ? body.inputNames.filter((s: any) => typeof s === 'string')
        : ['eventstream-input'];
      const owner = await loadKustoItem(id, 'eventstream', session.claims.oid);
      let text = query;
      if (owner && eventstreamIsShared(owner)) {
        text = scopeUserQuery(id, query);
        inputNames = [EVENTSTREAM_ASA_INPUT_ALIAS];
      }
      const res = await compileQuery(text, { inputNames });
      return NextResponse.json({
        ok: true,
        valid: res.ok,
        errors: res.errors,
        warnings: res.warnings,
        outputs: res.outputs.length ? res.outputs : aliasesInQuery(query),
        inputs: res.inputs,
        functions: res.functions,
      });
    }

    const item = await loadKustoItem(id, 'eventstream', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });

    // -------- save: persist query + named sinks; push to the item's own job --
    // #5614: the job is the item's own (a body `asaJobName` is ignored), and on
    // a shared hub the pushed text is the server `loomScoped` step + the user's
    // query; a query naming the raw input is refused (400) before any write.
    if (action === 'save') {
      const query = typeof body?.query === 'string' && body.query.trim() ? body.query : readOperator(item).query;
      const sinks: SqlSink[] = Array.isArray(body?.sinks) ? body.sinks.map(cleanSink) : [];
      const push = await pushEventstreamQuery(item, query);
      const op: SqlOperator = { query, sinks, asaJobName: eventstreamAsaProvisioned(item.state) ? push.jobName : undefined };
      await saveItemState(item, { sqlOperator: op });
      return NextResponse.json({ ok: true, sqlOperator: op, asaPushed: push.pushed, scoped: push.scoped, hint: push.hint });
    }

    // -------- apply-sinks: materialize each named sink as an ASA output ----
    if (action === 'apply-sinks') {
      if (!eventstreamAsaProvisioned(item.state)) return asaNotProvisioned();
      const asaJobName = asaJobNameForItem(id);
      const sinks: SqlSink[] = Array.isArray(body?.sinks) ? body.sinks.map(cleanSink) : readOperator(item).sinks;
      if (!sinks.length) {
        return NextResponse.json({ ok: false, error: 'No named sinks defined. Add at least one sink.' }, { status: 400 });
      }
      const specs: AsaOutputCreateSpec[] = [];
      for (let i = 0; i < sinks.length; i++) {
        const mapped = sinkToOutputSpec(sinks[i], i);
        if ('error' in mapped) return NextResponse.json({ ok: false, error: mapped.error }, { status: 400 });
        specs.push(mapped.spec);
      }
      const denied = await denyAsaTargets(session, item, specs, 'write'); if (denied) return denied;
      const created: Array<{ name: string; type: string; id: string }> = [];
      for (const spec of specs) {
        const out = await createOrUpdateOutput(asaJobName, spec);
        created.push({ name: spec.name, type: spec.datasourceType, id: out.id });
      }
      return NextResponse.json({ ok: true, asaJobName, outputs: created });
    }

    // -------- test: per-output test of the multi-INTO query ----------------
    if (action === 'test') {
      const query = typeof body?.query === 'string' ? body.query : '';
      const outputAlias = typeof body?.outputAlias === 'string' ? body.outputAlias.trim() : '';
      if (!query.trim()) return NextResponse.json({ ok: false, error: 'query is required' }, { status: 400 });
      if (!outputAlias) return NextResponse.json({ ok: false, error: 'outputAlias is required for per-output test' }, { status: 400 });
      if (!eventstreamAsaProvisioned(item.state)) return asaNotProvisioned();
      const asaJobName = asaJobNameForItem(id);
      const sampleInput = Array.isArray(body?.sampleInput) ? body.sampleInput : [];
      const perOutput = filterQueryToOutput(query, outputAlias);
      // Test Query runs over the caller's RAW sample events only (no hub read),
      // so the shared step here passes them through; the query is still refused
      // if it names the raw input, exactly as save would refuse it.
      const text = eventstreamIsShared(item) ? scopeUserQuery(id, perOutput, { forSampleTest: true }) : perOutput;
      const res = await testTransformation(asaJobName, text, sampleInput);
      return NextResponse.json({
        ok: true,
        outputAlias,
        status: res.status,
        outputUri: res.outputUri,
        rows: res.outputRows,
        errors: res.errors,
      });
    }

    return NextResponse.json({ ok: false, error: `unknown action "${action}"` }, { status: 400 });
  } catch (e: any) {
    if (e instanceof SaqlScopeError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: 400 });
    }
    if (e instanceof AsaNotConfiguredError) {
      return NextResponse.json({ ok: false, error: e.message, hint: HINT }, { status: 501 });
    }
    if (e instanceof AsaTestNotAvailableError) {
      return NextResponse.json({ ok: false, error: e.message, hint: e.hint || HINT }, { status: 501 });
    }
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), hint: HINT }, { status });
  }
});
