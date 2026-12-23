'use client';

import { clientFetch } from '@/lib/client-fetch';
import { CopilotBuilderPane } from '@/lib/components/shared/copilot-builder-pane';
/**
 * Graph + Vector editors — Cosmos Gremlin, Cypher, GQL, and Vector store.
 *
 * Real wiring:
 *  - Cosmos Gremlin: real query via /api/items/cosmos-gremlin-graph/[id]/query
 *    (gremlin npm + AAD or account-key auth). Surfaces 503 deferred messages
 *    when runtime not configured.
 *  - Cypher / GQL: KQL backends (ADX `make-graph` + `graph-match` for Cypher
 *    semantics) are dispatched via the existing /api/items/kql-database/[id]/query
 *    route, so no new BFF endpoints required here.
 *  - Vector store: backend picker (AI Search / Cosmos NoSQL / Cosmos vCore /
 *    pgvector) + create-index form. THREE backends have live create + kNN +
 *    upload data planes (real backend, no mock, per no-vaporware.md):
 *      • ai-search    → foundry-client (AI Search vector + optional BM25 hybrid).
 *                       Gate: LOOM_AI_SEARCH_SERVICE + 'Search Index Data
 *                       Contributor' RBAC on the search service (ai-search.bicep).
 *      • pgvector     → pgvector-client (PostgreSQL `vector` extension: CREATE
 *                       INDEX … USING hnsw; ORDER BY embedding <op> $1::vector).
 *                       Gate: LOOM_PGVECTOR_HOST + LOOM_POSTGRES_AAD_USER.
 *      • cosmos-vcore → cosmos-vcore-vector-client (Cosmos DB for MongoDB vCore
 *                       `cosmosSearch` index + $search kNN aggregation).
 *                       Gate: LOOM_COSMOS_VCORE_CONNECTION_STRING.
 *    Each returns a 503 honest gate (env var named) only when its connection
 *    isn't wired. cosmos-nosql (DiskANN) is the one config-only backend and
 *    surfaces an honest gate.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Caption1, Subtitle2, Badge, Button, Input, Label, Spinner, Switch,
  Tab, TabList, Textarea, Dropdown, Option, Field, Divider, InfoLabel, Tooltip,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  MessageBar, MessageBarBody, MessageBarTitle,
  makeStyles, shorthands, tokens,
} from '@fluentui/react-components';
import {
  Play20Regular, Add20Regular, Search20Regular, ArrowClockwise20Regular,
  Save20Regular, DocumentSearch24Regular, Database24Regular,
  ArrowSync20Regular,
} from '@fluentui/react-icons';
import { ItemEditorChrome } from './item-editor-chrome';
import { EmptyState } from '@/lib/components/empty-state';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import { MonacoTextarea } from '@/lib/components/editor/monaco-textarea';
import type { RibbonTab } from '@/lib/components/ribbon';
import { useRegisterRibbonCommands } from '@/lib/components/shared/ribbon-commands';
import { ForceDirectedGraph, extractGraph } from '@/lib/components/graph/force-directed-graph';
import { cypherToKql, TranslationError } from '@/lib/azure/cypher-kql-translator';
import { useSharedEditorStyles } from './shared-styles';
// C19 — shared load-lifecycle + data-loss guard (see use-item-doc-state.tsx).
import { canPersistItemState, ItemLoadErrorBar, SAVE_REFUSED_UNLOADED, type ItemLoadStatus } from './use-item-doc-state';
import { EditorResultsSplit } from './components/editor-results-split';
import { useInEditorResultsSplit, SPLIT_FILL_STYLE } from '@/lib/components/editor/editor-split-context';

const useLocalStyles = makeStyles({
  editor: {
    width: '100%', minHeight: '160px',
    fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase300, padding: tokens.spacingHorizontalM,
    border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground3, color: tokens.colorNeutralForeground1,
    resize: 'vertical',
  },
  treePad: { padding: tokens.spacingHorizontalM, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  field: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  // Vector store surfaces
  toolbar: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', flexWrap: 'wrap' },
  searchRow: { display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'flex-end', flexWrap: 'wrap' },
  fullField: { flex: 1, minWidth: '220px' },
  kField: { width: '96px' },
  sectionHeader: {
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS,
    marginTop: tokens.spacingVerticalS,
  },
  jsonView: {
    fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200,
    maxHeight: '320px', overflow: 'auto', margin: 0,
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word',
    backgroundColor: tokens.colorNeutralBackground3,
    color: tokens.colorNeutralForeground1,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    ...shorthands.border('1px', 'solid', tokens.colorNeutralStroke2),
  },
  emptyState: {
    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    gap: tokens.spacingVerticalS, textAlign: 'center',
    ...shorthands.padding(tokens.spacingVerticalXXXL, tokens.spacingHorizontalL),
    color: tokens.colorNeutralForeground3,
  },
  emptyIcon: { color: tokens.colorNeutralForeground4 },
  scoreCell: { fontVariantNumeric: 'tabular-nums', fontFamily: tokens.fontFamilyMonospace },
  monoCell: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, overflowWrap: 'anywhere', wordBreak: 'break-word', minWidth: 0 },
});

function useStyles() {
  const shared = useSharedEditorStyles();
  const local = useLocalStyles();
  return useMemo(() => ({ ...shared, ...local }), [shared, local]);
}

const SAMPLE_GREMLIN = `// Find vertices labeled "person", their friends, and the company they work for.
g.V().hasLabel('person')
  .out('knows').hasLabel('person')
  .out('worksAt').hasLabel('company')
  .path().by('name').by(label).by('name')
  .limit(10)`;

const SAMPLE_CYPHER = `// Cypher dialect — translated to KQL graph operators on ADX.
// Find all 2-hop paths between two persons.
let edges = print src='a', dst='b', kind='knows';
edges
| make-graph src --> dst with_node_id=name
| graph-match (p1)-[k:knows]->(p2)
  where p1.name == 'Alice'
  project p1.name, p2.name, k`;

const SAMPLE_GQL = `// GQL (ISO/IEC 39075:2024) — pattern-matching against the same graph backend.
MATCH (p1:Person {name:'Alice'})-[:KNOWS]->(p2:Person)
RETURN p2.name AS friend, p2.title AS title
LIMIT 25`;

function ResultsPreview({ result }: { result: any }) {
  const s = useStyles();
  // U6 — flex-fill the raw-result view inside an EditorResultsSplit pane.
  const inSplit = useInEditorResultsSplit();
  if (!result) return null;
  if (result.deferred) {
    return (
      <MessageBar intent="warning">
        <MessageBarBody>
          <MessageBarTitle>Runtime deferred</MessageBarTitle>
          {result.error}
        </MessageBarBody>
      </MessageBar>
    );
  }
  if (!result.ok) {
    return (
      <MessageBar intent="error">
        <MessageBarBody><MessageBarTitle>Query failed</MessageBarTitle>{result.reason || result.error || 'Unknown error'}</MessageBarBody>
      </MessageBar>
    );
  }
  return (
    <pre style={{ fontSize: tokens.fontSizeBase200, maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', background: tokens.colorNeutralBackground3, padding: tokens.spacingVerticalS, borderRadius: tokens.borderRadiusMedium, ...(inSplit ? SPLIT_FILL_STYLE : undefined) }}>
      {JSON.stringify(result, null, 2)}
    </pre>
  );
}

// ============================================================
// Cosmos Gremlin
// ============================================================
const QUICK_EDGES = `// List the first 25 edges with both endpoints' labels and the edge label.
g.E().limit(25).project('from', 'edge', 'to')
  .by(outV().label())
  .by(label())
  .by(inV().label())`;
const QUICK_VERTICES = `// List the first 25 vertices with their label + name (if present).
g.V().limit(25).project('label', 'name', 'id')
  .by(label())
  .by(coalesce(values('name'), constant('')))
  .by(id())`;

export function CosmosGremlinGraphEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  // v3.28 Phase 4.5: endpoint is read-only — it reflects the server-side
  // env binding. Letting users type a fake endpoint into a textbox that
  // does nothing is vaporware per `no-vaporware.md`.
  const endpoint = process.env.NEXT_PUBLIC_LOOM_COSMOS_GREMLIN_ENDPOINT || '';
  const [query, setQuery] = useState<string>(SAMPLE_GREMLIN);
  const [result, setResult] = useState<any>(null);
  const [loading, setLoading] = useState(false);

  const runGremlin = useCallback(async (gremlin: string) => {
    setLoading(true); setResult(null);
    try {
      const r = await clientFetch(`/api/items/cosmos-gremlin-graph/${id}/query`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: gremlin }),
      });
      setResult(await r.json());
    } catch (e: any) { setResult({ ok: false, error: e?.message || String(e) }); }
    finally { setLoading(false); }
  }, [id]);

  const run = useCallback(() => runGremlin(query), [query, runGremlin]);
  // v3.27: wire Edges / Vertices ribbon buttons — used to emit nothing.
  // They now load the matching quick query into the editor + execute it.
  const showVertices = useCallback(() => { setQuery(QUICK_VERTICES); runGremlin(QUICK_VERTICES); }, [runGremlin]);
  const showEdges = useCallback(() => { setQuery(QUICK_EDGES); runGremlin(QUICK_EDGES); }, [runGremlin]);

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Query', actions: [
        { label: loading ? 'Running…' : 'Run', onClick: loading ? undefined : run, disabled: loading },
        { label: 'Edges', onClick: loading ? undefined : showEdges, disabled: loading },
        { label: 'Vertices', onClick: loading ? undefined : showVertices, disabled: loading },
      ]},
    ]},
  ], [loading, run, showEdges, showVertices]);
  useRegisterRibbonCommands(ribbon, item.slug);

  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} commandSearch splitKeyPrefix={item.slug}
      leftPanel={
        <div className={s.treePad}>
          <div className={s.field}><Label>Gremlin endpoint (server-bound)</Label>
            <Input value={endpoint || '— not configured —'} readOnly placeholder="wss://<acct>.gremlin.cosmos.azure.com:443/" />
            <Caption1>Configured via <code>LOOM_COSMOS_GREMLIN_ENDPOINT</code>. Editing here is not honored by the BFF.</Caption1>
          </div>
          <Caption1 style={{ marginTop: tokens.spacingVerticalS }}>Use the buttons below to quick-load <code>g.V()</code> / <code>g.E()</code> previews.</Caption1>
          <div style={{ display: 'flex', gap: tokens.spacingHorizontalXS, marginTop: tokens.spacingVerticalS }}>
            <Tooltip relationship="label" content="Quick-load g.V() — preview the first 25 vertices (nodes) and render them on the graph">
              <Button size="small" onClick={showVertices} disabled={loading}>Vertices</Button>
            </Tooltip>
            <Tooltip relationship="label" content="Quick-load g.E() — preview the first 25 edges (relationships) and render them on the graph">
              <Button size="small" onClick={showEdges} disabled={loading}>Edges</Button>
            </Tooltip>
          </div>
        </div>
      }
      main={
        <div className={s.pad}>
          <MessageBar intent="info">
            <MessageBarBody>
              <MessageBarTitle>Cosmos Gremlin runtime</MessageBarTitle>
              Real traversal execution gated on <code>LOOM_COSMOS_GREMLIN_ENDPOINT</code> + <code>gremlin</code> npm
              package. When not configured the BFF returns 503 with a deferred-reason payload (rendered here).
              When the response contains vertices + edges the force-directed view renders below the raw JSON.
            </MessageBarBody>
          </MessageBar>
          {/* U6 — query↔results divider (shared EditorResultsSplit). */}
          <EditorResultsSplit
            editorKey="graph.gremlin"
            active={loading || !!result}
            query={
              <>
                <MonacoTextarea value={query} onChange={setQuery} language="javascript" height={200} minHeight={160} sizingKey="graph.gremlin-query" ariaLabel="Gremlin query" />
                <div style={{ display: 'flex', gap: tokens.spacingHorizontalS }}>
                  <Button appearance="primary" icon={<Play20Regular />} disabled={loading} onClick={run}>Run</Button>
                  <Button appearance="secondary" disabled={loading} onClick={showVertices}>Quick: Vertices</Button>
                  <Button appearance="secondary" disabled={loading} onClick={showEdges}>Quick: Edges</Button>
                </div>
              </>
            }
            results={
              <>
                <GremlinViz result={result} />
                <ResultsPreview result={result} />
              </>
            }
          />
        </div>
      }
    />
  );
}

// ============================================================
// GremlinViz — renders the force-directed graph when the result has
// recognizable vertices/edges; quietly hides when there's nothing useful
// to visualize.
// ============================================================
function GremlinViz({ result }: { result: any }) {
  const graph = useMemo(() => {
    if (!result || !result.ok) return null;
    const g = extractGraph(result);
    if (g.nodes.length === 0) return null;
    return g;
  }, [result]);
  if (!graph) return null;
  return (
    <div>
      <Caption1 style={{ marginBottom: tokens.spacingVerticalXS }}>Force-directed graph view ({graph.nodes.length} nodes, {graph.edges.length} edges)</Caption1>
      <ForceDirectedGraph nodes={graph.nodes} edges={graph.edges} />
    </div>
  );
}

// ============================================================
// Cypher (KQL graph backend)
// ============================================================
export function CypherGraphEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [query, setQuery] = useState<string>(SAMPLE_CYPHER);
  const [mode, setMode] = useState<'cypher' | 'kql'>('cypher');
  const [translated, setTranslated] = useState<string>('');
  const [translateErr, setTranslateErr] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [sourceTable, setSourceTable] = useState('GraphSnapshot');

  const run = useCallback(async () => {
    setLoading(true); setResult(null); setTranslateErr(null); setTranslated('');
    try {
      let kqlBody = query;
      if (mode === 'cypher') {
        try {
          kqlBody = cypherToKql(query, sourceTable);
          setTranslated(kqlBody);
        } catch (e) {
          const tErr = e instanceof TranslationError ? e : new TranslationError(String(e));
          setTranslateErr(`${tErr.message}${tErr.hint ? ` — ${tErr.hint}` : ''}`);
          setLoading(false);
          return;
        }
      }
      const r = await clientFetch(`/api/items/kql-database/${id}/query`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kql: kqlBody }),
      });
      setResult(await r.json());
    } catch (e: any) { setResult({ ok: false, error: e?.message || String(e) }); }
    finally { setLoading(false); }
  }, [id, query, mode, sourceTable]);

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Query', actions: [
        { label: loading ? 'Running…' : 'Run', onClick: loading ? undefined : run, disabled: loading },
        { label: `Mode: ${mode === 'cypher' ? 'Cypher' : 'KQL'}`, onClick: () => setMode(mode === 'cypher' ? 'kql' : 'cypher') },
      ]},
    ]},
  ], [loading, run, mode]);
  useRegisterRibbonCommands(ribbon, item.slug);

  const cypherGraph = useMemo(() => {
    if (!result || !result.ok) return null;
    const g = extractGraph(result);
    if (g.nodes.length === 0) return null;
    return g;
  }, [result]);

  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} commandSearch splitKeyPrefix={item.slug}
      leftPanel={<div className={s.treePad}>
        <Caption1>Cypher → KQL bridge. Backed by ADX <code>make-graph</code> + <code>graph-match</code>.</Caption1>
        <div className={s.field} style={{ marginTop: tokens.spacingVerticalS }}>
          <Label>Source table</Label>
          <Input value={sourceTable} onChange={(_: unknown, d: any) => setSourceTable(d.value)} placeholder="GraphSnapshot" />
          <Caption1>The ADX table that holds the graph snapshot (output of <code>make-graph</code>).</Caption1>
        </div>
      </div>}
      main={
        <div className={s.pad}>
          <MessageBar intent="info">
            <MessageBarBody>
              <MessageBarTitle>openCypher on ADX</MessageBarTitle>
              Type Cypher; the translator emits KQL <code>graph-match</code> and runs it against{' '}
              <code>{sourceTable}</code>. Switch <em>Mode</em> in the ribbon to write raw KQL.
            </MessageBarBody>
          </MessageBar>
          {/* U6 — query↔results divider (shared EditorResultsSplit). */}
          <EditorResultsSplit
            editorKey="graph.cypher-kql"
            active={loading || !!result}
            query={
              <>
                <MonacoTextarea value={query} onChange={setQuery} language={mode === 'cypher' ? 'sql' : 'kql'} height={180} minHeight={140} sizingKey="graph.cypher-kql-query" ariaLabel="Cypher / KQL editor" />
                {translateErr && (
                  <MessageBar intent="error">
                    <MessageBarBody>
                      <MessageBarTitle>Cypher → KQL translation failed</MessageBarTitle>
                      {translateErr} — switch to Mode: KQL and write the query by hand, or simplify the pattern.
                    </MessageBarBody>
                  </MessageBar>
                )}
                {translated && (
                  <div>
                    <Caption1>Translated KQL:</Caption1>
                    <pre style={{ fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase200, backgroundColor: tokens.colorNeutralBackground2, padding: tokens.spacingVerticalS, borderRadius: tokens.borderRadiusMedium, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%' }}>{translated}</pre>
                  </div>
                )}
                <Button appearance="primary" icon={<Play20Regular />} disabled={loading} onClick={run}>Run</Button>
              </>
            }
            results={
              <>
                {cypherGraph && (
                  <div>
                    <Caption1 style={{ marginBottom: tokens.spacingVerticalXS }}>Force-directed graph view ({cypherGraph.nodes.length} nodes, {cypherGraph.edges.length} edges)</Caption1>
                    <ForceDirectedGraph nodes={cypherGraph.nodes} edges={cypherGraph.edges} />
                  </div>
                )}
                <ResultsPreview result={result} />
              </>
            }
          />
        </div>
      }
    />
  );
}

// ============================================================
// GQL
// ============================================================
type GqlBackend = 'adx-graph' | 'fabric-graph' | 'cosmos-gremlin-translate' | 'persist-only';

export function GqlGraphEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  // Wave-B merge #5: cypher-graph folds into gql-graph. A `lang` toggle lets
  // this editor accept either ISO GQL (default, unchanged behavior) or
  // openCypher. In openCypher mode it reuses the SAME cypherToKql translator
  // CypherGraphEditor uses (against `sourceTable`) and POSTs the emitted KQL to
  // the kql-database query route — exactly as CypherGraphEditor does — so both
  // languages ultimately target ADX make-graph/graph-match. CypherGraphEditor
  // stays registered so already-created cypher-graph instances keep opening.
  const [lang, setLang] = useState<'gql' | 'cypher'>('gql');
  const [query, setQuery] = useState<string>(SAMPLE_GQL);
  const [backend, setBackend] = useState<GqlBackend>('adx-graph');
  const [sourceTable, setSourceTable] = useState('GraphSnapshot');
  const [translated, setTranslated] = useState<string>('');
  const [translateErr, setTranslateErr] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);
  const [loading, setLoading] = useState(false);

  // After a Copilot Apply/Restore, load the saved graph-query draft into the
  // editor so the user can Run it against the real ADX cluster.
  const loadCopilotGraphDraft = useCallback(async () => {
    try {
      const r = await clientFetch(`/api/items/gql-graph/${encodeURIComponent(id)}/assist?action=doc`);
      const j = await r.json().catch(() => ({}));
      const draft = typeof j?.doc?.query === 'string' ? j.doc.query : '';
      if (draft) setQuery(draft);
    } catch { /* best-effort: the draft is already saved server-side */ }
  }, [id]);

  // Toggle the editor language; swap to the matching sample so the editor is
  // never left holding the other dialect's syntax. Only replaces the buffer
  // when it still holds the *other* dialect's untouched sample (so user edits
  // are preserved when toggling back and forth).
  const toggleLang = useCallback(() => {
    setLang((prev) => {
      const next = prev === 'gql' ? 'cypher' : 'gql';
      setQuery((q) => {
        if (next === 'cypher' && q === SAMPLE_GQL) return SAMPLE_CYPHER;
        if (next === 'gql' && q === SAMPLE_CYPHER) return SAMPLE_GQL;
        return q;
      });
      setTranslated(''); setTranslateErr(null);
      return next;
    });
  }, []);

  // v3.27: F-vaporware fix — Run button now actually does something.
  // For Fabric Graph backend we POST to the Fabric Graph executeQuery
  // route (501 deferred until LOOM_FABRIC_GRAPH_WORKSPACE wires the
  // workspace). For Cosmos-Gremlin-translate we dispatch a best-effort
  // Cypher-style query through the cosmos-gremlin-graph route. For
  // persist-only we honestly save the query to item state without
  // pretending to execute it.
  const run = useCallback(async () => {
    setLoading(true); setResult(null); setTranslateErr(null); setTranslated('');
    try {
      // openCypher on the Azure-native ADX backend: translate to KQL graph
      // operators (reusing CypherGraphEditor's translator) then run via the
      // kql-database query route, which executeQuery's the self-contained
      // make-graph/graph-match pipeline the translator emits.
      if (lang === 'cypher' && backend === 'adx-graph') {
        let kqlBody: string;
        try {
          kqlBody = cypherToKql(query, sourceTable);
          setTranslated(kqlBody);
        } catch (e) {
          const tErr = e instanceof TranslationError ? e : new TranslationError(String(e));
          setTranslateErr(`${tErr.message}${tErr.hint ? ` — ${tErr.hint}` : ''}`);
          setLoading(false);
          return;
        }
        const r = await clientFetch(`/api/items/kql-database/${id}/query`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kql: kqlBody }),
        });
        setResult(await r.json());
      } else if (backend === 'adx-graph') {
        // Azure-native default — runs make-graph + graph-match on ADX (no Fabric).
        const r = await clientFetch(`/api/items/gql-graph/${id}/query`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query, backend: 'adx', mode: 'kql-graph' }),
        });
        setResult(await r.json());
      } else if (backend === 'fabric-graph') {
        const r = await clientFetch(`/api/items/gql-graph/${id}/query`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query, backend: 'fabric' }),
        });
        setResult(await r.json());
      } else if (backend === 'cosmos-gremlin-translate') {
        const r = await clientFetch(`/api/items/cosmos-gremlin-graph/${id}/query`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query, lang: 'gql' }),
        });
        setResult(await r.json());
      } else {
        const r = await clientFetch(`/api/cosmos-items/gql-graph/${encodeURIComponent(id)}`, {
          method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: { query, backend } }),
        });
        const j = await r.json();
        // #3878 — the cosmos-items PATCH answers the resource BARE, so `j.ok`
        // was undefined and a successful persist rendered as the raw document
        // in the result pane instead of the "persisted" confirmation.
        setResult(
          r.ok && j?.ok !== false
            ? { ok: true, persisted: true, message: 'Query persisted to item state. No backend dispatched (backend=persist-only).' }
            : { ok: false, error: j?.error || `HTTP ${r.status}` },
        );
      }
    } catch (e: any) { setResult({ ok: false, error: e?.message || String(e) }); }
    finally { setLoading(false); }
  }, [backend, id, query, lang, sourceTable]);

  const gqlGraph = useMemo(() => {
    if (!result || !result.ok) return null;
    const g = extractGraph(result);
    if (g.nodes.length === 0) return null;
    return g;
  }, [result]);

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Query', actions: [
        { label: loading ? 'Running…' : backend === 'persist-only' ? 'Save query' : 'Run', onClick: loading ? undefined : run, disabled: loading },
        { label: `Language: ${lang === 'cypher' ? 'openCypher' : 'GQL'}`, onClick: toggleLang },
      ]},
    ]},
  ], [loading, run, backend, lang, toggleLang]);
  useRegisterRibbonCommands(ribbon, item.slug);

  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} commandSearch splitKeyPrefix={item.slug}
      leftPanel={
        <div className={s.treePad}>
          <Caption1>ISO GQL / openCypher. Pick a language and backend below.</Caption1>
          <div className={s.field} style={{ marginTop: tokens.spacingVerticalS }}>
            <InfoLabel info="Authoring language for your graph query. GQL is the ISO standard graph query language and openCypher is Neo4j-style Cypher; either way Loom translates it to ADX KQL graph operators (make-graph / graph-match) to run.">Language</InfoLabel>
            <Dropdown
              aria-label="Language"
              value={lang === 'cypher' ? 'openCypher → KQL (ADX make-graph)' : 'ISO GQL (39075:2024)'}
              selectedOptions={[lang]}
              onOptionSelect={(_, d) => { const v = d.optionValue as 'gql' | 'cypher'; if (v && v !== lang) toggleLang(); }}
            >
              <Option value="gql">ISO GQL (39075:2024)</Option>
              <Option value="cypher">openCypher → KQL (ADX make-graph)</Option>
            </Dropdown>
            <Caption1>
              {lang === 'cypher'
                ? <>openCypher translates to ADX <code>graph-match</code> against the source table, then runs via the KQL query route — same engine as GQL.</>
                : <>GQL runs natively on the selected backend (ADX <code>make-graph</code> by default).</>}
            </Caption1>
          </div>
          {lang === 'cypher' && (
            <div className={s.field} style={{ marginTop: tokens.spacingVerticalS }}>
              <InfoLabel info="The ADX table holding your edges/nodes that make-graph builds the graph from — it's the input snapshot graph-match traverses.">Source table</InfoLabel>
              <Input value={sourceTable} onChange={(_: unknown, d: any) => setSourceTable(d.value)} placeholder="GraphSnapshot" />
              <Caption1>The ADX table that holds the graph snapshot (input to <code>make-graph</code>).</Caption1>
            </div>
          )}
          <div className={s.field} style={{ marginTop: tokens.spacingVerticalS }}>
            <InfoLabel info="Engine that executes the query. adx-graph = Azure Data Explorer make-graph/graph-match, the Azure-native default (no Fabric). Cosmos Gremlin best-effort translates, persist-only just saves, and Fabric Graph is opt-in and gated on a bound workspace.">Backend</InfoLabel>
            <Dropdown
              aria-label="Backend"
              value={{ 'adx-graph': 'Azure Data Explorer (KQL graph — default, no Fabric)', 'cosmos-gremlin-translate': 'Cosmos Gremlin (best-effort translate)', 'persist-only': 'Persist-only (no dispatch)', 'fabric-graph': 'Fabric Graph REST (opt-in — gated on workspace)' }[backend]}
              selectedOptions={[backend]}
              onOptionSelect={(_, d) => setBackend(d.optionValue as GqlBackend)}
            >
              <Option value="adx-graph">Azure Data Explorer (KQL graph — default, no Fabric)</Option>
              <Option value="cosmos-gremlin-translate">Cosmos Gremlin (best-effort translate)</Option>
              <Option value="persist-only">Persist-only (no dispatch)</Option>
              <Option value="fabric-graph">Fabric Graph REST (opt-in — gated on workspace)</Option>
            </Dropdown>
            {lang === 'cypher' && backend !== 'adx-graph' && (
              <Caption1>openCypher translation is wired for the <strong>Azure Data Explorer</strong> backend. Switch to GQL or ADX to run.</Caption1>
            )}
          </div>
        </div>
      }
      main={
        <div className={s.pad}>
          {lang === 'cypher' ? (
            <MessageBar intent="info">
              <MessageBarBody>
                <MessageBarTitle>openCypher on ADX</MessageBarTitle>
                Type Cypher; the translator emits KQL <code>graph-match</code> against{' '}
                <code>{sourceTable}</code> and runs it on Azure Data Explorer. Switch{' '}
                <em>Language</em> to GQL in the ribbon (or left panel) to write ISO GQL instead.
              </MessageBarBody>
            </MessageBar>
          ) : (
            <MessageBar intent={backend === 'persist-only' ? 'warning' : 'info'}>
              <MessageBarBody>
                <MessageBarTitle>
                  {backend === 'adx-graph' && 'GQL on Azure Data Explorer'}
                  {backend === 'fabric-graph' && 'Fabric Graph REST'}
                  {backend === 'cosmos-gremlin-translate' && 'Cosmos Gremlin best-effort'}
                  {backend === 'persist-only' && 'Persist-only mode'}
                </MessageBarTitle>
                {backend === 'adx-graph' && (
                  <>ISO GQL runs natively on the Kusto graph engine via <code>make-graph</code> + <code>graph-match</code> — the same Azure-native backend openCypher targets. No Microsoft Fabric required.</>
                )}
                {backend === 'fabric-graph' && (
                  <>Fabric Graph <code>executeQuery</code> endpoint is preview. Run dispatches to <code>/api/items/gql-graph/[id]/query</code> — returns 501 with a documented gate when <code>LOOM_FABRIC_GRAPH_WORKSPACE</code> isn't bound.</>
                )}
                {backend === 'cosmos-gremlin-translate' && (
                  <>The Cosmos Gremlin route accepts <code>lang: 'gql'</code> for best-effort pattern translation. Complex GQL paths may fall back to Gremlin equivalents or return a translation-failed error.</>
                )}
                {backend === 'persist-only' && (
                  <>Run saves the query to item state and does <strong>not</strong> dispatch — this is the honest no-backend mode. Switch the backend dropdown to actually execute.</>
                )}
              </MessageBarBody>
            </MessageBar>
          )}
          {/* U6 — query↔results divider (shared EditorResultsSplit). */}
          <EditorResultsSplit
            editorKey="graph.gql"
            active={loading || !!result}
            query={
              <>
                <MonacoTextarea value={query} onChange={setQuery} language="sql" height={200} minHeight={160} sizingKey="graph.gql-query" ariaLabel={lang === 'cypher' ? 'openCypher editor' : 'GQL editor'} />
                {translateErr && (
                  <MessageBar intent="error">
                    <MessageBarBody>
                      <MessageBarTitle>Cypher → KQL translation failed</MessageBarTitle>
                      {translateErr} — switch Language to GQL and write the query by hand, or simplify the pattern.
                    </MessageBarBody>
                  </MessageBar>
                )}
                {translated && (
                  <div>
                    <Caption1>Translated KQL:</Caption1>
                    <pre style={{ fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase200, backgroundColor: tokens.colorNeutralBackground2, padding: tokens.spacingVerticalS, borderRadius: tokens.borderRadiusMedium, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%' }}>{translated}</pre>
                  </div>
                )}
                <Button appearance="primary" icon={<Play20Regular />} disabled={loading} onClick={run}>
                  {loading ? 'Running…' : backend === 'persist-only' ? 'Save query' : 'Run'}
                </Button>
              </>
            }
            results={
              <>
                {result?.translated && (
                  <div>
                    <Caption1>Translated Gremlin:</Caption1>
                    <pre style={{ fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase200, backgroundColor: tokens.colorNeutralBackground2, padding: tokens.spacingVerticalS, borderRadius: tokens.borderRadiusMedium, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%' }}>{result.translated}</pre>
                  </div>
                )}
                {gqlGraph && (
                  <div>
                    <Caption1 style={{ marginBottom: tokens.spacingVerticalXS }}>Force-directed graph view ({gqlGraph.nodes.length} nodes, {gqlGraph.edges.length} edges)</Caption1>
                    <ForceDirectedGraph nodes={gqlGraph.nodes} edges={gqlGraph.edges} />
                  </div>
                )}
                <ResultsPreview result={result} />
              </>
            }
          />

          {id !== 'new' && (
            <>
              <Divider />
              <Subtitle2>Copilot</Subtitle2>
              <CopilotBuilderPane
                endpoint={`/api/items/gql-graph/${id}/assist`}
                title="Copilot — author the graph query in natural language"
                intro="Describe the traversal and Copilot proposes an ADX graph query (make-graph / graph-match / openCypher) grounded on this graph's source edge table. Review, then Apply to save a reversible draft that loads into the editor above and runs on the real Azure Data Explorer cluster. Azure-native — no Microsoft Fabric required."
                fieldLabel="Describe the graph query"
                fieldHint="Plain English. Copilot grounds the query on the real source edge table and waits for your approval before saving."
                placeholder={'e.g. "Find all accounts within two hops of a flagged account and project their names and risk scores."'}
                onApplied={loadCopilotGraphDraft}
              />
            </>
          )}
        </div>
      }
    />
  );
}

// ============================================================
// Vector store
// ============================================================
// v3.27: added `cosmos-nosql` — the Microsoft-recommended native vector
// backend on Cosmos DB for NoSQL (DiskANN with VectorEmbeddingPolicy +
// vector index in the indexingPolicy).
type VectorBackend = 'cosmos-nosql' | 'cosmos-vcore' | 'ai-search' | 'pgvector';

const VECTOR_BACKEND_DESCRIPTIONS: Record<VectorBackend, string> = {
  'cosmos-nosql': 'Cosmos DB for NoSQL — DiskANN vector index (recommended for new workloads)',
  'cosmos-vcore': 'Cosmos vCore (Mongo vector index)',
  'ai-search': 'Azure AI Search (vector profile)',
  pgvector: 'PostgreSQL pgvector',
};

// AI Search, pgvector and Cosmos vCore all have live create / upload / kNN data
// planes (real backends; see the file header). cosmos-nosql (DiskANN) is the one
// config-only backend and surfaces an honest gate.
const AI_SEARCH_BACKEND: VectorBackend = 'ai-search';
/** Backends with a live data plane in this build (everything except cosmos-nosql). */
const LIVE_BACKENDS: ReadonlySet<VectorBackend> = new Set(['ai-search', 'pgvector', 'cosmos-vcore']);

/**
 * Renders live k-NN search hits as a sortable results table when the rows share a
 * tabular shape, falling back to formatted JSON for arbitrary payloads. The raw
 * backend response is always available via the "Raw JSON" toggle.
 */
function VectorSearchResults({ result }: { result: any }) {
  const s = useStyles();
  // U6 — flex-fill the hits grid inside an EditorResultsSplit results pane.
  const inSplit = useInEditorResultsSplit();
  const rows: any[] = Array.isArray(result.result?.value)
    ? result.result.value
    : Array.isArray(result.result) ? result.result : [];
  const [sortKey, setSortKey] = useState<string>('@search.score');
  const [sortDesc, setSortDesc] = useState(true);
  const [showRaw, setShowRaw] = useState(false);

  // Derive the column set (cap scalar columns; collapse vector/object fields).
  const columns = useMemo(() => {
    const seen = new Set<string>();
    for (const row of rows.slice(0, 25)) {
      for (const key of Object.keys(row || {})) {
        const v = (row as any)[key];
        if (Array.isArray(v) || (v && typeof v === 'object')) continue;
        seen.add(key);
      }
    }
    const all = Array.from(seen);
    // Score columns first, then id-ish, then the rest.
    return all.sort((a, b) => {
      const rank = (k: string) => (k.startsWith('@search') ? 0 : /id|key/i.test(k) ? 1 : 2);
      return rank(a) - rank(b) || a.localeCompare(b);
    }).slice(0, 8);
  }, [rows]);

  const sorted = useMemo(() => {
    if (!sortKey) return rows;
    return [...rows].sort((a, b) => {
      const av = a?.[sortKey], bv = b?.[sortKey];
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = typeof av === 'number' && typeof bv === 'number'
        ? av - bv : String(av).localeCompare(String(bv));
      return sortDesc ? -cmp : cmp;
    });
  }, [rows, sortKey, sortDesc]);

  const toggleSort = (key: string) => {
    if (key === sortKey) setSortDesc((d) => !d);
    else { setSortKey(key); setSortDesc(true); }
  };

  const isScore = (k: string) => k === '@search.score' || k === '@search.rerankerScore';

  return (
    <>
      <div className={s.toolbar}>
        <Caption1>{result.count ?? rows.length} result(s)</Caption1>
        {result.result?.['@search.coverage'] != null && (
          <Badge appearance="tint" color="informative">coverage {result.result['@search.coverage']}%</Badge>
        )}
        <Button size="small" appearance="subtle" onClick={() => setShowRaw((v) => !v)}>
          {showRaw ? 'Table view' : 'Raw JSON'}
        </Button>
      </div>
      {showRaw || columns.length === 0 ? (
        <pre className={s.jsonView} style={inSplit ? SPLIT_FILL_STYLE : undefined}>{JSON.stringify(result.result?.value || result.result, null, 2)}</pre>
      ) : (
        <div className={s.tableWrap} style={inSplit ? SPLIT_FILL_STYLE : undefined}>
          <Table aria-label="Vector search results" size="small">
            <TableHeader>
              <TableRow>
                {columns.map((c) => (
                  <TableHeaderCell
                    key={c}
                    onClick={() => toggleSort(c)}
                    sortDirection={sortKey === c ? (sortDesc ? 'descending' : 'ascending') : undefined}
                    style={{ cursor: 'pointer' }}
                  >
                    {c.replace('@search.', '')}
                  </TableHeaderCell>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {sorted.map((row, i) => (
                <TableRow key={row?.id ?? row?.key ?? i}>
                  {columns.map((c) => {
                    const v = row?.[c];
                    const display = isScore(c) && typeof v === 'number' ? v.toFixed(4) : String(v ?? '');
                    return (
                      <TableCell key={c} className={isScore(c) ? s.scoreCell : undefined}>
                        {isScore(c) && typeof v === 'number'
                          ? <Badge appearance="tint" color="brand">{display}</Badge>
                          : display}
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}

export function VectorStoreEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [tab, setTab] = useState<'schema' | 'documents' | 'sync' | 'search'>('schema');
  const [backend, setBackend] = useState<VectorBackend>('ai-search');
  const [indexName, setIndexName] = useState<string>('docs-vec');
  const [dim, setDim] = useState<number>(1536);
  const [metric, setMetric] = useState<'cosine' | 'euclidean' | 'dotProduct'>('cosine');
  const [algorithm, setAlgorithm] = useState<'hnsw' | 'exhaustiveKnn'>('hnsw');
  // Guided embedding-dimension picker — common model output sizes; "Custom…"
  // reveals a number input for anything else (replaces the freeform number box).
  const DIM_PRESETS: Array<{ v: number; label: string }> = [
    { v: 384, label: '384 — MiniLM-L6' },
    { v: 768, label: '768 — MPNet / all-mpnet' },
    { v: 1024, label: '1024 — text-embedding-3-large (1024)' },
    { v: 1536, label: '1536 — text-embedding-3-small / ada-002' },
    { v: 3072, label: '3072 — text-embedding-3-large' },
  ];
  const [customDim, setCustomDim] = useState(false);
  const dimIsPreset = DIM_PRESETS.some((p) => p.v === dim);
  const dimCustomMode = customDim || !dimIsPreset;
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  // Live index schema (from AI Search) + action results.
  const [liveIndex, setLiveIndex] = useState<any>(null);
  const [schemaMsg, setSchemaMsg] = useState<any>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createResult, setCreateResult] = useState<any>(null);

  // Documents tab.
  const [docsText, setDocsText] = useState<string>('[\n  { "id": "1", "content": "hello world", "embedding": [] }\n]');
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState<any>(null);

  // Search tab.
  const [searchVec, setSearchVec] = useState<string>('');
  const [searchText, setSearchText] = useState<string>('');
  const [k, setK] = useState<number>(5);
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<any>(null);
  // Hybrid + rerank controls (WS-2.2). Rerank is ON by default (the precision
  // stage over the recall-oriented k-NN); semantic asks AI Search for its L2
  // reranker score (ai-search only).
  const [rerank, setRerank] = useState<boolean>(true);
  const [semantic, setSemantic] = useState<boolean>(false);

  // Delta sync tab (WS-2.2) — bind the index to a source lakehouse/UC Delta
  // table and incrementally auto-index it (Databricks Vector Search parity).
  const [deltaUri, setDeltaUri] = useState<string>('');
  const [keyColumn, setKeyColumn] = useState<string>('');
  const [contentColumnsText, setContentColumnsText] = useState<string>('');
  const [maxRows, setMaxRows] = useState<number>(5000);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<any>(null);
  const [syncStatus, setSyncStatus] = useState<any>(null);
  const [syncStatusLoading, setSyncStatusLoading] = useState(false);

  // ai-search, pgvector and cosmos-vcore all have live data planes; cosmos-nosql
  // is the one config-only backend (honest gate).
  const backendLive = LIVE_BACKENDS.has(backend);
  // The server's reason when this user may not run vector actions. The mount-time
  // schema read below is what learns it.
  const [adminOnly, setAdminOnly] = useState<string | null>(null);

  // Load persisted spec.
  //
  // C19 data-loss class: this read used to be `catch { /* ignore */ }` with an
  // `r.status === 404` early-return, so a 500/403/network failure left the
  // DEFAULT spec on screen and `persistSpec()` then PATCHed those defaults over
  // the user's real index configuration. `specLoad` makes the failure explicit
  // and gates the save. A genuine 404 stays persistable (nothing to destroy).
  const [specLoad, setSpecLoad] = useState<ItemLoadStatus>(!id || id === 'new' ? 'new' : 'loading');
  const specLoadRef = useRef<ItemLoadStatus>(!id || id === 'new' ? 'new' : 'loading');
  const setSpecLoadStatus = useCallback((st: ItemLoadStatus) => { specLoadRef.current = st; setSpecLoad(st); }, []);
  const [specLoadError, setSpecLoadError] = useState<string | null>(null);
  const [specLoadTick, setSpecLoadTick] = useState(0);
  useEffect(() => {
    if (!id || id === 'new') { setSpecLoadStatus('new'); return; }
    let cancelled = false;
    setSpecLoadStatus('loading'); setSpecLoadError(null);
    (async () => {
      try {
        const r = await clientFetch(`/api/cosmos-items/${encodeURIComponent('vector-store')}/${encodeURIComponent(id)}`);
        if (cancelled) return;
        // A real 404 means the record genuinely has no stored spec — read
        // SUCCEEDED, nothing to overwrite.
        if (r.status === 404) { setSpecLoadStatus('absent'); return; }
        const j = await r.json().catch(() => null);
        if (cancelled) return;
        if (!r.ok || j?.ok === false) {
          setSpecLoadError(
            (typeof j?.error === 'string' && j.error)
              ? `${j.error} (HTTP ${r.status})`
              : `The saved index configuration could not be read (HTTP ${r.status}).`,
          );
          setSpecLoadStatus('error');
          return;
        }
        // #3878 — the cosmos-items GET answers the item DOC bare, so `j.ok` was
        // always undefined and a saved vector-store spec read as 'absent': the
        // editor showed defaults over a real stored configuration.
        const doc = (j && typeof j === 'object' && 'item' in j ? (j as any).item : j) as any;
        if (doc?.state) {
          const st = doc.state;
          if (st.backend) setBackend(st.backend);
          if (st.indexName) setIndexName(st.indexName);
          if (typeof st.dim === 'number') setDim(st.dim);
          if (st.metric) setMetric(st.metric);
          if (st.algorithm) setAlgorithm(st.algorithm);
          setSavedAt(doc.updatedAt || null);
          setSpecLoadStatus('loaded');
        } else {
          // Read succeeded, record carries no spec yet.
          setSpecLoadStatus('absent');
        }
      } catch (e: any) {
        if (cancelled) return;
        setSpecLoadError(`The saved index configuration could not be read: ${e?.message || String(e)}`);
        setSpecLoadStatus('error');
      }
    })();
    return () => { cancelled = true; };
  }, [id, specLoadTick, setSpecLoadStatus]);

  const canPersistSpec = canPersistItemState(specLoad);

  const persistSpec = useCallback(async () => {
    // C19 DATA-LOSS GUARD — refuse to write the on-screen defaults over a spec
    // we never managed to read. Checked against the ref so a stale closure
    // cannot let it through.
    if (!canPersistItemState(specLoadRef.current)) {
      return { ok: false, error: SAVE_REFUSED_UNLOADED };
    }
    setSaving(true);
    try { window.dispatchEvent(new CustomEvent('loom:item-saving')); } catch {}
    try {
      const isNew = !id || id === 'new';
      const r = isNew
        ? await clientFetch(`/api/items/vector-store`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceId: 'default', displayName: indexName, state: { backend, indexName, dim, metric, algorithm } }),
          })
        : await clientFetch(`/api/cosmos-items/${encodeURIComponent('vector-store')}/${encodeURIComponent(id)}`, {
            method: 'PATCH', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ state: { backend, indexName, dim, metric, algorithm } }),
          });
      const j = await r.json();
      // #3878 — this call has TWO envelopes: the create path POSTs
      // `/api/items/vector-store` (wraps as `{ok, item}`) and the update path
      // PATCHes `/api/cosmos-items/<type>/<id>` (answers the resource BARE).
      // `j?.ok` was therefore true only on create; on every update it was
      // undefined, so the editor stayed dirty and fired no `loom:item-saved`
      // over a write that had landed.
      const ok = r.ok && j?.ok !== false;
      if (ok) {
        const saved = (j && typeof j === 'object' && 'item' in j ? (j as any).item : j) as any;
        setDirty(false);
        setSavedAt(saved?.updatedAt || new Date().toISOString());
        try { window.dispatchEvent(new CustomEvent('loom:item-saved', { detail: { label: indexName } })); } catch {}
        return { ok: true, item: saved };
      }
      return { ok: false, error: j?.error || `HTTP ${r.status}` };
    } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
    finally { setSaving(false); }
  }, [id, backend, indexName, dim, metric, algorithm]);

  // Load the live index schema for whichever backend is selected.
  const loadSchema = useCallback(async () => {
    if (!backendLive || !indexName) return;
    setSchemaMsg(null); setLiveIndex(null); setSchemaLoading(true);
    try {
      const r = await clientFetch(`/api/items/vector-store/${encodeURIComponent(id || 'new')}/index?name=${encodeURIComponent(indexName)}&backend=${encodeURIComponent(backend)}`);
      const j = await r.json();
      if (j.code === 'admin_only') { setAdminOnly(j.reason || j.error); return; }
      if (!j.ok) { setSchemaMsg(j); return; }
      setLiveIndex(j.exists ? j.index : null);
      if (!j.exists) setSchemaMsg({ ok: true, info: `Index "${indexName}" not created yet — click Create index.` });
    } catch (e: any) { setSchemaMsg({ ok: false, error: e?.message || String(e) }); }
    finally { setSchemaLoading(false); }
  }, [backendLive, indexName, id, backend]);

  useEffect(() => { if (backendLive) loadSchema(); }, [backendLive, loadSchema]);

  // Create / update the real vector index on the selected backend.
  const createIndex = useCallback(async () => {
    await persistSpec();
    if (!backendLive) { setCreateResult({ ok: false, deferred: true, error: `The "${backend}" backend is config-only in this build. The spec was persisted to Cosmos; switch to ai-search, cosmos-vcore, or pgvector to create a live index.` }); return; }
    setCreating(true); setCreateResult(null);
    try {
      const r = await clientFetch(`/api/items/vector-store/${encodeURIComponent(id || 'new')}/index`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ indexName, dim, metric, algorithm, backend }),
      });
      const j = await r.json();
      setCreateResult(j);
      if (j.ok) await loadSchema();
    } catch (e: any) { setCreateResult({ ok: false, error: e?.message || String(e) }); }
    finally { setCreating(false); }
  }, [persistSpec, backendLive, backend, id, indexName, dim, metric, algorithm, loadSchema]);

  const uploadDocs = useCallback(async () => {
    setUploading(true); setUploadResult(null);
    try {
      let documents: any;
      try { documents = JSON.parse(docsText); } catch (e: any) { setUploadResult({ ok: false, error: `Invalid JSON: ${e?.message || e}` }); return; }
      if (!Array.isArray(documents)) documents = [documents];
      const r = await clientFetch(`/api/items/vector-store/${encodeURIComponent(id || 'new')}/index`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ indexName, documents, backend }),
      });
      setUploadResult(await r.json());
    } catch (e: any) { setUploadResult({ ok: false, error: e?.message || String(e) }); }
    finally { setUploading(false); }
  }, [docsText, indexName, id, backend]);

  const runSearch = useCallback(async () => {
    setSearching(true); setSearchResult(null);
    try {
      const payload: any = { indexName, k, metric, text: searchText || undefined, backend, rerank, semantic };
      if (searchVec.trim()) {
        try { payload.vector = JSON.parse(searchVec); }
        catch { setSearchResult({ ok: false, error: 'Query vector must be a JSON number array, e.g. [0.1, 0.2, …]' }); return; }
      } else if (searchText.trim()) {
        // Text-only: the route embeds queryText with Azure OpenAI to form the k-NN vector.
        payload.queryText = searchText;
      } else {
        setSearchResult({ ok: false, error: 'Enter a query vector or query text.' }); return;
      }
      const r = await clientFetch(`/api/items/vector-store/${encodeURIComponent(id || 'new')}/search`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setSearchResult(await r.json());
    } catch (e: any) { setSearchResult({ ok: false, error: e?.message || String(e) }); }
    finally { setSearching(false); }
  }, [searchVec, searchText, k, indexName, id, metric, backend, rerank, semantic]);

  // Load the persisted Delta-sync binding + last-sync status.
  const loadSyncStatus = useCallback(async () => {
    if (!id || id === 'new' || !indexName) return;
    setSyncStatusLoading(true);
    try {
      const r = await clientFetch(`/api/items/vector-store/${encodeURIComponent(id)}/sync?name=${encodeURIComponent(indexName)}`);
      const j = await r.json();
      if (j.ok) {
        setSyncStatus(j.status);
        if (j.status?.bound) {
          setDeltaUri((cur) => cur || j.status.deltaUri || '');
          setKeyColumn((cur) => cur || j.status.keyColumn || '');
          setContentColumnsText((cur) => cur || (j.status.contentColumns || []).join(', '));
        }
      }
    } catch { /* ignore */ }
    finally { setSyncStatusLoading(false); }
  }, [id, indexName]);

  // Trigger an incremental Delta→index sync.
  const runSync = useCallback(async () => {
    setSyncing(true); setSyncResult(null);
    try {
      await persistSpec();
      const contentColumns = contentColumnsText.split(',').map((c) => c.trim()).filter(Boolean);
      const r = await clientFetch(`/api/items/vector-store/${encodeURIComponent(id || 'new')}/sync`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ indexName, deltaUri, keyColumn, contentColumns, maxRows, backend }),
      });
      const j = await r.json();
      setSyncResult(j);
      if (j.ok) await loadSyncStatus();
    } catch (e: any) { setSyncResult({ ok: false, error: e?.message || String(e) }); }
    finally { setSyncing(false); }
  }, [persistSpec, id, indexName, deltaUri, keyColumn, contentColumnsText, maxRows, backend, loadSyncStatus]);

  useEffect(() => { if (tab === 'sync') loadSyncStatus(); }, [tab, loadSyncStatus]);

  // Ctrl+S persists the spec.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (!saving && canPersistSpec) persistSpec(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saving, canPersistSpec, persistSpec]);

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Index', actions: [
        { label: saving ? 'Saving…' : 'Save spec', icon: <Save20Regular />, onClick: (saving || !canPersistSpec) ? undefined : () => persistSpec(), disabled: saving || !canPersistSpec },
        { label: creating ? 'Creating…' : 'Create index', icon: <Add20Regular />, onClick: (creating || adminOnly) ? undefined : createIndex, disabled: creating || !!adminOnly },
        { label: 'Reload schema', icon: <ArrowClockwise20Regular />, onClick: adminOnly ? undefined : loadSchema, disabled: !backendLive || !!adminOnly },
      ]},
      { label: 'Test', actions: [
        { label: 'Documents', icon: <Add20Regular />, onClick: adminOnly ? undefined : () => setTab('documents'), disabled: !!adminOnly },
        { label: 'Delta sync', icon: <ArrowSync20Regular />, onClick: adminOnly ? undefined : () => setTab('sync'), disabled: !!adminOnly },
        { label: 'Vector search', icon: <Search20Regular />, onClick: adminOnly ? undefined : () => setTab('search'), disabled: !!adminOnly },
      ]},
    ]},
  ], [saving, canPersistSpec, persistSpec, creating, createIndex, loadSchema, backendLive, adminOnly]);
  useRegisterRibbonCommands(ribbon, item.slug);

  const vectorField = useMemo(() => {
    const f = (liveIndex?.fields || []).find((x: any) => x.type?.includes('Collection(Edm.Single)'));
    return f?.name || 'embedding';
  }, [liveIndex]);

  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} commandSearch splitKeyPrefix={item.slug}
      leftPanel={
        <div className={s.treePad}>
          {/* C19 — an unreadable spec must never look like a fresh default one,
              and Save is blocked until it loads (persistSpec refuses too). */}
          <ItemLoadErrorBar
            load={{ status: specLoad, error: specLoadError, retry: () => setSpecLoadTick((n) => n + 1) }}
            subject="vector index spec"
          />
          <div className={s.sectionHeader}>
            <Database24Regular className={s.emptyIcon} />
            <Subtitle2>Index spec</Subtitle2>
          </div>
          <Field label={<InfoLabel info="The Azure-native service that stores and searches the embedding vectors. AI Search (default) gives hybrid BM25 + vector; Cosmos NoSQL/vCore and pgvector are alternatives.">Backend</InfoLabel>}>
            <Dropdown
              value={VECTOR_BACKEND_DESCRIPTIONS[backend]}
              selectedOptions={[backend]}
              onOptionSelect={(_, d) => { if (d.optionValue) { setBackend(d.optionValue as VectorBackend); setDirty(true); } }}
            >
              {(['ai-search', 'cosmos-nosql', 'cosmos-vcore', 'pgvector'] as VectorBackend[]).map(b => (
                <Option key={b} value={b} text={VECTOR_BACKEND_DESCRIPTIONS[b]}>{VECTOR_BACKEND_DESCRIPTIONS[b]}</Option>
              ))}
            </Dropdown>
          </Field>
          <Field label={<InfoLabel info="Name of the search index / collection that will hold your vectors. Lowercase letters, digits and dashes.">Index name</InfoLabel>}>
            <Input value={indexName} onChange={(_: unknown, d: any) => { setIndexName(d.value); setDirty(true); }} />
          </Field>
          <Field label={<InfoLabel info="Length of each embedding vector — must match your embedding model's output. Pick the model you embed with; choose Custom… for any other size.">Dimensions</InfoLabel>}>
            <Dropdown
              value={dimCustomMode ? 'Custom…' : (DIM_PRESETS.find((p) => p.v === dim)?.label || String(dim))}
              selectedOptions={dimCustomMode ? ['custom'] : [String(dim)]}
              onOptionSelect={(_, d) => {
                if (d.optionValue === 'custom') { setCustomDim(true); }
                else if (d.optionValue) { setCustomDim(false); setDim(Number(d.optionValue)); setDirty(true); }
              }}
            >
              {DIM_PRESETS.map((p) => <Option key={p.v} value={String(p.v)} text={p.label}>{p.label}</Option>)}
              <Option value="custom" text="Custom…">Custom…</Option>
            </Dropdown>
            {dimCustomMode && (
              <Input type="number" value={String(dim)} placeholder="e.g. 512"
                onChange={(_: unknown, d: any) => { setDim(Number(d.value || '0')); setDirty(true); }}
                style={{ marginTop: tokens.spacingVerticalXS }} />
            )}
          </Field>
          <Field label={<InfoLabel info="How vector similarity is scored. cosine = angle (best for normalized embeddings, the default); dotProduct = inner product (fastest, needs normalized vectors); euclidean = L2 distance.">Metric</InfoLabel>}>
            <Dropdown
              value={metric}
              selectedOptions={[metric]}
              onOptionSelect={(_, d) => { if (d.optionValue) { setMetric(d.optionValue as any); setDirty(true); } }}
            >
              <Option value="cosine">cosine</Option>
              <Option value="euclidean">euclidean</Option>
              <Option value="dotProduct">dotProduct</Option>
            </Dropdown>
          </Field>
          <Field label={<InfoLabel info="Vector search algorithm. HNSW = approximate nearest-neighbor, fast at scale (the default). Exhaustive kNN = brute-force exact search, best for small corpora or recall validation.">Algorithm</InfoLabel>}>
            <Dropdown
              value={algorithm === 'exhaustiveKnn' ? 'Exhaustive kNN (exact)' : 'HNSW (approximate, fast)'}
              selectedOptions={[algorithm]}
              onOptionSelect={(_, d) => { if (d.optionValue) { setAlgorithm(d.optionValue as 'hnsw' | 'exhaustiveKnn'); setDirty(true); } }}
            >
              <Option value="hnsw" text="HNSW (approximate, fast)">HNSW (approximate, fast)</Option>
              <Option value="exhaustiveKnn" text="Exhaustive kNN (exact)">Exhaustive kNN (exact)</Option>
            </Dropdown>
          </Field>
          <Divider />
          {dirty
            ? <Badge appearance="outline" color="warning">Unsaved spec</Badge>
            : savedAt
              ? <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>Saved {new Date(savedAt).toLocaleTimeString()}</Caption1>
              : <Badge appearance="tint" color="informative">New spec</Badge>}
        </div>
      }
      main={adminOnly ? (
        <div className={s.pad}>
          <EmptyState
            icon={<Database24Regular />}
            title="Tenant admin access required"
            body={adminOnly}
            primaryAction={canPersistSpec ? { label: saving ? 'Saving…' : 'Save spec', onClick: () => { void persistSpec(); } } : undefined}
          />
        </div>
      ) : (
        <>
          <div style={{ padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalL} 0`, borderBottom: `1px solid ${tokens.colorNeutralStroke2}` }}>
            <TabList selectedValue={tab} onTabSelect={(_: unknown, d: any) => setTab(d.value)}>
              <Tab value="schema">Index schema</Tab>
              <Tab value="documents">Add documents</Tab>
              <Tab value="sync">Delta sync</Tab>
              <Tab value="search">Vector search</Tab>
            </TabList>
          </div>
          <div className={s.pad}>
            {backend === 'cosmos-nosql' && (
              <MessageBar intent="warning">
                <MessageBarBody>
                  <MessageBarTitle>Cosmos DB for NoSQL (DiskANN) — config-only in this build</MessageBarTitle>
                  The spec persists to Cosmos, but a DiskANN vector policy on a Cosmos NoSQL container isn't wired here.
                  Switch the backend to <code>ai-search</code>, <code>cosmos-vcore</code>, or <code>pgvector</code> for a live create + k-NN index.
                </MessageBarBody>
              </MessageBar>
            )}
            {backend === 'pgvector' && (
              <MessageBar intent="info">
                <MessageBarBody>
                  <MessageBarTitle>PostgreSQL pgvector — live backend</MessageBarTitle>
                  Create runs <code>CREATE EXTENSION vector</code> + <code>CREATE INDEX … USING hnsw</code>; search runs a real k-NN
                  (<code>ORDER BY embedding &lt;op&gt; $1::vector LIMIT k</code>). Requires <code>LOOM_PGVECTOR_HOST</code> +{' '}
                  <code>LOOM_POSTGRES_AAD_USER</code>, and the server must allow-list the <code>vector</code> extension. When unset,
                  the action returns an honest gate below.
                </MessageBarBody>
              </MessageBar>
            )}
            {backend === 'cosmos-vcore' && (
              <MessageBar intent="info">
                <MessageBarBody>
                  <MessageBarTitle>Cosmos DB for MongoDB vCore — live backend</MessageBarTitle>
                  Create builds a <code>cosmosSearch</code> vector index; search runs the <code>$search</code> k-NN aggregation.
                  Requires <code>LOOM_COSMOS_VCORE_CONNECTION_STRING</code>. When unset, the action returns an honest gate below.
                </MessageBarBody>
              </MessageBar>
            )}

            {tab === 'schema' && (
              <>
                <div className={s.toolbar}>
                  <Button appearance="primary" icon={creating ? <Spinner size="tiny" /> : <Add20Regular />} onClick={createIndex} disabled={creating || saving}>
                    {creating ? 'Creating…' : 'Create / update index'}
                  </Button>
                  <Button icon={<Save20Regular />} onClick={() => persistSpec()} disabled={saving || !canPersistSpec}>{saving ? 'Saving…' : 'Save spec'}</Button>
                  <Button icon={<ArrowClockwise20Regular />} onClick={loadSchema} disabled={!backendLive || schemaLoading}>Reload schema</Button>
                </div>
                {createResult && (
                  <MessageBar intent={createResult.ok ? 'success' : createResult.deferred ? 'warning' : 'error'}>
                    <MessageBarBody>
                      <MessageBarTitle>{createResult.ok ? `Index "${indexName}" created` : createResult.deferred ? 'Backend not provisioned' : 'Create failed'}</MessageBarTitle>
                      {createResult.error || (createResult.ok ? `${createResult.index?.fields?.length || 0} fields, ${dim}-dim ${metric} vector field.` : '')}
                      {createResult.hint && <><br />{createResult.hint}</>}
                    </MessageBarBody>
                  </MessageBar>
                )}
                {schemaMsg && !schemaMsg.ok && (
                  <MessageBar intent={schemaMsg.deferred ? 'warning' : 'error'}>
                    <MessageBarBody>{schemaMsg.error}{schemaMsg.hint && <><br />{schemaMsg.hint}</>}</MessageBarBody>
                  </MessageBar>
                )}
                {schemaMsg?.info && <MessageBar intent="info"><MessageBarBody>{schemaMsg.info}</MessageBarBody></MessageBar>}
                {schemaLoading && <Spinner size="small" label="Loading live index schema…" labelPosition="after" />}
                {!schemaLoading && !liveIndex && backendLive && !schemaMsg && (
                  <div className={s.emptyState}>
                    <Database24Regular className={s.emptyIcon} fontSize={40} />
                    <Subtitle2>No live index yet</Subtitle2>
                    <Caption1>Set the index name, dimensions, and metric on the left, then choose <strong>Create / update index</strong> to provision it on the selected backend (<strong>{VECTOR_BACKEND_DESCRIPTIONS[backend]}</strong>).</Caption1>
                  </div>
                )}
                {liveIndex && (
                  <>
                    <div className={s.sectionHeader}>
                      <Database24Regular className={s.emptyIcon} />
                      <Subtitle2>Live index fields — {liveIndex.name}</Subtitle2>
                      <Badge appearance="tint" color="success">{(liveIndex.fields || []).length} fields</Badge>
                    </div>
                    <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
                      <Table aria-label="Index fields" size="small">
                        <TableHeader><TableRow>
                          <TableHeaderCell>Field</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell>
                          <TableHeaderCell>Key</TableHeaderCell><TableHeaderCell>Dimensions</TableHeaderCell>
                        </TableRow></TableHeader>
                        <TableBody>
                          {(liveIndex.fields || []).map((f: any) => (
                            <TableRow key={f.name}>
                              <TableCell><strong>{f.name}</strong></TableCell>
                              <TableCell className={s.monoCell}>{f.type}</TableCell>
                              <TableCell>{f.key ? <Badge appearance="tint" color="brand">key</Badge> : ''}</TableCell>
                              <TableCell className={s.scoreCell}>{f.dimensions || ''}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </>
                )}
              </>
            )}

            {tab === 'documents' && (
              <>
                <div className={s.sectionHeader}>
                  <Add20Regular className={s.emptyIcon} />
                  <Subtitle2>Add documents (mergeOrUpload)</Subtitle2>
                </div>
                <Caption1>Paste a JSON array of documents. Each must carry the index key (<code>id</code>) and the vector field (<code>{vectorField}</code>: number[{dim}]).</Caption1>
                {/* rel-T107 — PARITY JSON VIEW (allowed). This is a DOCUMENT DATA PAYLOAD, not
                    an item-config blob: a JSON array of documents pushed to the vector index
                    via the real Documents - Index (mergeOrUpload) data-plane call — 1:1 with
                    Azure AI Search's "Add documents" import. Document content is free-form
                    per-index data, so it has no fixed typed form; the index SCHEMA itself is
                    authored through the typed Fields grid on the Index tab. */}
                <MonacoTextarea value={docsText} onChange={setDocsText} language="json" height={220} minHeight={160} sizingKey="graph.docs-json" ariaLabel="Documents JSON" />
                <div className={s.toolbar}>
                  <Button appearance="primary" icon={uploading ? <Spinner size="tiny" /> : <Add20Regular />} onClick={uploadDocs} disabled={uploading}>{uploading ? 'Uploading…' : 'Upload documents'}</Button>
                </div>
                {uploadResult && (
                  <MessageBar intent={uploadResult.ok ? 'success' : uploadResult.deferred ? 'warning' : 'error'}>
                    <MessageBarBody>
                      {uploadResult.ok ? `Uploaded ${uploadResult.uploaded} document(s).` : uploadResult.error}
                      {uploadResult.hint && <><br />{uploadResult.hint}</>}
                    </MessageBarBody>
                  </MessageBar>
                )}
              </>
            )}

            {tab === 'sync' && (
              <>
                <div className={s.sectionHeader}>
                  <ArrowSync20Regular className={s.emptyIcon} />
                  <Subtitle2>Delta-synced auto-indexing</Subtitle2>
                  <Badge appearance="tint" color="brand">Incremental</Badge>
                </div>
                <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                  Bind this index to a source lakehouse / Unity Catalog <strong>Delta table</strong> (ADLS Gen2).
                  Each sync reads the table via Synapse Serverless, diffs rows by a key + content hash, embeds only the
                  new/changed rows with Azure OpenAI, upserts them into the vector index, and deletes rows that left the
                  source — no manual re-population. This is Azure-native Databricks Vector Search parity.
                </Caption1>

                {backend !== 'ai-search' && (
                  <MessageBar intent="warning" layout="multiline">
                    <MessageBarBody>
                      <MessageBarTitle>Delta auto-sync targets the AI Search backend</MessageBarTitle>
                      Switch the backend to <code>ai-search</code> on the left to bind a Delta table and auto-index it.
                      The pgvector / Cosmos vCore backends support manual document upload on the <strong>Add documents</strong> tab today.
                    </MessageBarBody>
                  </MessageBar>
                )}

                <Field label={<InfoLabel info="The ROOT folder of the source Delta table (the folder that contains _delta_log). abfss:// or https:// on ADLS Gen2.">Source Delta table URI</InfoLabel>}>
                  <Input value={deltaUri} onChange={(_: unknown, d: any) => setDeltaUri(d.value)} disabled={backend !== 'ai-search'}
                    placeholder="abfss://gold@acct.dfs.core.windows.net/Tables/products" />
                </Field>
                <div className={s.searchRow}>
                  <Field className={s.fullField} label={<InfoLabel info="Column whose value uniquely identifies each row — used as the document key so re-syncs update in place and deletes remove the right rows.">Key column</InfoLabel>}>
                    <Input value={keyColumn} onChange={(_: unknown, d: any) => setKeyColumn(d.value)} disabled={backend !== 'ai-search'} placeholder="id" />
                  </Field>
                  <Field className={s.kField} label={<InfoLabel info="Row cap per sync pass (1–50000).">Max rows</InfoLabel>}>
                    <Input type="number" min={1} value={String(maxRows)} onChange={(_: unknown, d: any) => setMaxRows(Number(d.value || '5000'))} disabled={backend !== 'ai-search'} />
                  </Field>
                </div>
                <Field label={<InfoLabel info="Comma-separated columns concatenated into the embedded + searchable content for each row.">Content columns</InfoLabel>}>
                  <Input value={contentColumnsText} onChange={(_: unknown, d: any) => setContentColumnsText(d.value)} disabled={backend !== 'ai-search'} placeholder="title, description, category" />
                </Field>
                <div className={s.toolbar}>
                  <Button appearance="primary" icon={syncing ? <Spinner size="tiny" /> : <ArrowSync20Regular />}
                    onClick={runSync}
                    disabled={syncing || backend !== 'ai-search' || !deltaUri.trim() || !keyColumn.trim() || !contentColumnsText.trim()}>
                    {syncing ? 'Syncing…' : 'Sync now'}
                  </Button>
                  <Button icon={<ArrowClockwise20Regular />} onClick={loadSyncStatus} disabled={syncStatusLoading || !id || id === 'new'}>Reload status</Button>
                </div>

                {syncResult && (
                  <MessageBar intent={syncResult.ok ? 'success' : syncResult.deferred ? 'warning' : 'error'} layout="multiline">
                    <MessageBarBody>
                      <MessageBarTitle>
                        {syncResult.ok
                          ? `Sync complete (${syncResult.mode})`
                          : syncResult.deferred ? 'Sync not provisioned' : 'Sync failed'}
                      </MessageBarTitle>
                      {syncResult.ok
                        ? `${syncResult.synced} embedded/upserted · ${syncResult.skipped} unchanged · ${syncResult.removed} removed · ${syncResult.sourceRows} source rows · ${syncResult.executionMs}ms.`
                        : syncResult.error}
                      {syncResult.hint && <><br />{syncResult.hint}</>}
                    </MessageBarBody>
                  </MessageBar>
                )}

                {syncStatusLoading && <Spinner size="small" label="Loading sync status…" labelPosition="after" />}
                {!syncStatusLoading && syncStatus?.bound && (
                  <>
                    <Divider />
                    <div className={s.sectionHeader}>
                      <Database24Regular className={s.emptyIcon} />
                      <Subtitle2>Bound source</Subtitle2>
                    </div>
                    <Table aria-label="Delta sync status" size="small">
                      <TableBody>
                        <TableRow><TableCell><strong>Delta table</strong></TableCell><TableCell className={s.monoCell}>{syncStatus.deltaUri}</TableCell></TableRow>
                        <TableRow><TableCell><strong>Key column</strong></TableCell><TableCell>{syncStatus.keyColumn}</TableCell></TableRow>
                        <TableRow><TableCell><strong>Content columns</strong></TableCell><TableCell>{(syncStatus.contentColumns || []).join(', ')}</TableCell></TableRow>
                        <TableRow><TableCell><strong>Rows indexed</strong></TableCell><TableCell>{syncStatus.rowCount}</TableCell></TableRow>
                        <TableRow><TableCell><strong>Last sync</strong></TableCell><TableCell>{syncStatus.builtAt ? new Date(syncStatus.builtAt).toLocaleString() : '—'}</TableCell></TableRow>
                      </TableBody>
                    </Table>
                  </>
                )}
                {!syncStatusLoading && !syncResult && !syncStatus?.bound && backend === 'ai-search' && (
                  <div className={s.emptyState}>
                    <ArrowSync20Regular className={s.emptyIcon} fontSize={40} />
                    <Subtitle2>Not bound to a Delta table yet</Subtitle2>
                    <Caption1>Enter a source Delta table URI, a key column, and the content columns above, then choose <strong>Sync now</strong> to run the first incremental index build.</Caption1>
                  </div>
                )}
              </>
            )}

            {tab === 'search' && (
              <>
                <div className={s.sectionHeader}>
                  <Search20Regular className={s.emptyIcon} />
                  <Subtitle2>Vector similarity search</Subtitle2>
                </div>
                {/* U6 — query↔results divider (shared EditorResultsSplit). */}
                <EditorResultsSplit
                  editorKey="graph.vector-search"
                  active={searching || !!searchResult}
                  query={
                    <>
                      <Field label={`Query vector (optional — JSON number array, ${dim}-dim)`} hint="Paste an embedding to find its nearest neighbours, or leave blank and search by text below (embedded automatically).">
                        <Textarea value={searchVec} onChange={(_: unknown, d: any) => setSearchVec(d.value)} rows={3} placeholder="[0.12, -0.04, …]  (or use query text below)" />
                      </Field>
                      <div className={s.searchRow}>
                        <Field className={s.fullField} label="Query text (hybrid BM25 + embed)" hint="Used for BM25 keyword ranking, the rerank lexical signal, and — when no vector is given — the embedded k-NN query.">
                          <Input value={searchText} onChange={(_: unknown, d: any) => setSearchText(d.value)} placeholder="search text (hybrid + rerank)" />
                        </Field>
                        <Field className={s.kField} label="k (neighbors)">
                          <Input type="number" min={1} value={String(k)} onChange={(_: unknown, d: any) => setK(Number(d.value || '5'))} />
                        </Field>
                        <Button appearance="primary" icon={searching ? <Spinner size="tiny" /> : <Search20Regular />} onClick={runSearch} disabled={searching || (!searchVec.trim() && !searchText.trim())}>{searching ? 'Searching…' : 'Search'}</Button>
                      </div>
                      <div className={s.toolbar}>
                        <Switch checked={rerank} onChange={(_: unknown, d: any) => setRerank(d.checked)} label="Rerank results" />
                        <Tooltip content="AI Search L2 semantic reranker (queryType=semantic) — needs a Basic+ search service with semantic ranking enabled. Falls back to the portable reranker otherwise." relationship="label">
                          <Switch checked={semantic} onChange={(_: unknown, d: any) => setSemantic(d.checked)} disabled={backend !== 'ai-search' || !rerank} label="Semantic (AI Search L2)" />
                        </Tooltip>
                        {searchResult?.ok && typeof searchResult.tookMs === 'number' && (
                          <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                            {searchResult.tookMs}ms{searchResult.reranked ? ' · reranked' : ''}{searchResult.semanticApplied ? ' · semantic' : ''}
                          </Caption1>
                        )}
                      </div>
                    </>
                  }
                  results={
                    <>
                      {searching && <Spinner size="small" label="Running k-NN…" labelPosition="after" />}
                      {!searching && searchResult && (
                        searchResult.ok ? (
                          <VectorSearchResults result={searchResult} />
                        ) : (
                          <MessageBar intent={searchResult.deferred ? 'warning' : 'error'}>
                            <MessageBarBody>
                              <MessageBarTitle>{searchResult.deferred ? 'Backend not provisioned' : 'Search failed'}</MessageBarTitle>
                              {searchResult.error}{searchResult.hint && <><br />{searchResult.hint}</>}
                            </MessageBarBody>
                          </MessageBar>
                        )
                      )}
                    </>
                  }
                />
                {!searching && !searchResult && (
                  <div className={s.emptyState}>
                    <DocumentSearch24Regular className={s.emptyIcon} fontSize={40} />
                    <Subtitle2>No results yet</Subtitle2>
                    <Caption1>Paste a query vector and choose <strong>Search</strong> to run a live k-NN query against the index.</Caption1>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    />
  );
}
