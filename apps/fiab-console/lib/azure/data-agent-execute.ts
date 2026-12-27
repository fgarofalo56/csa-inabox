/**
 * data-agent query execution — runs the per-source query the model emits
 * against the REAL Azure-native backend, read-only, so the agent's answer is
 * grounded on actual rows (not just a query it "would" run).
 *
 * Per .claude/rules/no-vaporware.md: real backends (Synapse SQL via TDS, ADX via
 * the Kusto REST), no mocks. Per .claude/rules/no-fabric-dependency.md the
 * targets are Azure-native (Synapse dedicated/serverless SQL, ADX) resolved from
 * the existing clients' env defaults — no Fabric workspace required.
 *
 * Safety: every query is hard-gated to READ-ONLY before execution and capped to
 * a small row sample. A source whose backend isn't reachable/configured returns
 * an honest `gate` string (surfaced to the model + the editor), never a mock.
 */

import { contextlessDatabaseRefusal } from '@/lib/azure/kql-workspace-db';
import { executeQuery as synapseExecute, dedicatedTarget, serverlessTarget, type QueryResult } from './synapse-sql-client';
import { executeQuery as kustoExecute, clusterUri, defaultDatabase, kustoConfigGate } from './kusto-client';
import { searchDocuments, searchConfigGate, semanticConfigNames } from './search-index-client';
import type { SearchRequest } from './search-field-shapes';
import { checkSearchIndex } from './search-index-gate';
import { isVectorFieldType } from './search-field-shapes';
import { graphGroundingSearch, GraphSearchAccessError, type GraphGroundingScope } from './graph-search-client';
import { fetchWithTimeout } from './fetch-with-timeout';
import { resolveAgentInvokeUrl, type DataAgentSource } from './data-agent-client';
import { evalDax, TabularError } from './tabular-eval-client';
import { resolveOntologyObjectForGrounding } from '@/lib/foundry/ontology-resolver';
import { stripTrailingSemicolons } from '@/lib/util/trim';
import { admitPoolSql } from '@/lib/api/shared-pool-access';
import { denyWithoutScaleRole } from '@/lib/api/scale-role';
import { readTablesFromFiles, someDeltaTables } from '@/lib/api/lakehouse-tables';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { requestSession } from '@/lib/azure/endpoint-host-policy';
import type { SessionPayload } from '@/lib/auth/session';

/** Owner/runtime context threaded from the grounded-chat caller (session oid).
 * Required to run a `semantic-model` DAX query, since the Azure-native tabular
 * eval path (Synapse serverless / opt-in AAS XMLA) resolves the model
 * owner-scoped. Absent ⇒ the semantic-model query is shown but honestly gated. */
export interface SourceExecContext {
  tenantId?: string;
  /** Who asks. A route that accepts an API token passes it; else it is the signed-in user of the request. */
  session?: SessionPayload;
}

/** Extract the semantic-model item id from a data-agent source id
 * (`semantic-model:<modelId>`, or with `:<ts>` after it); falls back to the raw id. Pure. */
export function semanticModelIdFromSource(source: DataAgentSource): string {
  const m = /^semantic-model:([^:]+)/.exec(String(source.id || ''));
  return m ? m[1] : String(source.id || '');
}

export interface SourceExecution {
  executed: boolean;
  columns?: string[];
  /** A small sample of rows (capped) for grounding + display. */
  rows?: unknown[][];
  rowCount?: number;
  truncated?: boolean;
  /** Honest gate / error when the query could not be run. */
  gate?: string;
  /** Extra grounding instruction appended to the re-prompt (e.g. citation rule). */
  note?: string;
  /** Must reach the user: why a source was skipped. */
  notice?: string;
}

const MAX_ROWS = 25;

// ── read-only guards ─────────────────────────────────────────────────────────

const SQL_WRITE = /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|exec(ute)?|sp_|xp_|into\s)\b/i;

function assertReadonlySql(sql: string): void {
  const trimmed = sql.trim().replace(/^;+/, '').trim();
  if (!/^(select|with)\b/i.test(trimmed)) {
    throw new Error('Only read-only SELECT/WITH queries are executed by the data agent.');
  }
  if (SQL_WRITE.test(trimmed)) {
    throw new Error('Query contains a write/DDL keyword; the data agent only runs read-only queries.');
  }
}

/** Add a TOP n to a bare SELECT when it has no row cap, so we never pull a table. */
function capSql(sql: string): string {
  const t = stripTrailingSemicolons(sql);
  if (/\b(top|offset|fetch)\b/i.test(t)) return t;
  return t.replace(/^select\b/i, `SELECT TOP ${MAX_ROWS}`);
}

function assertReadonlyKql(kql: string): void {
  const t = kql.trim();
  if (t.startsWith('.')) {
    throw new Error('ADX management commands (starting with ".") are not executed by the data agent.');
  }
  // Block known mutating operators.
  if (/\b(\.set|\.append|\.set-or-append|\.set-or-replace|\.drop|\.delete|\.alter|ingest\b)/i.test(t)) {
    throw new Error('Query contains a mutating ADX operator; the data agent only runs read-only queries.');
  }
}

function capKql(kql: string): string {
  const t = stripTrailingSemicolons(kql);
  if (/\|\s*(take|limit|top)\b/i.test(t)) return t;
  return `${t}\n| take ${MAX_ROWS}`;
}

/** The lakehouse behind a source, when `session` can open it. The id is `lakehouse:<id>`, with or without a suffix, or the item id alone, as in an agent flow. */
async function openLakehouse(source: DataAgentSource, session: SessionPayload) {
  const id = /^lakehouse:([^:]+)/.exec(String(source.id || ''))?.[1] ?? source.id;
  return id ? resolveItemAccessByOid(session, id, 'lakehouse') : null;
}

/** One line of a prompt: a folder can have any name. */
const promptName = (name: string) => name.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').slice(0, 128);

/**
 * The sources, with the Delta tables of each lakehouse that a query without the
 * Scale role can name. A source whose tables cannot be listed stays as it is:
 * its query then says why.
 */
export async function withTableNames(sources: DataAgentSource[], session: SessionPayload | null): Promise<DataAgentSource[]> {
  if (!session || !sources.some((s) => s.type === 'lakehouse') || !(await denyWithoutScaleRole(session, ''))) return sources;
  return Promise.all(sources.map(async (s) => {
    if (s.type !== 'lakehouse') return s;
    try {
      const access = await openLakehouse(s, session);
      const list = access && await someDeltaTables(access.item);
      if (!list || 'error' in list) return s;
      return { ...s, deltaTables: `${list.names.map(promptName).join(', ') || 'none'}${list.more ? ', and others that are not listed here' : ''}` };
    } catch {
      return s;
    }
  }));
}

/**
 * SQL of a lakehouse source: any with the Scale role, else over the files of
 * lakehouses that the caller can open. A table name means a Delta table of the source.
 */
async function runLakehouseSql(source: DataAgentSource, sql: string, session: SessionPayload | null): Promise<QueryResult | { gate: string }> {
  const reason = 'A query of a data agent runs with Loom\'s identity, so without the Scale role it reads only a lakehouse that you can open.';
  if (!session) return { gate: `${reason} Sign in to ask the agent.` };
  if (!(await denyWithoutScaleRole(session, reason))) {
    const db = source.name && /^[A-Za-z0-9_]+$/.test(source.name) ? source.name : 'master';
    return synapseExecute(serverlessTarget(db), sql);
  }
  const access = await openLakehouse(source, session);
  if (!access) return { gate: `${reason} Loom found no lakehouse that you can open behind this source.` };
  const read = await readTablesFromFiles(sql, access.item);
  if ('error' in read) return { gate: read.error };
  const { itemSqlSurface, runOverWorkspaceLakehouses } = await import('@/app/api/items/synapse-serverless-sql-pool/_lib/reader-run');
  const run = await runOverWorkspaceLakehouses(read.sql, access.item, session, itemSqlSurface('this data agent', 'Someone with the Scale role'), 60_000);
  return 'refused' in run ? { gate: run.refused.error } : run.result;
}

// ── per-source execution ─────────────────────────────────────────────────────

/**
 * Execute one source's generated query read-only against its Azure-native
 * backend. Returns rows+count, or an honest gate. Never throws for an
 * unreachable backend — the gate carries the reason.
 */
export async function executeSourceQuery(source: DataAgentSource, query: string, ctx?: SourceExecContext): Promise<SourceExecution> {
  if (!query || !query.trim()) return { executed: false, gate: 'No query was produced for this source.' };

  const session = ctx?.session ?? requestSession();
  try {
    switch (source.type) {
      case 'warehouse': {
        assertReadonlySql(query);
        await admitPoolSql(session);
        const res = await synapseExecute(dedicatedTarget(), capSql(query));
        return { executed: true, columns: res.columns, rows: res.rows.slice(0, MAX_ROWS), rowCount: res.rowCount, truncated: res.rowCount > MAX_ROWS };
      }
      case 'lakehouse': {
        // Azure-native lakehouse query path = Synapse serverless SQL over the
        // delta tables. The source name is treated as the serverless database;
        // if the generated query is Spark-SQL-only it may error → honest gate.
        assertReadonlySql(query);
        // Models often write ";WITH".
        const res = await runLakehouseSql(source, capSql(query.replace(/^[\s;]+/, '')), session);
        if ('gate' in res) return { executed: false, gate: res.gate };
        return { executed: true, columns: res.columns, rows: res.rows.slice(0, MAX_ROWS), rowCount: res.rowCount, truncated: res.rowCount > MAX_ROWS };
      }
      case 'metric-view': {
        // A governed metric view is queried with SQL over the Azure-native
        // warehouse (Synapse dedicated) exactly like a warehouse source — the
        // model GROUP BYs governed dimensions + selects governed measures (its
        // grounding carries those definitions). Real rows, read-only, capped.
        assertReadonlySql(query);
        await admitPoolSql(session);
        const res = await synapseExecute(dedicatedTarget(), capSql(query));
        return { executed: true, columns: res.columns, rows: res.rows.slice(0, MAX_ROWS), rowCount: res.rowCount, truncated: res.rowCount > MAX_ROWS };
      }
      case 'kql': {
        const gate = kustoConfigGate();
        if (gate) {
          return { executed: false, gate: `ADX not configured: set ${gate.missing}. Cluster: ${clusterUri()}.` };
        }
        assertReadonlyKql(query);
        const db = source.name && /^[A-Za-z0-9_-]+$/.test(source.name) ? source.name : defaultDatabase();
        // #5614g: no workspace context here, so neither a workspace database nor the shared
        // platform default (the fallback above) is queried.
        const refusedDb = contextlessDatabaseRefusal(db);
        if (refusedDb) return { executed: false, gate: refusedDb };
        const res = await kustoExecute(db, capKql(query));
        return { executed: true, columns: res.columns, rows: res.rows.slice(0, MAX_ROWS), rowCount: res.rowCount, truncated: res.truncated };
      }
      case 'semantic-model': {
        // Azure-native DAX execution (no Power BI / Fabric): the Loom-native
        // default translates the EVALUATE query to SQL over the backing Synapse
        // serverless warehouse; the opt-in alternative
        // (LOOM_SEMANTIC_BACKEND=analysis-services) runs it over the AAS XMLA
        // endpoint. Both are owner-scoped (evalDax resolves the model via the
        // caller's oid), so we need the tenant context threaded from
        // chatGrounded. Absent ⇒ honest gate. Every failure surfaces evalDax's
        // TabularError message (which itself names the exact env var / backend).
        const tenantId = ctx?.tenantId;
        if (!tenantId) {
          return {
            executed: false,
            gate:
              'Semantic-model (DAX) live execution needs the signed-in owner context, which this run did not ' +
              'provide. Use the model editor’s "Prep for AI" tab to author + Run-to-verify Verified Answers, ' +
              'or route this question through the data-agent chat where the owner context is available.',
          };
        }
        const modelId = semanticModelIdFromSource(source);
        try {
          const res = await evalDax(modelId, query, tenantId);
          const columns = res.columns;
          const rows = res.rows.map((r) => columns.map((c) => (r as Record<string, unknown>)[c] ?? null));
          return {
            executed: true,
            columns,
            rows: rows.slice(0, MAX_ROWS),
            rowCount: res.rows.length,
            truncated: res.rows.length > MAX_ROWS,
            note: `DAX evaluated on the ${res.backend} tabular backend (Azure-native, no Power BI/Fabric).`,
          };
        } catch (e: unknown) {
          if (e instanceof TabularError) {
            return { executed: false, gate: `Semantic-model DAX not executed (${e.backend}): ${e.message}` };
          }
          return { executed: false, gate: `Semantic-model DAX not executed: ${(e as Error)?.message || String(e)}` };
        }
      }
      case 'ai-search': {
        const gate = searchConfigGate();
        if (gate) return { executed: false, gate: `AI Search not configured: set ${gate.missing}.` };
        const named = source.name || (source.tables ? source.tables.split(',')[0].trim() : '');
        if (!named) return { executed: false, gate: 'No AI Search index name on this source.' };
        // Resolved name, internal indexes and the approved list, before any
        // search or embedding call.
        const check = await checkSearchIndex({ name: named, via: 'data-agent', userOid: ctx?.tenantId });
        if (!check.ok) {
          const skipped = check.code === 'index_not_approved' || check.code === 'approval_unavailable';
          return { executed: false, gate: check.message, ...(skipped ? { notice: check.message } : {}) };
        }
        const index = check.index;

        // Honor the typed per-source retrieval options (queryKind / top /
        // citations — see DataAgentAiSearchConfig). Every mode maps 1:1 onto
        // the real data-plane request; a mode the index can't serve returns an
        // honest gate naming the missing index feature, never a silent fallback.
        const cfg = source.aiSearch || {};
        const kind = cfg.queryKind || 'keyword';
        const top = Math.min(Math.max(Math.floor(cfg.top ?? MAX_ROWS) || MAX_ROWS, 1), 50);
        const req: SearchRequest = { search: query, top };

        if (kind === 'semantic' || kind === 'vector' || kind === 'hybrid') {
          // These modes depend on index capabilities — the definition read above.
          const def = check.definition;
          if (kind === 'semantic') {
            const configs = semanticConfigNames(def);
            if (!configs.length) {
              return { executed: false, gate: `Index "${index}" has no semantic configuration — add one in the AI Search index editor (Semantic ranking tab) to use semantic retrieval, or switch this source to keyword.` };
            }
            req.queryType = 'semantic';
            req.semanticConfiguration = configs[0];
            req.captions = 'extractive';
            req.answers = 'extractive|count-3';
          } else {
            const vectorFields = (Array.isArray(def.fields) ? def.fields : [])
              .filter((f: any) => isVectorFieldType(f?.type || '') && f?.dimensions)
              .map((f: any) => f.name)
              .filter(Boolean);
            if (!vectorFields.length) {
              return { executed: false, gate: `Index "${index}" has no vector fields — add a vector field + vectorizer in the AI Search index editor to use ${kind} retrieval, or switch this source to keyword.` };
            }
            // kind:'text' = integrated vectorization (the service embeds the
            // query with the index's vectorizer). An index without a vectorizer
            // errors on the wire → surfaced as the honest gate in catch below.
            req.vectorQueries = [{ kind: 'text', text: query, fields: vectorFields.join(','), k: top }];
            if (kind === 'vector') { req.pureVector = true; req.search = undefined; }
          }
        }

        const resp = await searchDocuments(index, req);
        const docs: any[] = Array.isArray(resp?.value) ? resp.value : [];
        // Build a stable column set (skip @search.* internals except score +
        // semantic reranker score when present).
        const cols: string[] = [];
        for (const d of docs) for (const k of Object.keys(d)) {
          if (k.startsWith('@search.') && k !== '@search.score' && k !== '@search.rerankerScore') continue;
          if (!cols.includes(k)) cols.push(k);
        }
        const scoreCols = ['@search.score', ...(kind === 'semantic' ? ['@search.rerankerScore'] : [])];
        const ordered = [...scoreCols, ...cols.filter((c) => !scoreCols.includes(c))].slice(0, 8);
        const withCite = !!cfg.citations;
        const columns = withCite ? ['cite', ...ordered] : ordered;
        const rows = docs.map((d, i) => {
          const vals = ordered.map((c) => {
            const v = d[c];
            return typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : v;
          });
          return withCite ? [`[${i + 1}]`, ...vals] : vals;
        });
        return {
          executed: true, columns, rows, rowCount: docs.length, truncated: docs.length >= top,
          ...(withCite ? { note: 'Cite these documents inline as [1], [2], … (matching the cite column) for every claim grounded on them.' } : {}),
        };
      }
      case 'microsoft-graph': {
        const scope = source.graph as GraphGroundingScope | undefined;
        if (!scope?.kind) {
          return { executed: false, gate: 'No Microsoft 365 scope configured on this source — pick SharePoint site / OneDrive drive / Mailbox in the agent Build tab.' };
        }
        if (scope.kind === 'site' && !(scope.site || '').trim()) {
          return { executed: false, gate: 'The SharePoint scope needs a site id or URL — set it on this source in the Build tab.' };
        }
        if (scope.kind === 'drive' && !(scope.driveId || '').trim()) {
          return { executed: false, gate: 'The drive scope needs a Graph drive id — set it on this source in the Build tab.' };
        }
        if (scope.kind === 'mail' && !(scope.mailbox || '').trim()) {
          return { executed: false, gate: 'The mailbox scope needs a user UPN — set it on this source in the Build tab.' };
        }
        try {
          const res = await graphGroundingSearch(scope, query, MAX_ROWS);
          return { executed: true, columns: res.columns, rows: res.rows, rowCount: res.count, truncated: res.count >= MAX_ROWS };
        } catch (e: any) {
          if (e instanceof GraphSearchAccessError) {
            // Honest consent gate — names the exact Graph app role(s) missing.
            return { executed: false, gate: e.message };
          }
          throw e;
        }
      }
      case 'agent': {
        // Compose-back (DBX-2): route the sub-question to a hosted Loom App
        // (Agent/FastAPI template) via its /invoke endpoint. The question goes
        // only to an app in this deployment's own Container Apps environment,
        // and a redirect is not followed.
        const invokeUrl = resolveAgentInvokeUrl(source.agent?.url);
        if (!invokeUrl) {
          return { executed: false, gate: `No hosted agent is bound to source "${source.name}" — deploy an Agent app (Loom App Runtime) and re-add it. The agent must run in this deployment's own Container Apps environment.` };
        }
        const res = await fetchWithTimeout(invokeUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ input: query }),
          cache: 'no-store',
          redirect: 'manual',
        }, 60_000);
        const text = await res.text();
        if (!res.ok) {
          return { executed: false, gate: `Hosted agent "${source.name}" returned HTTP ${res.status}. Check the app is deployed and its /invoke endpoint is healthy.` };
        }
        let output = text;
        let steps: unknown[] = [];
        try {
          const j: any = JSON.parse(text);
          if (j && typeof j === 'object') {
            output = typeof j.output === 'string' ? j.output : JSON.stringify(j);
            if (Array.isArray(j.steps)) steps = j.steps;
          }
        } catch { /* non-JSON agent → use raw text as the answer */ }
        return {
          executed: true,
          columns: ['agent_answer'],
          rows: [[output.length > 4000 ? output.slice(0, 4000) + '…' : output]],
          rowCount: 1,
          note: steps.length
            ? `The hosted agent ran ${steps.length} tool step(s) to produce this answer; treat it as an authoritative sub-answer and integrate it into your response.`
            : 'Treat the hosted agent\'s answer as an authoritative sub-answer and integrate it into your response.',
        };
      }
      case 'ontology': {
        // WS-6 (BTB-1) — ground THROUGH the Weave ontology graph: resolve the
        // object type to its bound sources (lakehouse / KQL / semantic measure)
        // and return typed OBJECT INSTANCES the model reasons over — not raw
        // tables. `source.id` = ontology item id; `source.tables` names the
        // object type (first token). Owner-scoped via ctx.tenantId.
        const tenantId = ctx?.tenantId;
        if (!tenantId) {
          return { executed: false, gate: 'Ontology grounding needs the signed-in owner context (route this through the data-agent chat).' };
        }
        const objectType = (source.tables ? source.tables.split(',')[0].trim() : '') || query.trim();
        if (!objectType) {
          return { executed: false, gate: 'No object type is selected for this ontology source — set it in the source Tables field.' };
        }
        const outcome = await resolveOntologyObjectForGrounding(source.id, objectType, tenantId, MAX_ROWS);
        if ('gate' in outcome) return { executed: false, gate: outcome.gate };
        return {
          executed: true,
          columns: outcome.columns,
          rows: outcome.rows.slice(0, MAX_ROWS),
          rowCount: outcome.rowCount,
          truncated: outcome.rowCount > MAX_ROWS,
          note: `Grounded through the Weave ontology: "${objectType}" resolved to ${outcome.rowCount} typed instance(s) from ${outcome.sources.filter((s) => s.resolved).length} bound source(s).`,
        };
      }
      default:
        return {
          executed: false,
          gate: `Live execution for source type "${source.type}" is not wired; the query is shown but not run.`,
        };
    }
  } catch (e: any) {
    return { executed: false, gate: `Query did not run against ${source.name || source.type}: ${e?.message || String(e)}` };
  }
}

/** Compact a SourceExecution's rows into a short text block for re-prompting. */
export function executionToText(source: string, exec: SourceExecution): string {
  if (!exec.executed) return `Source "${source}": NOT executed — ${exec.gate}`;
  const cols = exec.columns?.join(' | ') ?? '';
  const sample = (exec.rows ?? [])
    .slice(0, 10)
    .map((r) => (Array.isArray(r) ? r.map((c) => (c == null ? '' : String(c))).join(' | ') : String(r)))
    .join('\n');
  const note = exec.note ? `\n${exec.note}` : '';
  return `Source "${source}" returned ${exec.rowCount} row(s)${exec.truncated ? ' (truncated)' : ''}:\n${cols}\n${sample}${note}`;
}
