'use client';

import { clientFetch } from '@/lib/client-fetch';
import { refusalText } from '@/lib/util/admin-refusal';
/**
 * v2.5 — Azure AI Foundry sub-editors
 *
 * Eight editor components, each fully wired to its BFF route. All UI
 * is real (no mocks). When the underlying service isn't provisioned
 * the BFF returns 503 + notDeployed=true, and the editor surfaces an
 * honest MessageBar with the hint from the BFF.
 *
 *   ProjectEditor          → /api/items/ai-foundry-project
 *   PromptFlowEditor       → /api/items/prompt-flow
 *   EvaluationEditor       → /api/items/evaluation
 *   ContentSafetyEditor    → /api/items/content-safety
 *   TracingEditor          → /api/items/tracing
 *   AiSearchIndexEditor    → /api/items/ai-search-index
 *   ComputeEditor          → /api/items/compute
 *   DatasetEditor          → /api/items/dataset
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Subtitle2, Body1, Caption1, Badge, Button, Input, Textarea, SkeletonItem, Field, Dropdown, Combobox, Option, OptionGroup,
  Checkbox,
  MessageBarActions,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  Tab, TabList,
  Dialog, DialogSurface, DialogBody, DialogTitle, DialogContent, DialogActions, Breadcrumb, BreadcrumbItem, BreadcrumbButton,
  MessageBar, MessageBarBody, MessageBarTitle,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  BrainCircuit20Regular, FlowchartCircle20Regular, ChartMultiple20Regular,
  ShieldTask20Regular, Search20Regular, BranchCompare20Regular,
  Server20Regular, Database20Regular,
  Folder20Regular, Document20Regular, FolderOpen20Regular, ArrowUp20Regular, TableSimple20Regular,
  DocumentBulletList20Regular, ArrowClockwise20Regular,
} from '@fluentui/react-icons';
import { DeltaPreviewGrid, type ColStat } from './components/delta-preview-grid';
import { EmptyState } from '@/lib/components/empty-state';
import { HonestGate } from '@/lib/components/shared/honest-gate';
import { ItemEditorChrome } from './item-editor-chrome';
import { NewItemCreateGate } from './new-item-gate';
import { DATASET_ITEM_NOT_FOUND, DatasetItemMappingNotice } from './dataset-item-mapping-notice';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import type { RibbonTab } from '@/lib/components/ribbon';
import { useRegisterRibbonCommands } from '@/lib/components/shared/ribbon-commands';
import { MonacoTextarea } from '@/lib/components/editor/monaco-textarea';
import { AiSearchServiceTree } from '@/lib/components/ai-search/ai-search-tree';
import { withServerReason } from '@/lib/components/ai-search/server-reason';
import { AiSearchAdminOnly } from '@/lib/components/ai-search/admin-only-state';
import { IndexMyDataWizard } from '@/lib/components/ai-search/index-my-data-wizard';
import { KnowledgeBasesPanel } from '@/lib/components/ai-search/knowledge-bases-panel';
import { IndexerOpsPanel } from '@/lib/components/ai-search/indexer-ops';
import { ScoringProfilesDesigner, AnalyzersDesigner, CorsAndCmkDesigner } from '@/lib/components/ai-search/index-designers';
import { customAnalyzerNames } from '@/lib/azure/search-index-designers';
import { AiSearchServicePanel } from '@/lib/components/ai-search/ai-search-service-panel';
import { TeachingBanner } from '@/lib/components/shared/teaching-toast';
import {
  type FieldRow, type VectorQuery,
  type SemanticConfig, type VectorAlgorithm, type VectorProfile, type VectorMetric,
  type Vectorizer,
  FIELD_TYPES, ANALYZERS, isVectorFieldType, apiFieldToRow, applyFieldRows,
  semanticConfigNames, vectorProfileNames, scoringProfileNames, facetableFieldNames,
  SCHEDULE_PRESETS, validateScheduleInterval, describeScheduleInterval,
  buildSemanticSection, parseSemanticSection, semanticEligibleFieldNames,
  VECTOR_METRICS, defaultHnswParameters, buildVectorSearchSection,
  parseVectorSearchSection, indexHasVectorField,
  EMBEDDING_MODELS, defaultAzureOpenAIVectorizer,
} from '@/lib/azure/search-field-shapes';
import { validateVectorizerConsistency, type VectorizerIssue } from '@/lib/azure/vectorizer-consistency';
import { PromptFlowBuilder } from '@/lib/prompt-flow/flow-builder';
import {
  type FlowDag, parseFlowDag, serializeFlowDag, starterFlow, emptyFlow,
} from '@/lib/prompt-flow/flow-dag';

const useStyles = makeStyles({
  pad: { padding: tokens.spacingVerticalL, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minHeight: 0, flex: 1 },
  toolbar: { display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center', flexWrap: 'wrap' },
  monaco: {
    width: '100%', maxWidth: '100%', minHeight: '220px', boxSizing: 'border-box',
    fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: tokens.fontSizeBase300, padding: tokens.spacingVerticalM,
    border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground3, color: tokens.colorNeutralForeground1,
    // Long single-line JSON / receipts must wrap + stay bounded, never run off-screen.
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', overflow: 'auto',
    resize: 'vertical',
  },
  tableWrap: { overflow: 'auto', maxHeight: '480px', border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusLarge, boxShadow: tokens.shadow4 },
  cell: { fontSize: tokens.fontSizeBase200, whiteSpace: 'nowrap', maxWidth: '360px', overflow: 'hidden', textOverflow: 'ellipsis' },
  empty: { padding: tokens.spacingVerticalL, color: tokens.colorNeutralForeground3, fontStyle: 'italic' },
  card: {
    padding: tokens.spacingVerticalM, border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4, transition: 'box-shadow 0.15s ease-in-out',
    ':hover': { boxShadow: tokens.shadow16 },
  },
  // Section / tab header with a leading Fluent icon — modern, consistent affordance.
  sectionHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS },
  sectionIcon: { color: tokens.colorBrandForeground1, display: 'flex', alignItems: 'center' },
  // Loading skeleton stack — replaces a bare spinner for table/list loads.
  skeletonStack: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS,
    padding: tokens.spacingVerticalM, border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge, boxShadow: tokens.shadow4,
  },
  formRow: { display: 'grid', gridTemplateColumns: '160px 1fr', gap: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalL}`, alignItems: 'center' },
  // Search Explorer query-options grid (label / control pairs, wraps responsively).
  optGrid: { display: 'grid', gridTemplateColumns: 'max-content minmax(220px, 1fr)', gap: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`, alignItems: 'center' },
  // One vector-query builder row.
  vqRow: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: tokens.spacingVerticalS },
  // Editable field-designer cell — compact controls inside the grid.
  fdInput: { minWidth: '120px' },
  fdNum: { width: '90px' },
});

/**
 * Factory for the per-editor base ribbon. Each editor binds its own `reload`
 * handler + computes a portal deep-link from its detail data. When the editor
 * doesn't have a portal-targetable resource (e.g. nothing selected yet), pass
 * `portalUrl: null` to mark that action disabled with a precise tooltip.
 *
 * Previously this was a static `BASE_RIBBON` constant whose `Reload` and
 * `Open in Azure portal` actions had no onClick — the Ribbon auto-disabled
 * them with a "not wired" tooltip, surfacing 2 dead buttons across 8 editors
 * (16 total dead actions). This refactor wires them per-editor.
 */
function buildBaseRibbon(reload: () => void, portalUrl: string | null): RibbonTab[] {
  return [
    { id: 'home', label: 'Home', groups: [
      { label: 'Item', actions: [
        { label: 'Reload', onClick: reload },
        portalUrl
          ? { label: 'Open in Azure portal', onClick: () => window.open(portalUrl, '_blank', 'noopener,noreferrer') }
          : { label: 'Open in Azure portal', disabled: true, title: 'Open in Azure portal — no resource selected (open a specific item to enable)' },
      ]},
    ]},
  ];
}

function ErrorBar({ msg, hint, notDeployed }: { msg: string; hint?: string; notDeployed?: boolean }) {
  return (
    <MessageBar intent={notDeployed ? 'warning' : 'error'}>
      <MessageBarBody>
        <MessageBarTitle>{notDeployed ? 'Not yet provisioned' : 'Error'}</MessageBarTitle>
        {msg}{hint ? ` — ${hint}` : ''}
      </MessageBarBody>
    </MessageBar>
  );
}

/**
 * Loading skeleton for a table/list load — a polished placeholder shown while
 * data is in flight, replacing a bare `<Spinner size="small" />` so the layout
 * doesn't jump and the wait reads as intentional.
 */
function TableSkeleton({ rows = 4 }: { rows?: number }) {
  const s = useStyles();
  return (
    <div className={s.skeletonStack} aria-hidden>
      {Array.from({ length: rows }).map((_, i) => (
        <SkeletonItem key={i} size={24} />
      ))}
    </div>
  );
}

/**
 * SectionHead — a `Subtitle2` heading with a leading brand-tinted Fluent icon,
 * for the modern "icon per section" look shared across Loom editors.
 */
function SectionHead({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  const s = useStyles();
  return (
    <div className={s.sectionHead}>
      <span className={s.sectionIcon} aria-hidden>{icon}</span>
      <Subtitle2>{children}</Subtitle2>
    </div>
  );
}

/**
 * Render an AI Search `@search.highlights` map into bolded snippets. The service
 * wraps matched terms with the request's pre/post tags (default `<em>`/`</em>`);
 * we split on those tags and bold the matched spans WITHOUT innerHTML — so a
 * field value that happens to contain markup can never inject DOM. Grounded in
 * Learn (Shape search results — hit highlighting: `@search.highlights`).
 */
function renderHighlights(
  highlights: Record<string, string[]> | undefined,
  preTag: string,
  postTag: string,
): ReactNode {
  if (!highlights) return '—';
  const pre = preTag || '<em>';
  const post = postTag || '</em>';
  const entries = Object.entries(highlights);
  if (!entries.length) return '—';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS }}>
      {entries.map(([field, snippets], fi) => (
        <div key={fi}>
          <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>{field}: </Caption1>
          {(snippets || []).map((snippet, si) => {
            // Split on the pre tag, then each piece on the post tag; the segment
            // BEFORE the first post tag (after a pre) is the matched span.
            const parts: ReactNode[] = [];
            let rest = snippet;
            let k = 0;
            while (rest.length) {
              const pi = rest.indexOf(pre);
              if (pi < 0) { parts.push(rest); break; }
              if (pi > 0) parts.push(rest.slice(0, pi));
              rest = rest.slice(pi + pre.length);
              const ei = rest.indexOf(post);
              if (ei < 0) { parts.push(<strong key={`m${k++}`}>{rest}</strong>); break; }
              parts.push(<strong key={`m${k++}`} style={{ background: tokens.colorPaletteYellowBackground2 }}>{rest.slice(0, ei)}</strong>);
              rest = rest.slice(ei + post.length);
            }
            return <span key={si} style={{ display: 'block' }}>{parts}</span>;
          })}
        </div>
      ))}
    </div>
  );
}

interface FetchState<T> { loading: boolean; data: T | null; error?: string; hint?: string; notDeployed?: boolean; code?: string; }

function useApi<T>(url: string | null, deps: unknown[] = []) {
  const [state, setState] = useState<FetchState<T>>({ loading: false, data: null });
  const reload = useCallback(async () => {
    if (!url) return;
    setState({ loading: true, data: null });
    try {
      const r = await fetch(url);
      const j = withServerReason(await r.json());
      if (!j.ok) {
        setState({ loading: false, data: null, error: j.error || `HTTP ${r.status}`, hint: j.hint, notDeployed: j.notDeployed, code: j.code });
        return;
      }
      setState({ loading: false, data: j as unknown as T });
    } catch (e: any) {
      setState({ loading: false, data: null, error: e?.message || String(e) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, ...deps]);
  useEffect(() => { reload(); }, [reload]);
  return [state, reload] as const;
}

function Shell({ item, id, ribbon, children }: { item: FabricItemType; id: string; ribbon: RibbonTab[]; children: ReactNode }) {
  // SC-9 — register this surface's ribbon actions into the shared command
  // registry so the in-ribbon command-search box (Ctrl+Q / Alt+Q) can run them.
  useRegisterRibbonCommands(ribbon, item.slug);
  return <ItemEditorChrome item={item} id={id} ribbon={ribbon} commandSearch main={children} />;
}

// =====================================================================
// 1. ProjectEditor
// =====================================================================

export function ProjectEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const isNew = id === 'new' || id === 'create';
  const [list, reload] = useApi<{ projects: any[] }>(isNew ? '/api/items/ai-foundry-project' : null);
  const [detail, reloadDetail] = useApi<{ project: any }>(isNew ? null : `/api/items/ai-foundry-project/${encodeURIComponent(id)}`, [id]);

  // Ribbon: bind Reload to whichever fetch is active; deep-link to ai.azure.com
  // for a known project or omit when listing.
  const ribbon = useMemo(() => {
    const portalUrl = !isNew && detail.data?.project?.name
      ? `https://ai.azure.com/projects/${encodeURIComponent(detail.data.project.name)}`
      : null;
    return buildBaseRibbon(isNew ? reload : reloadDetail, portalUrl);
  }, [isNew, reload, reloadDetail, detail.data]);

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDisplay, setNewDisplay] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  const save = async () => {
    if (!newName || !newDisplay) { setSaveMsg('Name and display name required.'); return; }
    setCreating(true); setSaveMsg(null);
    const r = await clientFetch('/api/items/ai-foundry-project', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: newName, displayName: newDisplay, description: newDesc }),
    });
    const j = await r.json();
    setCreating(false);
    if (!j.ok) setSaveMsg(j.reason || j.error || `HTTP ${r.status}`); else { setSaveMsg(`Created project ${j.project.name}`); reload(); setNewName(''); setNewDisplay(''); setNewDesc(''); }
  };

  if (isNew) {
    return <Shell item={item} id={id} ribbon={ribbon}>
      <div className={s.pad}>
        <SectionHead icon={<BrainCircuit20Regular />}>AI Foundry projects</SectionHead>
        <Caption1>Child workspaces of the Foundry hub. Inherit hub-level connections; scope flows + evaluations + data assets.</Caption1>
        <div className={s.card}>
          <Subtitle2>New project</Subtitle2>
          <div className={s.formRow}>
            <span>Name</span><Input value={newName} onChange={(_, d) => setNewName(d.value)} placeholder="my-project (lowercase, no spaces)" />
            <span>Display name</span><Input value={newDisplay} onChange={(_, d) => setNewDisplay(d.value)} placeholder="My Project" />
            <span>Description</span><Input value={newDesc} onChange={(_, d) => setNewDesc(d.value)} />
          </div>
          <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
            <Button appearance="primary" onClick={save} disabled={creating}>{creating ? 'Creating…' : 'Create project'}</Button>
            {saveMsg && <Caption1>{saveMsg}</Caption1>}
          </div>
        </div>
        {list.loading ? <TableSkeleton /> : list.error ? <ErrorBar msg={list.error} hint={list.hint} notDeployed={list.notDeployed} /> : (list.data?.projects || []).length === 0 ? (
          <EmptyState icon={<BrainCircuit20Regular />} title="No projects yet"
            body="Create a project above to scope flows, evaluations, and data assets under this Foundry hub." />
        ) : (
          <div className={s.tableWrap}>
            <Table size="small">
              <TableHeader><TableRow>
                <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Display</TableHeaderCell>
                <TableHeaderCell>State</TableHeaderCell><TableHeaderCell>Location</TableHeaderCell>
              </TableRow></TableHeader>
              <TableBody>
                {(list.data?.projects || []).map((p: any) => (
                  <TableRow key={p.id || p.name}>
                    <TableCell className={s.cell}><strong>{p.name}</strong></TableCell>
                    <TableCell className={s.cell}>{p.displayName || '—'}</TableCell>
                    <TableCell className={s.cell}>{p.provisioningState || '—'}</TableCell>
                    <TableCell className={s.cell}>{p.location || '—'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </Shell>;
  }

  return <Shell item={item} id={id} ribbon={ribbon}>
    <div className={s.pad}>
      {detail.loading ? <TableSkeleton rows={3} /> : detail.error ? <ErrorBar msg={detail.error} hint={detail.hint} notDeployed={detail.notDeployed} /> : detail.data?.project ? (
        <>
          <SectionHead icon={<BrainCircuit20Regular />}>{detail.data.project.displayName || detail.data.project.name}</SectionHead>
          <Body1>{detail.data.project.description || '—'}</Body1>
          <div className={s.formRow}>
            <span>Name</span><span>{detail.data.project.name}</span>
            <span>State</span><span>{detail.data.project.provisioningState}</span>
            <span>Location</span><span>{detail.data.project.location}</span>
            <span>Hub</span><span>{detail.data.project.hubResourceId?.split('/').pop()}</span>
          </div>
          <Button onClick={() => reloadDetail()}>Reload</Button>
        </>
      ) : null}
    </div>
  </Shell>;
}

// =====================================================================
// Helper: project picker that lists Foundry projects
// =====================================================================

function ProjectPicker({ value, onChange }: { value: string | null; onChange: (v: string) => void }) {
  const [list] = useApi<{ projects: any[] }>('/api/items/ai-foundry-project');
  const projects = list.data?.projects || [];
  return (
    <Field label="Project">
      <Dropdown
        value={value || ''}
        selectedOptions={value ? [value] : []}
        onOptionSelect={(_, d) => d.optionValue && onChange(d.optionValue)}
        placeholder={list.loading ? 'Loading…' : (projects.length ? 'Select a project' : 'No projects')}
      >
        {projects.map((p: any) => (<Option key={p.name} value={p.name}>{p.displayName || p.name}</Option>))}
      </Dropdown>
    </Field>
  );
}

// =====================================================================
// 2. PromptFlowEditor
// =====================================================================

// LLM-capable connection categories — only these can back an LLM node.
const LLM_CONNECTION_CATEGORIES = ['AzureOpenAI', 'OpenAI', 'AIServices', 'Serverless', 'CustomKeys'];

/**
 * Coerce whatever the prompt-flow REST returns for `flowDefinition` into a
 * FlowDag. Foundry stores the definition as flow.dag.yaml; the BFF may hand
 * it back as a YAML string OR (when round-tripped through JSON) as an object.
 */
function toFlowDag(raw: unknown): FlowDag {
  if (raw == null) return emptyFlow();
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return emptyFlow();
    if (t.startsWith('{')) {
      try { return objectToFlowDag(JSON.parse(t)); } catch { /* fall through to yaml */ }
    }
    return parseFlowDag(raw);
  }
  if (typeof raw === 'object') return objectToFlowDag(raw as Record<string, unknown>);
  return emptyFlow();
}

/** Map an already-parsed object (inputs/outputs/nodes maps) to a FlowDag. */
function objectToFlowDag(o: Record<string, any>): FlowDag {
  // Re-serialize to YAML and reparse so the single normalizer governs shape.
  // The object form mirrors flow.dag.yaml's nested maps, so round-trip it.
  const inputs = o.inputs && typeof o.inputs === 'object' && !Array.isArray(o.inputs)
    ? Object.entries(o.inputs).map(([name, v]: [string, any]) => ({ name, type: v?.type || 'string', ...(v && 'default' in v ? { default: v.default } : {}) }))
    : [];
  const outputs = o.outputs && typeof o.outputs === 'object' && !Array.isArray(o.outputs)
    ? Object.entries(o.outputs).map(([name, v]: [string, any]) => ({ name, type: v?.type || 'string', reference: v?.reference || '' }))
    : [];
  const nodes = Array.isArray(o.nodes)
    ? o.nodes.map((n: any) => ({
        name: String(n?.name ?? ''),
        type: (['llm', 'python', 'prompt'].includes(n?.type) ? n.type : 'python'),
        source: n?.source ? { type: n.source.type === 'package' ? 'package' : 'code', path: n.source.path, code: n.source.code, tool: n.source.tool } : undefined,
        inputs: (n?.inputs && typeof n.inputs === 'object' && !Array.isArray(n.inputs)) ? n.inputs : {},
        connection: n?.connection, api: n?.api, deploymentName: n?.deployment_name, provider: n?.provider, module: n?.module,
      }))
    : [];
  return { inputs, outputs, nodes } as FlowDag;
}

export function PromptFlowEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const isNew = id === 'new' || id === 'create';
  const [project, setProject] = useState<string | null>(null);
  const [list, reload] = useApi<{ flows: any[] }>(project ? `/api/items/prompt-flow?project=${encodeURIComponent(project)}` : null, [project]);
  const [selected, setSelected] = useState<string | null>(null);

  // Foundry connections — drive the LLM-node connection picker + honest gate.
  // The server memoizes this ARM list for 5 min (#2557); an EXPLICIT refresh must
  // send `?refresh=1` or a connection created in the Azure portal stays invisible
  // here for the whole TTL with nothing to click (#2584). Same nonce shape as the
  // hub editor's ribbon Reload: it flips the URL AND re-fires the fetch.
  const [connNonce, setConnNonce] = useState(0);
  const refreshConnections = useCallback(() => setConnNonce((n) => n + 1), []);
  const [conn] = useApi<{ connections: any[]; truncated?: 'pages' | 'time' }>(
    connNonce > 0 ? '/api/foundry/connections?refresh=1' : '/api/foundry/connections',
    [connNonce],
  );
  const llmConnections = useMemo(
    () => (conn.data?.connections || [])
      .filter((c: any) => !c.category || LLM_CONNECTION_CATEGORIES.includes(c.category))
      .map((c: any) => c.name as string),
    [conn.data],
  );

  // The flow under edit, as a FlowDag. New flows start from a runnable starter.
  const [dag, setDag] = useState<FlowDag>(() => emptyFlow());
  const [dirty, setDirty] = useState(false);
  const [newFlowName, setNewFlowName] = useState('');
  const [runResult, setRunResult] = useState<any>(null);
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ intent: 'success' | 'error' | 'info'; text: string } | null>(null);

  useEffect(() => { if (!isNew) setSelected(id); }, [id, isNew]);

  // Load the flow detail whenever a flow is selected. When a Foundry project is
  // bound we pass it (live data-plane); when it isn't, we still request the
  // route so a bundle-installed flow opens from its stamped content fallback.
  const detailUrl = selected
    ? `/api/items/prompt-flow/${encodeURIComponent(selected)}${project ? `?project=${encodeURIComponent(project)}` : ''}`
    : null;
  const [detail] = useApi<{ flow: any }>(detailUrl, [project, selected]);
  useEffect(() => {
    if (detail.data?.flow && !dirty) {
      setDag(toFlowDag(detail.data.flow.flowDefinition ?? detail.data.flow));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.data]);

  // Selecting a different flow resets dirty + run output.
  useEffect(() => { setDirty(false); setRunResult(null); }, [selected]);

  const onDagChange = useCallback((next: FlowDag) => { setDag(next); setDirty(true); }, []);

  const loadStarter = () => { setDag(starterFlow()); setDirty(true); setSaveMsg(null); };

  // Build the single-input test-run payload from the flow's input defaults.
  const runInputs = useMemo(() => {
    const o: Record<string, unknown> = {};
    for (const inp of dag.inputs) o[inp.name] = inp.default ?? '';
    return o;
  }, [dag.inputs]);

  const createFlow = async () => {
    if (!project || !newFlowName) { setSaveMsg({ intent: 'error', text: 'Pick a project and enter a flow name.' }); return; }
    setCreating(true); setSaveMsg(null);
    try {
      const r = await clientFetch('/api/items/prompt-flow', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project, flowName: newFlowName, flowType: 'standard', flowDefinition: serializeFlowDag(dag) }),
      });
      const j = await r.json();
      if (!j.ok) { setSaveMsg({ intent: 'error', text: refusalText(j, r.status) }); }
      else {
        setSaveMsg({ intent: j.warning ? 'info' : 'success', text: j.warning || `Created flow ${newFlowName} in Foundry.` });
        setDirty(false); reload();
        const fid = j.flow?.flowId || j.flow?.flowName || newFlowName;
        setSelected(fid);
      }
    } catch (e: any) { setSaveMsg({ intent: 'error', text: e?.message || String(e) }); }
    finally { setCreating(false); }
  };

  const saveFlow = async () => {
    if (!project || !selected) return;
    setSaving(true); setSaveMsg(null);
    try {
      const r = await clientFetch(`/api/items/prompt-flow/${encodeURIComponent(selected)}?project=${encodeURIComponent(project)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowDefinition: serializeFlowDag(dag) }),
      });
      const j = await r.json();
      if (!j.ok) { setSaveMsg({ intent: 'error', text: refusalText(j, r.status) }); }
      else { setSaveMsg({ intent: 'success', text: 'flow.dag.yaml saved to Foundry.' }); setDirty(false); }
    } catch (e: any) { setSaveMsg({ intent: 'error', text: e?.message || String(e) }); }
    finally { setSaving(false); }
  };

  const runFlow = async () => {
    if (!project || !selected) { setSaveMsg({ intent: 'info', text: 'Save the flow first — runs execute the persisted flow.dag.yaml.' }); return; }
    setRunning(true); setRunResult(null);
    try {
      const r = await clientFetch(`/api/items/prompt-flow/${encodeURIComponent(selected)}/run`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project, inputs: runInputs }),
      });
      setRunResult(await r.json());
    } catch (e: any) { setRunResult({ ok: false, error: e?.message || String(e) }); }
    finally { setRunning(false); }
  };

  const ribbon = useMemo(() => {
    const portalUrl = project
      ? `https://ai.azure.com/projects/${encodeURIComponent(project)}/prompt-flow`
      : null;
    // Ribbon Reload re-reads the flows AND re-reads connections past the memo.
    return buildBaseRibbon(() => { reload(); refreshConnections(); }, portalUrl);
  }, [reload, refreshConnections, project]);

  // A truncated ARM walk is NOT "no connections" — it is a paging deadline, and
  // reading it as an empty hub is exactly the wrong conclusion (#2584).
  const connTruncated = conn.data?.truncated;
  const noLlmConnection = !conn.loading && !conn.error && !connTruncated && llmConnections.length === 0;
  const perNode: Array<{ node: string; output: unknown }> = useMemo(() => {
    const nodeRuns = runResult?.result?.flowRunInfo?.node_runs || runResult?.result?.node_runs || runResult?.result?.nodeRuns;
    if (!nodeRuns || typeof nodeRuns !== 'object') return [];
    return Object.entries(nodeRuns).map(([node, info]: [string, any]) => ({ node, output: info?.output ?? info?.result ?? info }));
  }, [runResult]);
  const finalOutput = runResult?.result?.flow_runs?.[0]?.output ?? runResult?.result?.output ?? runResult?.result?.outputs ?? runResult?.result;

  return <Shell item={item} id={id} ribbon={ribbon}>
    <div className={s.pad}>
      <div className={s.toolbar}>
        <ProjectPicker value={project} onChange={setProject} />
        {project && !isNew && (
          <Field label="Flow">
            <Dropdown
              value={selected || ''} selectedOptions={selected ? [selected] : []}
              placeholder={list.loading ? 'Loading…' : ((list.data?.flows || []).length ? 'Select a flow' : 'No flows')}
              onOptionSelect={(_, d) => d.optionValue && setSelected(d.optionValue)}>
              {(list.data?.flows || []).map((f: any) => (
                <Option key={f.flowId} value={f.flowId}>{f.flowName || f.flowId}</Option>
              ))}
            </Dropdown>
          </Field>
        )}
        <Button size="small" appearance="subtle" icon={<ArrowClockwise20Regular />}
          disabled={conn.loading} onClick={refreshConnections} data-testid="refresh-connections"
          title="Re-read the Foundry hub connections past the 5-min server memo">Refresh connections</Button>
      </div>

      {/* Honest infra gate — full builder still renders below. */}
      {conn.error && <ErrorBar msg={conn.error} hint={conn.hint} notDeployed={conn.notDeployed} />}
      {connTruncated && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Connection list is partial</MessageBarTitle>
            The hub connection walk hit its {connTruncated} ceiling — a paging deadline, NOT an empty hub.
            Connections may be missing from the picker below; use Refresh connections to retry, or raise{' '}
            <code>{connTruncated === 'pages' ? 'LOOM_ARM_PAGING_MAX_PAGES' : 'LOOM_ARM_PAGING_BUDGET_MS'}</code>.
          </MessageBarBody>
        </MessageBar>
      )}
      {noLlmConnection && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>No LLM connection in this Foundry hub</MessageBarTitle>
            LLM nodes need an Azure OpenAI / AI Services connection. Create one in the Foundry hub
            (Management center → Connections) or provision it via bicep
            (<code>platform/fiab/bicep/modules/admin-plane/ai-foundry.bicep</code> — the AOAI + AI Services
            hub connections). The designer below still renders; Run is enabled once a connection exists
            and the flow is saved.
          </MessageBarBody>
        </MessageBar>
      )}
      {!project && <Caption1>Pick a project to load / build its prompt flows.</Caption1>}

      {(isNew || selected) && (
        <>
          <div className={s.toolbar}>
            {(isNew || project) && (
              <>
                <Field label="New flow name">
                  <Input value={newFlowName} onChange={(_, d) => setNewFlowName(d.value)} placeholder="my-flow" />
                </Field>
                <Button onClick={loadStarter}>Load starter flow</Button>
                <Button appearance="primary" disabled={creating || !project || !newFlowName} onClick={createFlow}>
                  {creating ? 'Creating…' : 'Create flow'}
                </Button>
              </>
            )}
            {!isNew && selected && (
              <>
                <Button appearance="primary" disabled={saving || !dirty} onClick={saveFlow}>{saving ? 'Saving…' : 'Save flow'}</Button>
                <Button disabled={running || llmConnections.length === 0} onClick={runFlow}>{running ? 'Running…' : 'Run'}</Button>
                <Button onClick={reload}>Reload</Button>
                {dirty && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>Unsaved changes</Caption1>}
              </>
            )}
          </div>
          {saveMsg && <MessageBar intent={saveMsg.intent === 'info' ? 'info' : saveMsg.intent}><MessageBarBody>{saveMsg.text}</MessageBarBody></MessageBar>}
          {detail.error && <ErrorBar msg={detail.error} hint={detail.hint} notDeployed={detail.notDeployed} />}

          <PromptFlowBuilder
            dag={dag}
            onChange={onDagChange}
            connections={llmConnections}
            connectionsLoading={conn.loading}
          />

          {runResult && (
            runResult.ok ? (
              <div className={s.card}>
                <SectionHead icon={<FlowchartCircle20Regular />}>Run output</SectionHead>
                {perNode.length > 0 && (
                  <div className={s.tableWrap}>
                    <Table size="small" aria-label="Per-node outputs">
                      <TableHeader><TableRow><TableHeaderCell>Node</TableHeaderCell><TableHeaderCell>Output</TableHeaderCell></TableRow></TableHeader>
                      <TableBody>
                        {perNode.map((p) => (
                          <TableRow key={p.node}>
                            <TableCell className={s.cell}><strong>{p.node}</strong></TableCell>
                            <TableCell className={s.cell}>{typeof p.output === 'string' ? p.output : JSON.stringify(p.output)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                <Subtitle2 style={{ marginTop: tokens.spacingVerticalS }}>Final output</Subtitle2>
                <pre className={s.monaco} style={{ minHeight: 80, maxHeight: 360 }}>{JSON.stringify(finalOutput, null, 2)}</pre>
              </div>
            ) : <ErrorBar msg={runResult.error} hint={runResult.hint} notDeployed={runResult.notDeployed} />
          )}
        </>
      )}
    </div>
  </Shell>;
}

// =====================================================================
// 3. EvaluationEditor
// =====================================================================

export function EvaluationEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [project, setProject] = useState<string | null>(null);
  const [list, reload] = useApi<{ evaluations: any[] }>(project ? `/api/items/evaluation?project=${encodeURIComponent(project)}` : null, [project]);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => { if (id !== 'new' && id !== 'create') setSelected(id); }, [id]);
  // Load the evaluation detail whenever one is selected. With a Foundry project
  // bound we pass it (live results); without one we still request the route so a
  // bundle-installed evaluation opens from its stamped metric definitions.
  const detailUrl = selected
    ? `/api/items/evaluation/${encodeURIComponent(selected)}${project ? `?project=${encodeURIComponent(project)}&results=1` : ''}`
    : null;
  const [detail] = useApi<{ evaluation: any; results: any }>(detailUrl, [project, selected]);

  const [form, setForm] = useState({ displayName: '', datasetId: '', modelDeployment: '', evaluators: 'groundedness,relevance,fluency' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  // ── AUTO-BIND (#3543) — dataset + model deployment are PICKED, not typed ───
  // Both were free `<Input>`s (an `azureml://…` URI and a deployment name),
  // i.e. loom_no_freeform_config + auto-bind-by-default §5: Loom enumerates
  // both, so it asks the backend. dataset → GET /api/items/dataset[?project=]
  // (registered assets) + the same DataUriPickDialog the Dataset editor uses,
  // for a path not registered yet; deployment → GET
  // /api/foundry/model-deployments (real ARM CognitiveServices deployments).
  const [assets, reloadAssets] = useApi<{ assets: any[] }>(
    `/api/items/dataset${project ? `?project=${encodeURIComponent(project)}` : ''}`, [project]);
  const [deployments, reloadDeployments] = useApi<{ deployments: { name: string; modelName?: string }[] }>('/api/foundry/model-deployments');
  const [browseOpen, setBrowseOpen] = useState(false);
  const datasetOptions: { uri: string; label: string }[] = useMemo(() => {
    const rows = (assets.data?.assets || [])
      .filter((a: any) => typeof a?.dataUri === 'string' && a.dataUri)
      .map((a: any) => ({ uri: String(a.dataUri), label: `${a.name || a.dataUri}${a.dataType ? ` · ${a.dataType}` : ''}` }));
    // A browsed URI is not (yet) a registered asset — keep it selectable so the
    // Dropdown never holds a value it cannot represent.
    if (form.datasetId && !rows.some((r: { uri: string }) => r.uri === form.datasetId)) {
      rows.unshift({ uri: form.datasetId, label: `${form.datasetId} · browsed` });
    }
    return rows;
  }, [assets.data, form.datasetId]);
  const deploymentOptions = deployments.data?.deployments || [];

  // R7 — AN EMPTY LIST AND A FAILED CALL ARE DIFFERENT FACTS. Both routes above
  // answer 401 / 502 / 503 with `{ ok:false }` and `useApi` flattens each to
  // `{ data:null, error }`, so a list from `data?.x || []` is `[]` on EVERY
  // failure path, not only on an empty account. "No model deployments in this
  // account" / "No data assets" there asserts absence the code never established
  // (deploy-integrity R7), and `disabled={!deploymentOptions.length}` on top of
  // it is the dead end auto-bind-by-default §Explicitly-forbidden names verbatim
  // ("'No … found' + a disabled button"). Same split as the vectorizer endpoint
  // ~900 lines below: pick only when discovery SUCCEEDED and returned rows;
  // otherwise state what failed and keep the value suppliable.
  const deploymentsDiscoveryFailed = !deployments.loading && !!deployments.error;
  const deploymentsPickable = !deployments.loading && !deployments.error && deploymentOptions.length > 0;
  const deploymentPlaceholder = deployments.loading ? 'Loading deployments…'
    : deploymentsDiscoveryFailed ? 'Enter the model deployment name (discovery failed)'
      : deploymentsPickable ? 'Select a model deployment (optional)'
        : 'No model deployments in this account — enter a name';
  const assetsDiscoveryFailed = !assets.loading && !!assets.error;
  const assetsPickable = !assets.loading && !assets.error && datasetOptions.length > 0;
  const datasetPlaceholder = assets.loading ? 'Loading data assets…'
    : assetsDiscoveryFailed ? 'Could not list data assets — use Browse…'
      : assetsPickable ? 'Select a registered data asset'
        : 'No registered data assets — use Browse…';

  const create = async () => {
    if (!project) { setMsg('Pick a project first.'); return; }
    setBusy(true); setMsg(null);
    const r = await clientFetch('/api/items/evaluation', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project,
        displayName: form.displayName,
        datasetId: form.datasetId,
        modelDeployment: form.modelDeployment || undefined,
        evaluatorIds: form.evaluators.split(',').map((x) => x.trim()).filter(Boolean),
      }),
    });
    const j = await r.json();
    setBusy(false);
    if (!j.ok) setMsg(j.reason || j.error || `HTTP ${r.status}`); else { setMsg(`Created evaluation`); reload(); }
  };

  const ribbon = useMemo(() => {
    const portalUrl = project
      ? `https://ai.azure.com/projects/${encodeURIComponent(project)}/evaluations`
      : null;
    return buildBaseRibbon(reload, portalUrl);
  }, [reload, project]);

  return <Shell item={item} id={id} ribbon={ribbon}>
    <div className={s.pad}>
      <ProjectPicker value={project} onChange={setProject} />
      {project && (list.loading ? <TableSkeleton /> : list.error ? <ErrorBar msg={list.error} hint={list.hint} notDeployed={list.notDeployed} /> : (list.data?.evaluations || []).length === 0 ? (
        <EmptyState icon={<BranchCompare20Regular />} title="No evaluations yet"
          body="Create an evaluation below to score a dataset against quality metrics (groundedness, relevance, fluency) for this project." />
      ) : (
        <div className={s.tableWrap}>
          <Table size="small">
            <TableHeader><TableRow>
              <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Status</TableHeaderCell>
              <TableHeaderCell>Dataset</TableHeaderCell><TableHeaderCell>Created</TableHeaderCell>
              <TableHeaderCell></TableHeaderCell>
            </TableRow></TableHeader>
            <TableBody>
              {(list.data?.evaluations || []).map((e: any) => (
                <TableRow key={e.id}>
                  <TableCell className={s.cell}><strong>{e.displayName || e.name}</strong></TableCell>
                  <TableCell className={s.cell}>{e.status || '—'}</TableCell>
                  <TableCell className={s.cell}>{e.datasetId || '—'}</TableCell>
                  <TableCell className={s.cell}>{e.createdDate || '—'}</TableCell>
                  <TableCell><Button size="small" onClick={() => setSelected(e.id)}>Open</Button></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ))}
      <div className={s.card}>
        <Subtitle2>New evaluation</Subtitle2>
        <div className={s.formRow}>
          <span>Display name</span><Input value={form.displayName} onChange={(_, d) => setForm((f) => ({ ...f, displayName: d.value }))} />
          <span>Dataset</span>
          <div className={s.toolbar} style={{ gap: tokens.spacingHorizontalS }}>
            <Dropdown style={{ flex: 1, minWidth: 240 }} aria-label="Dataset"
              value={form.datasetId} selectedOptions={form.datasetId ? [form.datasetId] : []}
              placeholder={datasetPlaceholder}
              onOptionSelect={(_, d) => d.optionValue && setForm((f) => ({ ...f, datasetId: d.optionValue! }))}>
              {datasetOptions.map((o) => <Option key={o.uri} value={o.uri} text={o.uri}>{o.label}</Option>)}
            </Dropdown>
            <Button icon={<FolderOpen20Regular />} onClick={() => setBrowseOpen(true)}>Browse…</Button>
          </div>
          <span>Model deployment</span>
          {deploymentsPickable ? (
            <Dropdown aria-label="Model deployment"
              value={form.modelDeployment} selectedOptions={form.modelDeployment ? [form.modelDeployment] : []}
              placeholder={deploymentPlaceholder}
              onOptionSelect={(_, d) => setForm((f) => ({ ...f, modelDeployment: d.optionValue || '' }))}>
              {deploymentOptions.map((d) => (
                <Option key={d.name} value={d.name} text={d.name}>{d.name}{d.modelName ? ` · ${d.modelName}` : ''}</Option>
              ))}
            </Dropdown>
          ) : (
            // ESCAPE HATCH — never a disabled control asserting absence. While
            // discovery is loading, failed, or genuinely empty the name stays
            // enterable, so a model-scored evaluation is still creatable; `main`
            // had a free `<Input>` here, so disabling it REMOVED an affordance.
            // Rows discovery DID return are still offered as options.
            <Combobox freeform aria-label="Model deployment"
              value={form.modelDeployment} selectedOptions={form.modelDeployment ? [form.modelDeployment] : []}
              placeholder={deploymentPlaceholder}
              onChange={(ev) => setForm((f) => ({ ...f, modelDeployment: ev.target.value }))}
              onOptionSelect={(_, d) => setForm((f) => ({ ...f, modelDeployment: d.optionValue || '' }))}>
              {deploymentOptions.map((d) => (
                <Option key={d.name} value={d.name} text={d.name}>{d.name}{d.modelName ? ` · ${d.modelName}` : ''}</Option>
              ))}
            </Combobox>
          )}
          <span>Evaluators</span><Input value={form.evaluators} onChange={(_, d) => setForm((f) => ({ ...f, evaluators: d.value }))} placeholder="comma-separated" />
        </div>
        {form.datasetId && <Caption1>Dataset URI: <code>{form.datasetId}</code></Caption1>}
        {/* Data-asset DISCOVERY FAILED — say that, never "no data assets". NO
            gateId is asserted: `listDataAssets` resolves its workspace through
            `hubName()`, which has a literal default and cannot throw, so Loom
            never established that a named env var is the cause (R7). Browse… —
            a picker over both address families — stays the escape hatch; the
            dataset URI is deliberately NOT re-opened to free text (#3543). */}
        {assetsDiscoveryFailed && (
          <MessageBar intent="error">
            <MessageBarBody>
              <MessageBarTitle>Could not list registered data assets</MessageBarTitle>
              {assets.error}{assets.hint ? ` — ${assets.hint}` : ''}
              {' '}Loom established only that the listing call failed — not that this workspace has no
              data asset. Retry, or pick the location with Browse…, which sets the dataset URI directly.
            </MessageBarBody>
            <MessageBarActions>
              <Button size="small" icon={<ArrowClockwise20Regular />} onClick={reloadAssets}>Retry</Button>
            </MessageBarActions>
          </MessageBar>
        )}
        {/* Deployment DISCOVERY FAILED — the 503 (CsNotConfiguredError) is a
            registered gate, so it renders the shared G2 surface with its Fix-it
            wizard; any other failure gets an honest error carrying the route's
            own error + hint and a Retry. The info bar below now renders ONLY
            when discovery succeeded and genuinely returned zero. */}
        {deploymentsDiscoveryFailed ? (deployments.notDeployed ? (
          <HonestGate
            gateId="svc-aoai"
            surface="Evaluation — model deployment"
            detail={`${deployments.error}${deployments.hint ? ` — ${deployments.hint}` : ''}`}
            onResolved={reloadDeployments}
          />
        ) : (
          <MessageBar intent="error">
            <MessageBarBody>
              <MessageBarTitle>Could not list model deployments</MessageBarTitle>
              {deployments.error}{deployments.hint ? ` — ${deployments.hint}` : ''}
              {' '}Loom established only that the listing call failed — not that this account has no
              model deployment. Retry, or type the deployment name above to score this evaluation meanwhile.
            </MessageBarBody>
            <MessageBarActions>
              <Button size="small" icon={<ArrowClockwise20Regular />} onClick={reloadDeployments}>Retry</Button>
            </MessageBarActions>
          </MessageBar>
        )) : (!deployments.loading && !deploymentOptions.length && (
          // ux-baseline G2: the gate carries the action that resolves it. The
          // field is optional, so the evaluation still submits without one.
          <MessageBar intent="info">
            <MessageBarBody>
              <MessageBarTitle>No model deployments in this account</MessageBarTitle>
              An evaluation can run on a dataset alone; deploy a model to score generations against it.
              <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalXS }}>
                <Button as="a" href="/items/ai-foundry-hub/new" size="small">Deploy a model</Button>
              </div>
            </MessageBarBody>
          </MessageBar>
        ))}
        <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
          <Button appearance="primary" onClick={create} disabled={busy || !form.displayName || !form.datasetId}>{busy ? 'Submitting…' : 'Create evaluation'}</Button>
          {msg && <Caption1>{msg}</Caption1>}
        </div>
      </div>
      {selected && detail.data?.evaluation && (
        <div className={s.card}>
          <Subtitle2>{detail.data.evaluation.displayName || selected}</Subtitle2>
          <Caption1>Status: {detail.data.evaluation.status || '—'}</Caption1>
          {detail.data.evaluation.metrics && (
            <div className={s.tableWrap}>
              <Table size="small">
                <TableHeader><TableRow><TableHeaderCell>Metric</TableHeaderCell><TableHeaderCell>Value</TableHeaderCell></TableRow></TableHeader>
                <TableBody>{Object.entries(detail.data.evaluation.metrics).map(([k, v]) => (
                  <TableRow key={k}><TableCell className={s.cell}>{k}</TableCell><TableCell className={s.cell}>{String(v)}</TableCell></TableRow>
                ))}</TableBody>
              </Table>
            </div>
          )}
        </div>
      )}
    </div>
    {/* Same real location picker the Dataset editor uses — the ADLS Gen2
        browser AND the workspace-datastore browser, so an evaluation can
        target either address family (function declaration, hoisted — defined
        below this component). */}
    <DataUriPickDialog open={browseOpen} onClose={() => setBrowseOpen(false)}
      onPick={(uri) => { setForm((f) => ({ ...f, datasetId: uri })); setBrowseOpen(false); }} />
  </Shell>;
}

// =====================================================================
// 4. ContentSafetyEditor
// =====================================================================

// Azure AI Content Safety harm categories + the RAI content-filter source
// dimensions, grounded in the raiPolicies ARM schema (RaiPolicyContentFilter):
// each (category, source) pair carries an independent severity threshold.
const RAI_HARM_CATEGORIES = ['Hate', 'Sexual', 'Violence', 'Selfharm'] as const;
const RAI_SEVERITY: Array<'Low' | 'Medium' | 'High'> = ['Low', 'Medium', 'High'];
const RAI_SOURCES: Array<'Prompt' | 'Completion'> = ['Prompt', 'Completion'];

interface RaiFilterRow { name: string; source: 'Prompt' | 'Completion'; enabled: boolean; blocking: boolean; severityThreshold?: 'Low' | 'Medium' | 'High' }

/** Seed the four harm categories × {Prompt, Completion} at Medium/blocking. */
function defaultFilterRows(): RaiFilterRow[] {
  const rows: RaiFilterRow[] = [];
  for (const c of RAI_HARM_CATEGORIES) {
    for (const src of RAI_SOURCES) {
      rows.push({ name: c, source: src, enabled: true, blocking: true, severityThreshold: 'Medium' });
    }
  }
  return rows;
}

export function ContentSafetyEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [tab, setTab] = useState<'moderation' | 'filters' | 'blocklists'>('moderation');

  // ---- Moderation (live text/image analyze) ----
  const [gate, reloadGate] = useApi<{ policies: any[] }>('/api/items/content-safety');
  const [text, setText] = useState('');
  const [result, setResult] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [imgB64, setImgB64] = useState('');

  // ---- RAI content-filter policies (ARM) ----
  const [policies, reloadPolicies] = useApi<{ policies: any[] }>('/api/items/content-safety/rai-policies');
  const [polName, setPolName] = useState('');
  const [polBase, setPolBase] = useState('Microsoft.DefaultV2');
  const [filterRows, setFilterRows] = useState<RaiFilterRow[]>(defaultFilterRows());
  const [polBusy, setPolBusy] = useState(false);
  const [polMsg, setPolMsg] = useState<{ error?: string; hint?: string; notDeployed?: boolean; ok?: string } | null>(null);

  // ---- Custom blocklists (data-plane) ----
  const [blocklists, reloadBlocklists] = useApi<{ blocklists: any[] }>('/api/items/content-safety/blocklists');
  const [blName, setBlName] = useState('');
  const [blDesc, setBlDesc] = useState('');
  const [blBusy, setBlBusy] = useState(false);
  const [blMsg, setBlMsg] = useState<{ error?: string; hint?: string; notDeployed?: boolean; ok?: string } | null>(null);
  const [selectedBl, setSelectedBl] = useState<string | null>(null);
  const [items, setItems] = useState<{ loading: boolean; rows: any[]; error?: string }>({ loading: false, rows: [] });
  const [itemText, setItemText] = useState('');
  const [itemDesc, setItemDesc] = useState('');
  const [itemRegex, setItemRegex] = useState(false);

  // Content Safety is a tenant-level Azure AI Content Safety resource; the most
  // useful deep-link is the Content Safety Studio app at contentsafety.azure.com.
  const ribbon = useMemo(
    () => buildBaseRibbon(() => { reloadGate(); reloadPolicies(); reloadBlocklists(); }, 'https://contentsafety.cognitive.azure.com/'),
    [reloadGate, reloadPolicies, reloadBlocklists],
  );

  const analyze = async (kind: 'text' | 'image') => {
    setBusy(true); setResult(null);
    const body: any = { kind };
    if (kind === 'text') body.text = text;
    else body.imageBase64 = imgB64;
    const r = await clientFetch('/api/items/content-safety', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    setResult(j);
    setBusy(false);
  };

  const onFile = (f: File | undefined) => {
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const r = reader.result as string;
      setImgB64(r.replace(/^data:.*?;base64,/, ''));
    };
    reader.readAsDataURL(f);
  };

  const setRow = (i: number, patch: Partial<RaiFilterRow>) =>
    setFilterRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  // Load an existing policy into the editor form. System-managed (Microsoft
  // default) policies are read-only, so clear the name to force a clone under a
  // new user-managed name rather than attempting to overwrite the system policy.
  const editPolicy = (p: any) => {
    const readOnly = String(p.type || '').toLowerCase() === 'systemmanaged';
    setPolName(readOnly ? '' : (p.name || ''));
    setPolBase(p.basePolicyName || (readOnly ? p.name : '') || '');
    const rows: RaiFilterRow[] = (p.contentFilters || []).map((f: any) => ({
      name: f.name, source: f.source || 'Prompt', enabled: f.enabled !== false,
      blocking: f.blocking !== false, severityThreshold: f.severityThreshold,
    }));
    setFilterRows(rows.length ? rows : defaultFilterRows());
    setPolMsg(null);
    setTab('filters');
  };

  const savePolicy = async () => {
    if (!polName.trim()) { setPolMsg({ error: 'Policy name is required.' }); return; }
    setPolBusy(true); setPolMsg(null);
    const j = await postJson('/api/items/content-safety/rai-policies', {
      name: polName.trim(),
      basePolicyName: polBase.trim() || undefined,
      contentFilters: filterRows,
    });
    setPolBusy(false);
    if (j.ok) { setPolMsg({ ok: `Saved policy "${polName.trim()}".` }); reloadPolicies(); }
    else setPolMsg({ error: j.error, hint: j.hint, notDeployed: j.notDeployed });
  };

  const deletePolicy = async (name: string) => {
    setPolBusy(true); setPolMsg(null);
    const r = await clientFetch(`/api/items/content-safety/rai-policies?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
    const j = await r.json();
    setPolBusy(false);
    if (j.ok) { setPolMsg({ ok: `Deleted policy "${name}".` }); reloadPolicies(); }
    else setPolMsg({ error: j.error, hint: j.hint, notDeployed: j.notDeployed });
  };

  const loadItems = useCallback(async (name: string) => {
    setItems({ loading: true, rows: [] });
    const r = await clientFetch(`/api/items/content-safety/blocklists/items?name=${encodeURIComponent(name)}`);
    const j = await r.json();
    if (j.ok) setItems({ loading: false, rows: j.items || [] });
    else setItems({ loading: false, rows: [], error: j.error });
  }, []);

  useEffect(() => { if (selectedBl) loadItems(selectedBl); }, [selectedBl, loadItems]);

  const saveBlocklist = async () => {
    if (!blName.trim()) { setBlMsg({ error: 'Blocklist name is required.' }); return; }
    setBlBusy(true); setBlMsg(null);
    const j = await postJson('/api/items/content-safety/blocklists', { name: blName.trim(), description: blDesc.trim() || undefined });
    setBlBusy(false);
    if (j.ok) { setBlMsg({ ok: `Saved blocklist "${blName.trim()}".` }); setBlName(''); setBlDesc(''); reloadBlocklists(); }
    else setBlMsg({ error: j.reason || j.error, hint: j.hint, notDeployed: j.notDeployed });
  };

  const deleteBlocklist = async (name: string) => {
    setBlBusy(true); setBlMsg(null);
    const r = await clientFetch(`/api/items/content-safety/blocklists?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
    const j = await r.json();
    setBlBusy(false);
    if (j.ok) { setBlMsg({ ok: `Deleted blocklist "${name}".` }); if (selectedBl === name) setSelectedBl(null); reloadBlocklists(); }
    else setBlMsg({ error: j.reason || j.error, hint: j.hint, notDeployed: j.notDeployed });
  };

  const addItem = async () => {
    if (!selectedBl || !itemText.trim()) return;
    setBlBusy(true); setBlMsg(null);
    const j = await postJson(`/api/items/content-safety/blocklists/items?name=${encodeURIComponent(selectedBl)}`, {
      items: [{ text: itemText.trim(), description: itemDesc.trim() || undefined, isRegex: itemRegex }],
    });
    setBlBusy(false);
    if (j.ok) { setItemText(''); setItemDesc(''); setItemRegex(false); loadItems(selectedBl); }
    else setBlMsg({ error: j.reason || j.error, hint: j.hint, notDeployed: j.notDeployed });
  };

  const removeItem = async (itemId: string) => {
    if (!selectedBl) return;
    setBlBusy(true); setBlMsg(null);
    const r = await clientFetch(`/api/items/content-safety/blocklists/items?name=${encodeURIComponent(selectedBl)}&id=${encodeURIComponent(itemId)}`, { method: 'DELETE' });
    const j = await r.json();
    setBlBusy(false);
    if (j.ok) loadItems(selectedBl);
    else setBlMsg({ error: j.reason || j.error, hint: j.hint, notDeployed: j.notDeployed });
  };

  return <Shell item={item} id={id} ribbon={ribbon}>
    <div className={s.pad}>
      <SectionHead icon={<ShieldTask20Regular />}>Content Safety</SectionHead>
      <Caption1>Live text &amp; image moderation, real RAI content-filter policies (per-category severity thresholds), and custom term/regex blocklists against the Azure AI Content Safety harm categories (hate, self-harm, sexual, violence).</Caption1>

      <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as typeof tab)}>
        <Tab value="moderation">Moderation</Tab>
        <Tab value="filters">Content filters</Tab>
        <Tab value="blocklists">Blocklists</Tab>
      </TabList>

      {/* ---- Moderation ---- */}
      {tab === 'moderation' && (
        gate.error
          ? <ErrorBar msg={gate.error} hint={gate.hint} notDeployed={gate.notDeployed} />
          : (
            <>
              <div className={s.card}>
                <Subtitle2>Text moderation</Subtitle2>
                <Textarea value={text} onChange={(_, d) => setText(d.value)} resize="vertical" rows={4} placeholder="Paste text to evaluate…" />
                <Button appearance="primary" onClick={() => analyze('text')} disabled={busy || !text}>Analyze text</Button>
              </div>
              <div className={s.card}>
                <Subtitle2>Image moderation</Subtitle2>
                <input type="file" accept="image/*" onChange={(e) => onFile(e.target.files?.[0])} />
                <Button appearance="primary" onClick={() => analyze('image')} disabled={busy || !imgB64}>Analyze image</Button>
              </div>
              {result && (result.ok
                ? <pre className={s.monaco} style={{ maxHeight: 420 }}>{JSON.stringify(result.result, null, 2)}</pre>
                : <ErrorBar msg={result.error} hint={result.hint} notDeployed={result.notDeployed} />)}
            </>
          )
      )}

      {/* ---- RAI content-filter policies ---- */}
      {tab === 'filters' && (
        gate.error
          ? <ErrorBar msg={gate.error} hint={gate.hint} notDeployed={gate.notDeployed} />
          : (
            <>
              <div className={s.card}>
                <div className={s.toolbar}>
                  <Subtitle2>Content-filter policies</Subtitle2>
                  <Button size="small" onClick={reloadPolicies}>Reload</Button>
                </div>
                <Caption1>Responsible-AI content filters on the model-hosting account (Microsoft.CognitiveServices/accounts/raiPolicies). Each category has an independent severity threshold per source — these are the real persisted policy values used by your model deployments.</Caption1>
                {policies.loading ? <TableSkeleton /> : policies.error ? <ErrorBar msg={policies.error} hint={policies.hint} notDeployed={policies.notDeployed} /> : (
                  <div className={s.tableWrap}>
                    <Table size="small" aria-label="RAI policies">
                      <TableHeader><TableRow>
                        <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell>
                        <TableHeaderCell>Base</TableHeaderCell><TableHeaderCell>Filters</TableHeaderCell>
                        <TableHeaderCell>Blocklists</TableHeaderCell><TableHeaderCell>Actions</TableHeaderCell>
                      </TableRow></TableHeader>
                      <TableBody>
                        {(policies.data?.policies || []).map((p: any) => {
                          const readOnly = String(p.type || '').toLowerCase() === 'systemmanaged';
                          return (
                            <TableRow key={p.name}>
                              <TableCell className={s.cell}>{p.name}</TableCell>
                              <TableCell className={s.cell}>{readOnly ? <Badge color="informative">System</Badge> : <Badge color="brand">User</Badge>}</TableCell>
                              <TableCell className={s.cell}>{p.basePolicyName || '—'}</TableCell>
                              <TableCell className={s.cell}>{(p.contentFilters || []).length}</TableCell>
                              <TableCell className={s.cell}>{(p.customBlocklists || []).length}</TableCell>
                              <TableCell className={s.cell}>
                                <Button size="small" appearance="subtle" onClick={() => editPolicy(p)}>{readOnly ? 'Clone' : 'Edit'}</Button>
                                {!readOnly && <Button size="small" appearance="subtle" disabled={polBusy} onClick={() => deletePolicy(p.name)}>Delete</Button>}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                        {(policies.data?.policies || []).length === 0 && (
                          <TableRow><TableCell className={s.cell}>No content-filter policies yet.</TableCell></TableRow>
                        )}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>

              <div className={s.card}>
                <Subtitle2>Create / edit policy</Subtitle2>
                <div className={s.toolbar}>
                  <Field label="Policy name"><Input value={polName} onChange={(_, d) => setPolName(d.value)} placeholder="my-content-filter" /></Field>
                  <Field label="Base policy"><Input value={polBase} onChange={(_, d) => setPolBase(d.value)} placeholder="Microsoft.DefaultV2" /></Field>
                </div>
                <div className={s.tableWrap}>
                  <Table size="small" aria-label="Content filters">
                    <TableHeader><TableRow>
                      <TableHeaderCell>Category</TableHeaderCell><TableHeaderCell>Source</TableHeaderCell>
                      <TableHeaderCell>Enabled</TableHeaderCell><TableHeaderCell>Blocking</TableHeaderCell>
                      <TableHeaderCell>Severity threshold</TableHeaderCell>
                    </TableRow></TableHeader>
                    <TableBody>
                      {filterRows.map((r, i) => (
                        <TableRow key={`${r.name}-${r.source}-${i}`}>
                          <TableCell className={s.cell}>{r.name}</TableCell>
                          <TableCell className={s.cell}>{r.source}</TableCell>
                          <TableCell className={s.cell}><Checkbox checked={r.enabled} onChange={(_, d) => setRow(i, { enabled: !!d.checked })} /></TableCell>
                          <TableCell className={s.cell}><Checkbox checked={r.blocking} onChange={(_, d) => setRow(i, { blocking: !!d.checked })} /></TableCell>
                          <TableCell className={s.cell}>
                            <Dropdown
                              size="small"
                              selectedOptions={r.severityThreshold ? [r.severityThreshold] : []}
                              value={r.severityThreshold || ''}
                              disabled={!r.enabled}
                              onOptionSelect={(_, d) => setRow(i, { severityThreshold: d.optionValue as RaiFilterRow['severityThreshold'] })}
                            >
                              {RAI_SEVERITY.map((sv) => <Option key={sv} value={sv}>{sv}</Option>)}
                            </Dropdown>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <div className={s.toolbar}>
                  <Button appearance="primary" disabled={polBusy || !polName.trim()} onClick={savePolicy}>Save policy</Button>
                  <Button disabled={polBusy} onClick={() => { setPolName(''); setPolBase('Microsoft.DefaultV2'); setFilterRows(defaultFilterRows()); setPolMsg(null); }}>Reset</Button>
                </div>
                {polMsg?.ok && <MessageBar intent="success"><MessageBarBody>{polMsg.ok}</MessageBarBody></MessageBar>}
                {polMsg?.error && <ErrorBar msg={polMsg.error} hint={polMsg.hint} notDeployed={polMsg.notDeployed} />}
              </div>
            </>
          )
      )}

      {/* ---- Custom blocklists ---- */}
      {tab === 'blocklists' && (
        <>
          <div className={s.card}>
            <div className={s.toolbar}>
              <Subtitle2>Custom blocklists</Subtitle2>
              <Button size="small" onClick={reloadBlocklists}>Reload</Button>
            </div>
            <Caption1>Custom term / regex blocklists on the Content Safety data-plane. Attach one to a content-filter policy (Content filters tab) to enforce it. Max 10,000 terms total across all lists; 128 chars per term.</Caption1>
            {blocklists.loading ? <TableSkeleton /> : blocklists.error ? <ErrorBar msg={blocklists.error} hint={blocklists.hint} notDeployed={blocklists.notDeployed} /> : (
              <div className={s.tableWrap}>
                <Table size="small" aria-label="Blocklists">
                  <TableHeader><TableRow>
                    <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Description</TableHeaderCell><TableHeaderCell>Actions</TableHeaderCell>
                  </TableRow></TableHeader>
                  <TableBody>
                    {(blocklists.data?.blocklists || []).map((b: any) => (
                      <TableRow key={b.blocklistName} style={{ background: selectedBl === b.blocklistName ? tokens.colorNeutralBackground2 : undefined }}>
                        <TableCell className={s.cell}>{b.blocklistName}</TableCell>
                        <TableCell className={s.cell}>{b.description || '—'}</TableCell>
                        <TableCell className={s.cell}>
                          <Button size="small" appearance="subtle" onClick={() => setSelectedBl(b.blocklistName)}>Items</Button>
                          <Button size="small" appearance="subtle" disabled={blBusy} onClick={() => deleteBlocklist(b.blocklistName)}>Delete</Button>
                        </TableCell>
                      </TableRow>
                    ))}
                    {(blocklists.data?.blocklists || []).length === 0 && (
                      <TableRow><TableCell className={s.cell}>No blocklists yet.</TableCell></TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>

          <div className={s.card}>
            <Subtitle2>Create / update blocklist</Subtitle2>
            <div className={s.toolbar}>
              <Field label="Name"><Input value={blName} onChange={(_, d) => setBlName(d.value)} placeholder="my-blocklist" /></Field>
              <Field label="Description"><Input value={blDesc} onChange={(_, d) => setBlDesc(d.value)} placeholder="(optional)" /></Field>
              <Button appearance="primary" disabled={blBusy || !blName.trim()} onClick={saveBlocklist}>Save blocklist</Button>
            </div>
            {blMsg?.ok && <MessageBar intent="success"><MessageBarBody>{blMsg.ok}</MessageBarBody></MessageBar>}
            {blMsg?.error && <ErrorBar msg={blMsg.error} hint={blMsg.hint} notDeployed={blMsg.notDeployed} />}
          </div>

          {selectedBl && (
            <div className={s.card}>
              <div className={s.toolbar}>
                <Subtitle2>Items · {selectedBl}</Subtitle2>
                <Button size="small" onClick={() => loadItems(selectedBl)}>Reload</Button>
                <Button size="small" appearance="subtle" onClick={() => setSelectedBl(null)}>Close</Button>
              </div>
              <div className={s.toolbar}>
                <Field label="Term / pattern"><Input value={itemText} onChange={(_, d) => setItemText(d.value)} placeholder="term to block" /></Field>
                <Field label="Description"><Input value={itemDesc} onChange={(_, d) => setItemDesc(d.value)} placeholder="(optional)" /></Field>
                <Checkbox label="Regex" checked={itemRegex} onChange={(_, d) => setItemRegex(!!d.checked)} />
                <Button appearance="primary" disabled={blBusy || !itemText.trim()} onClick={addItem}>Add item</Button>
              </div>
              {items.loading ? <TableSkeleton rows={3} /> : items.error ? <ErrorBar msg={items.error} /> : (
                <div className={s.tableWrap}>
                  <Table size="small" aria-label="Blocklist items">
                    <TableHeader><TableRow>
                      <TableHeaderCell>Term</TableHeaderCell><TableHeaderCell>Regex</TableHeaderCell>
                      <TableHeaderCell>Description</TableHeaderCell><TableHeaderCell>Actions</TableHeaderCell>
                    </TableRow></TableHeader>
                    <TableBody>
                      {items.rows.map((it: any) => (
                        <TableRow key={it.blocklistItemId}>
                          <TableCell className={s.cell}>{it.text}</TableCell>
                          <TableCell className={s.cell}>{it.isRegex ? <Badge color="warning">regex</Badge> : '—'}</TableCell>
                          <TableCell className={s.cell}>{it.description || '—'}</TableCell>
                          <TableCell className={s.cell}><Button size="small" appearance="subtle" disabled={blBusy} onClick={() => removeItem(it.blocklistItemId)}>Remove</Button></TableCell>
                        </TableRow>
                      ))}
                      {items.rows.length === 0 && (
                        <TableRow><TableCell className={s.cell}>No items in this blocklist.</TableCell></TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  </Shell>;
}

// =====================================================================
// 5. TracingEditor
// =====================================================================

interface TraceSpan { id: string; parentId?: string; name?: string; kind?: string; timestamp?: string; duration?: number; success?: boolean; resultCode?: string; genAiModel?: string; inputTokens?: number; outputTokens?: number }

/** Build an ordered, depth-tagged flat list from a span set keyed by parentId. */
function buildSpanTree(spans: TraceSpan[]): { span: TraceSpan; depth: number }[] {
  const byParent = new Map<string, TraceSpan[]>();
  const ids = new Set(spans.map((s) => s.id));
  for (const sp of spans) {
    const key = sp.parentId && ids.has(sp.parentId) ? sp.parentId : '__root__';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key)!.push(sp);
  }
  const out: { span: TraceSpan; depth: number }[] = [];
  const walk = (key: string, depth: number) => {
    const kids = (byParent.get(key) || []).sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    for (const k of kids) { out.push({ span: k, depth }); walk(k.id, depth + 1); }
  };
  walk('__root__', 0);
  // Any spans whose parent wasn't captured fall under root via the byParent key.
  return out;
}

export function TracingEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [hours, setHours] = useState(24);
  const [op, setOp] = useState('');
  const url = `/api/items/tracing?hours=${hours}${op ? `&operation=${encodeURIComponent(op)}` : ''}`;
  const [state, reload] = useApi<{ traces: any[] }>(url, [hours, op]);

  // Drill: select a trace (operation_Id) → fetch its full span tree.
  const [traceId, setTraceId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ loading: boolean; spans: TraceSpan[]; error?: string; hint?: string; notDeployed?: boolean }>({ loading: false, spans: [] });

  const loadDetail = useCallback(async (tid: string) => {
    setDetail({ loading: true, spans: [] });
    try {
      const r = await clientFetch(`/api/items/tracing/${encodeURIComponent(tid)}`);
      const j = await r.json();
      if (!j.ok) { setDetail({ loading: false, spans: [], error: j.error, hint: j.hint, notDeployed: j.notDeployed }); return; }
      setDetail({ loading: false, spans: Array.isArray(j.spans) ? j.spans : [] });
    } catch (e: any) { setDetail({ loading: false, spans: [], error: e?.message || String(e) }); }
  }, []);

  useEffect(() => { if (traceId) loadDetail(traceId); else setDetail({ loading: false, spans: [] }); }, [traceId, loadDetail]);

  const ribbon = useMemo(
    () => buildBaseRibbon(reload, 'https://ai.azure.com/tracing'),
    [reload],
  );

  const tree = useMemo(() => buildSpanTree(detail.spans), [detail.spans]);

  return <Shell item={item} id={id} ribbon={ribbon}>
    <div className={s.pad}>
      <SectionHead icon={<ChartMultiple20Regular />}>Foundry traces</SectionHead>
      <Caption1>GenAI traces from the hub’s Application Insights. Click a trace to drill into its full span tree (model calls, tool calls, token usage).</Caption1>
      <div className={s.toolbar}>
        <Field label="Window (hrs)"><Input type="number" value={String(hours)} onChange={(_, d) => setHours(Number(d.value) || 24)} /></Field>
        <Field label="Operation"><Input value={op} onChange={(_, d) => setOp(d.value)} placeholder="(any)" /></Field>
        <Button onClick={reload}>Reload</Button>
      </div>
      {state.loading ? <TableSkeleton rows={6} /> : state.error ? <ErrorBar msg={state.error} hint={state.hint} notDeployed={state.notDeployed} /> : (state.data?.traces || []).length === 0 ? (
        <EmptyState icon={<ChartMultiple20Regular />} title="No traces in this window"
          body="No GenAI traces were captured in the selected time window. Widen the window or run a flow/agent to generate traces, then reload." />
      ) : (
        <div className={s.tableWrap}>
          <Table size="small">
            <TableHeader><TableRow>
              <TableHeaderCell>Time</TableHeaderCell><TableHeaderCell>Operation</TableHeaderCell>
              <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Duration (ms)</TableHeaderCell>
              <TableHeaderCell>Success</TableHeaderCell><TableHeaderCell>Result</TableHeaderCell>
              <TableHeaderCell>Trace</TableHeaderCell>
            </TableRow></TableHeader>
            <TableBody>
              {(state.data?.traces || []).map((t: any, i: number) => (
                <TableRow key={i} style={{ background: traceId && traceId === t.operationId ? tokens.colorNeutralBackground2 : undefined }}>
                  <TableCell className={s.cell}>{t.timestamp}</TableCell>
                  <TableCell className={s.cell}>{t.operationName || '—'}</TableCell>
                  <TableCell className={s.cell}>{t.name || '—'}</TableCell>
                  <TableCell className={s.cell}>{t.duration ?? '—'}</TableCell>
                  <TableCell className={s.cell}>{t.success === false ? <Badge color="danger">false</Badge> : t.success === true ? <Badge color="success">true</Badge> : '—'}</TableCell>
                  <TableCell className={s.cell}>{t.resultCode || '—'}</TableCell>
                  <TableCell className={s.cell}>
                    {t.operationId ? <Button size="small" appearance="subtle" onClick={() => setTraceId(t.operationId)}>View spans</Button> : '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {traceId && (
        <>
          <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalM }}>
            <SectionHead icon={<FlowchartCircle20Regular />}>Span tree · {traceId.slice(0, 16)}…</SectionHead>
            <Button size="small" onClick={() => loadDetail(traceId)}>Reload spans</Button>
            <Button size="small" appearance="subtle" onClick={() => setTraceId(null)}>Close</Button>
          </div>
          {detail.loading ? <TableSkeleton rows={4} /> : detail.error ? <ErrorBar msg={detail.error} hint={detail.hint} notDeployed={detail.notDeployed} /> : tree.length === 0 ? (
            <EmptyState icon={<FlowchartCircle20Regular />} title="No spans for this trace"
              body="This trace did not record any spans, or they have not yet been ingested into Application Insights. Reload spans to retry." />
          ) : (
            <div className={s.tableWrap}>
              <Table size="small" aria-label="Span tree">
                <TableHeader><TableRow>
                  <TableHeaderCell>Span</TableHeaderCell><TableHeaderCell>Kind</TableHeaderCell>
                  <TableHeaderCell>Model</TableHeaderCell><TableHeaderCell>Tokens (in/out)</TableHeaderCell>
                  <TableHeaderCell>Duration (ms)</TableHeaderCell><TableHeaderCell>Success</TableHeaderCell>
                </TableRow></TableHeader>
                <TableBody>
                  {tree.map(({ span, depth }) => (
                    <TableRow key={span.id}>
                      <TableCell className={s.cell} style={{ paddingLeft: 8 + depth * 16 }}>
                        {depth > 0 ? '↳ ' : ''}{span.name || span.id}
                      </TableCell>
                      <TableCell className={s.cell}>{span.kind || '—'}</TableCell>
                      <TableCell className={s.cell}>{span.genAiModel || '—'}</TableCell>
                      <TableCell className={s.cell}>{span.inputTokens !== undefined || span.outputTokens !== undefined ? `${span.inputTokens ?? '—'} / ${span.outputTokens ?? '—'}` : '—'}</TableCell>
                      <TableCell className={s.cell}>{span.duration ?? '—'}</TableCell>
                      <TableCell className={s.cell}>{span.success === false ? <Badge color="danger">false</Badge> : span.success === true ? <Badge color="success">true</Badge> : '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}
    </div>
  </Shell>;
}

// =====================================================================
// 6. AiSearchIndexEditor
// =====================================================================

// Helper: post JSON to a route, content-type-guarded so an HTML error page from
// a proxy never throws an opaque "Unexpected token <" in the editor.
async function postJson(url: string, body?: unknown): Promise<any> {
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('json')) {
    const t = await r.text();
    return { ok: false, error: `HTTP ${r.status}: ${t.slice(0, 200) || r.statusText}` };
  }
  return withServerReason(await r.json());
}

/**
 * Bind picker — renders whenever the item is unbound (412), AI Search isn't
 * provisioned (notDeployed), or the operator explicitly re-binds. Lists REAL
 * indexes on the service for "bind to existing"; supports "create new + bind".
 * The full editor surface still renders below this; this is an HONEST gate.
 */
function AiSearchBindPicker({ id, onBound }: { id: string; onBound: () => void }) {
  const s = useStyles();
  const [state, reload] = useApi<{ bound: string | null; service: string | null; indexes: { name: string; fieldCount: number }[]; listError?: string; notDeployed?: boolean }>(
    `/api/items/ai-search-index/${encodeURIComponent(id)}/bind`,
  );
  const [pick, setPick] = useState('');
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  const bindExisting = async () => {
    if (!pick) { setMsg({ intent: 'error', text: 'Pick an index to bind.' }); return; }
    setBusy(true); setMsg(null);
    const j = await postJson(`/api/items/ai-search-index/${encodeURIComponent(id)}/bind`, { indexName: pick });
    setBusy(false);
    if (!j.ok) setMsg({ intent: 'error', text: j.error || 'Bind failed' });
    else { setMsg({ intent: 'success', text: `Bound to index ${pick}` }); onBound(); }
  };

  const createAndBind = async () => {
    if (!newName) { setMsg({ intent: 'error', text: 'Enter a new index name.' }); return; }
    setBusy(true); setMsg(null);
    const j = await postJson(`/api/items/ai-search-index/${encodeURIComponent(id)}/bind`, { create: true, indexName: newName });
    setBusy(false);
    if (!j.ok) setMsg({ intent: 'error', text: j.error || 'Create failed' });
    else { setMsg({ intent: 'success', text: `Created + bound index ${newName}` }); onBound(); }
  };

  const indexes = state.data?.indexes || [];
  return (
    <div className={s.card}>
      <Subtitle2>Bind this item to an Azure AI Search index</Subtitle2>
      <Caption1>
        A Loom AI Search item maps to one real index on your search service
        {state.data?.service ? <> (<code>{state.data.service}</code>)</> : null}. Pick an existing
        index or create a new one — every tab below then manages that real index.
      </Caption1>
      {/* G2 — was a BARE remediation bar naming LOOM_AI_SEARCH_SERVICE with no
          in-product action. `svc-aisearch` is a registered gate carrying
          `fixit:{kind:'resource-picker'}` and already lists this surface
          (gates/registry/azure-services.ts:79), so it renders through the shared
          HonestGate: same env var, plus the bicep module + both role names from
          ENV_CHECKS, plus the Fix-it wizard and a Recheck that re-reads the bind
          route. `detail` keeps the route's listError and falls through to the
          registry remediation when there is none — what the `||` here did.
          Precedent: components/ai-search/ai-search-tree.tsx:772. */}
      {state.data?.notDeployed && (
        <HonestGate
          gateId="svc-aisearch"
          surface="AI Search index binding"
          missing={['LOOM_AI_SEARCH_SERVICE']}
          detail={state.data.listError || undefined}
          onResolved={reload}
        />
      )}
      {state.data?.listError && !state.data?.notDeployed && <ErrorBar msg={state.data.listError} />}
      <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
        <Field label="Existing index">
          <Dropdown value={pick} selectedOptions={pick ? [pick] : []}
            placeholder={state.loading ? 'Loading…' : (indexes.length ? 'Select an index' : 'No indexes on service')}
            onOptionSelect={(_, d) => d.optionValue && setPick(d.optionValue)}>
            {indexes.map((i) => (<Option key={i.name} value={i.name}>{`${i.name} (${i.fieldCount} fields)`}</Option>))}
          </Dropdown>
        </Field>
        <Button appearance="primary" disabled={busy || !pick} onClick={bindExisting}>Bind</Button>
        <Button onClick={reload} disabled={busy}>Refresh list</Button>
      </div>
      <div className={s.toolbar}>
        <Field label="Or create new index">
          <Input value={newName} onChange={(_, d) => setNewName(d.value)} placeholder="my-index (lowercase, dashes)" />
        </Field>
        <Button disabled={busy || !newName} onClick={createAndBind}>Create + bind</Button>
      </div>
      {msg && <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar>}
    </div>
  );
}

/**
 * PUT a patched index definition (merge `patch` onto `idx`) via the index route
 * the editor uses (navigator by-name OR item route). Returns the parsed JSON.
 */
async function putIndexDefinition(indexBase: string, definition: any): Promise<any> {
  const r = await fetch(indexBase, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ definition }),
  });
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : { ok: false, error: `HTTP ${r.status}` };
}

/**
 * Semantic configuration designer — the visual builder for
 * index.semantic.configurations[]. Each config prioritizes a title field, up to
 * 3 content fields, and up to 5 keyword fields (constrained to searchable string
 * fields). Save issues a real PUT /indexes/{name} merging the section onto the
 * live definition. Parity with the portal's "Semantic configurations" pane.
 */
function SemanticConfigDesigner({
  idx, indexBase, onSaved,
}: { idx: any; indexBase: string; onSaved: () => void }) {
  const s = useStyles();
  const eligible = useMemo(() => semanticEligibleFieldNames(idx), [idx]);
  const [configs, setConfigs] = useState<SemanticConfig[]>(() => parseSemanticSection(idx));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  // Re-sync when the underlying index reloads.
  useEffect(() => { setConfigs(parseSemanticSection(idx)); setDirty(false); setMsg(null); }, [idx]);

  const patch = (i: number, next: SemanticConfig) => {
    setConfigs((cs) => cs.map((c, n) => (n === i ? next : c))); setDirty(true);
  };
  const addConfig = () => {
    setConfigs((cs) => [...cs, { name: `semantic-config-${cs.length + 1}`, prioritizedFields: { prioritizedContentFields: [], prioritizedKeywordsFields: [] } }]);
    setDirty(true);
  };
  const removeConfig = (i: number) => { setConfigs((cs) => cs.filter((_, n) => n !== i)); setDirty(true); };

  const setContentField = (ci: number, slot: number, val: string) => {
    const c = configs[ci];
    const arr = [...(c.prioritizedFields.prioritizedContentFields || [])];
    if (val) arr[slot] = { fieldName: val }; else arr.splice(slot, 1);
    patch(ci, { ...c, prioritizedFields: { ...c.prioritizedFields, prioritizedContentFields: arr.filter((x) => x?.fieldName) } });
  };
  const setKeywordField = (ci: number, slot: number, val: string) => {
    const c = configs[ci];
    const arr = [...(c.prioritizedFields.prioritizedKeywordsFields || [])];
    if (val) arr[slot] = { fieldName: val }; else arr.splice(slot, 1);
    patch(ci, { ...c, prioritizedFields: { ...c.prioritizedFields, prioritizedKeywordsFields: arr.filter((x) => x?.fieldName) } });
  };

  const save = async () => {
    if (configs.some((c) => !c.name.trim())) { setMsg({ intent: 'error', text: 'Every semantic configuration needs a name.' }); return; }
    setSaving(true); setMsg(null);
    const definition = { ...idx, semantic: buildSemanticSection(configs) };
    const j = await putIndexDefinition(indexBase, definition);
    setSaving(false);
    if (!j.ok) setMsg({ intent: 'error', text: j.error || 'Save failed' });
    else { setMsg({ intent: 'success', text: 'Semantic configurations saved (PUT /indexes).' }); setDirty(false); onSaved(); }
  };

  const contentPicker = (ci: number, slot: number, value: string) => (
    <Dropdown size="small" value={value} selectedOptions={value ? [value] : []} placeholder="(none)" aria-label={`semantic-${ci}-content-${slot}`}
      onOptionSelect={(_, d) => setContentField(ci, slot, d.optionValue || '')}>
      <Option value="">(none)</Option>
      {eligible.map((f) => (<Option key={f} value={f}>{f}</Option>))}
    </Dropdown>
  );
  const keywordPicker = (ci: number, slot: number, value: string) => (
    <Dropdown size="small" value={value} selectedOptions={value ? [value] : []} placeholder="(none)" aria-label={`semantic-${ci}-keyword-${slot}`}
      onOptionSelect={(_, d) => setKeywordField(ci, slot, d.optionValue || '')}>
      <Option value="">(none)</Option>
      {eligible.map((f) => (<Option key={f} value={f}>{f}</Option>))}
    </Dropdown>
  );

  return (
    <div className={s.card}>
      <div className={s.toolbar}>
        <Subtitle2>Semantic configurations ({configs.length})</Subtitle2>
        <Button size="small" onClick={addConfig} disabled={!eligible.length}>＋ Add configuration</Button>
      </div>
      <Caption1>
        A semantic configuration ranks results by prioritizing a title, content, and keyword fields for the L2
        semantic re-ranker. Fields are constrained to searchable <code>Edm.String</code> fields. Save issues a real
        PUT /indexes/{idx.name}. (The service is provisioned with <code>semanticSearch: standard</code>.)
      </Caption1>
      {!eligible.length && (
        <MessageBar intent="warning"><MessageBarBody>
          <MessageBarTitle>No searchable string fields</MessageBarTitle>
          Add at least one searchable <code>Edm.String</code> field in the Fields designer before authoring a semantic configuration.
        </MessageBarBody></MessageBar>
      )}
      {eligible.length > 0 && configs.length === 0 && (
        <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
          No semantic configurations yet. Add one to enable the L2 semantic re-ranker on queries.
        </Caption1>
      )}
      {configs.map((c, ci) => (
        <div key={ci} className={s.card} style={{ marginTop: tokens.spacingVerticalS }}>
          <div className={s.toolbar}>
            <Field label="Name" style={{ minWidth: 220 }}>
              <Input size="small" value={c.name} aria-label={`semantic-${ci}-name`}
                onChange={(_, d) => patch(ci, { ...c, name: d.value })} placeholder="my-semantic-config" />
            </Field>
            <Button size="small" appearance="subtle" onClick={() => removeConfig(ci)} aria-label={`semantic-${ci}-delete`}>Delete</Button>
          </div>
          <div className={s.optGrid}>
            <span>Title field</span>
            <Dropdown size="small" value={c.prioritizedFields.titleField?.fieldName || ''} selectedOptions={c.prioritizedFields.titleField?.fieldName ? [c.prioritizedFields.titleField.fieldName] : []}
              placeholder="(none)" aria-label={`semantic-${ci}-title`}
              onOptionSelect={(_, d) => patch(ci, { ...c, prioritizedFields: { ...c.prioritizedFields, titleField: d.optionValue ? { fieldName: d.optionValue } : undefined } })}>
              <Option value="">(none)</Option>
              {eligible.map((f) => (<Option key={f} value={f}>{f}</Option>))}
            </Dropdown>
            <span>Content fields (up to 3)</span>
            <div style={{ display: 'flex', gap: tokens.spacingHorizontalXS, flexWrap: 'wrap' }}>
              {[0, 1, 2].map((slot) => contentPicker(ci, slot, c.prioritizedFields.prioritizedContentFields?.[slot]?.fieldName || ''))}
            </div>
            <span>Keyword fields (up to 5)</span>
            <div style={{ display: 'flex', gap: tokens.spacingHorizontalXS, flexWrap: 'wrap' }}>
              {[0, 1, 2, 3, 4].map((slot) => keywordPicker(ci, slot, c.prioritizedFields.prioritizedKeywordsFields?.[slot]?.fieldName || ''))}
            </div>
          </div>
        </div>
      ))}
      <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
        <Button appearance="primary" disabled={saving || !dirty} onClick={save}>{saving ? 'Saving…' : 'Save semantic configuration'}</Button>
        {dirty && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>Unsaved changes</Caption1>}
      </div>
      {msg && <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar>}
    </div>
  );
}

/**
 * Vector search designer — the visual builder for index.vectorSearch
 * (algorithms[] + profiles[]). Algorithms are hnsw (graph, with m /
 * efConstruction / efSearch / metric) or exhaustiveKnn (brute force, metric
 * only). Profiles bind a name to an algorithm. Save issues a real PUT
 * /indexes/{name}. Parity with the portal's vector-profile authoring.
 */
// EXPORTED for `__tests__/foundry-picker-failure-paths-4313.test.tsx`, which
// drives the vectorizer endpoint control against a FAILING /api/foundry/accounts.
// Reaching it through AiSearchIndexEditor would require a live service tree +
// index selection first, so the spec would be testing the tree, not this.
export function VectorSearchDesigner({
  idx, indexBase, onSaved,
}: { idx: any; indexBase: string; onSaved: () => void }) {
  const s = useStyles();
  const parsed = useMemo(() => parseVectorSearchSection(idx), [idx]);
  const [algorithms, setAlgorithms] = useState<VectorAlgorithm[]>(parsed.algorithms);
  const [profiles, setProfiles] = useState<VectorProfile[]>(parsed.profiles);
  const [vectorizers, setVectorizers] = useState<Vectorizer[]>(parsed.vectorizers);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    const p = parseVectorSearchSection(idx);
    setAlgorithms(p.algorithms); setProfiles(p.profiles); setVectorizers(p.vectorizers); setDirty(false); setMsg(null);
  }, [idx]);

  const algoNames = useMemo(() => algorithms.map((a) => a.name).filter(Boolean), [algorithms]);
  const vecNames = useMemo(() => vectorizers.map((v) => v.name).filter(Boolean), [vectorizers]);

  // AUTO-BIND (#3543, boy-scout on this file) — the vectorizer's Azure OpenAI
  // endpoint was a hand-typed `https://<name>.openai.azure.com`. Loom already
  // enumerates those accounts (ARM Accounts_List) for the Foundry hub picker,
  // so it is CHOSEN. A saved endpoint outside the discovered list stays
  // selectable so an index written elsewhere still shows its real value.
  const [aoaiAccounts, reloadAoaiAccounts] = useApi<{ accounts: { name: string; endpoint?: string }[] }>('/api/foundry/accounts');
  const aoaiEndpoints = useMemo(() => {
    const rows = (aoaiAccounts.data?.accounts || [])
      .filter((a) => typeof a.endpoint === 'string' && a.endpoint)
      .map((a) => ({ uri: String(a.endpoint), label: `${a.name} · ${a.endpoint}` }));
    for (const v of vectorizers) {
      const cur = v.azureOpenAIParameters?.resourceUri;
      if (cur && !rows.some((r) => r.uri === cur)) rows.push({ uri: cur, label: `${cur} · not in this subscription` });
    }
    return rows;
  }, [aoaiAccounts.data, vectorizers]);

  // R7 — AN EMPTY LIST AND A FAILED CALL ARE DIFFERENT FACTS. `/api/foundry/accounts`
  // answers 401 (no session), 502 (ARM error) and 503 (CsNotConfiguredError) with
  // `{ ok:false }`, and `useApi` flattens every one of those to `{ data:null, error }`.
  // A list derived from `data?.accounts || []` is therefore `[]` on EVERY failure
  // path as well as on a genuinely empty subscription. Saying "No accounts found"
  // there asserts absence the code never established (deploy-integrity R7), and a
  // control DISABLED on it is a dead end with no action — auto-bind-by-default
  // §Explicitly-forbidden ("'No … found' + a disabled button") and ux-baseline G2.
  // So: the picker is offered only when discovery SUCCEEDED and returned rows;
  // on failure or on a real zero the endpoint stays enterable (freeform Combobox)
  // and the failure is stated separately with a Fix-it / Retry.
  const aoaiDiscoveryFailed = !aoaiAccounts.loading && !!aoaiAccounts.error;
  const aoaiPickable = !aoaiAccounts.loading && !aoaiAccounts.error && aoaiEndpoints.length > 0;
  const aoaiEndpointPlaceholder = aoaiAccounts.loading
    ? 'Loading accounts…'
    : aoaiDiscoveryFailed
      ? 'Enter the Azure OpenAI endpoint (discovery failed)'
      : aoaiPickable
        ? 'Select an Azure OpenAI account'
        : 'No Azure OpenAI accounts in this subscription — enter an endpoint';

  // AIF-2 — pre-flight the vectorizer/field consistency (dimension mismatch +
  // dangling refs) against the live index fields so the classic
  // integrated-vectorization footgun surfaces here, not as an opaque PUT 400.
  const consistencyIssues = useMemo<VectorizerIssue[]>(() => {
    const fields = Array.isArray(idx?.fields) ? idx.fields.map(apiFieldToRow) : [];
    return validateVectorizerConsistency({ fields, profiles, vectorizers, algorithms });
  }, [idx, profiles, vectorizers, algorithms]);

  const patchAlgo = (i: number, patch: Partial<VectorAlgorithm>) => {
    setAlgorithms((as) => as.map((a, n) => (n === i ? { ...a, ...patch } : a))); setDirty(true);
  };
  const patchHnsw = (i: number, patch: Partial<NonNullable<VectorAlgorithm['hnswParameters']>>) => {
    setAlgorithms((as) => as.map((a, n) => (n === i ? { ...a, hnswParameters: { ...(a.hnswParameters || defaultHnswParameters()), ...patch } } : a))); setDirty(true);
  };
  const addAlgo = () => { setAlgorithms((as) => [...as, { name: `hnsw-${as.length + 1}`, kind: 'hnsw', hnswParameters: defaultHnswParameters() }]); setDirty(true); };
  const removeAlgo = (i: number) => { setAlgorithms((as) => as.filter((_, n) => n !== i)); setDirty(true); };

  const patchProfile = (i: number, patch: Partial<VectorProfile>) => {
    setProfiles((ps) => ps.map((p, n) => (n === i ? { ...p, ...patch } : p))); setDirty(true);
  };
  const addProfile = () => { setProfiles((ps) => [...ps, { name: `profile-${ps.length + 1}`, algorithm: algoNames[0] || '' }]); setDirty(true); };
  const removeProfile = (i: number) => { setProfiles((ps) => ps.filter((_, n) => n !== i)); setDirty(true); };

  const patchVectorizer = (i: number, patch: Partial<Vectorizer['azureOpenAIParameters']>) => {
    setVectorizers((vs) => vs.map((v, n) => (n === i ? { ...v, azureOpenAIParameters: { ...v.azureOpenAIParameters, ...patch } } : v))); setDirty(true);
  };
  const patchVectorizerName = (i: number, name: string) => {
    setVectorizers((vs) => vs.map((v, n) => (n === i ? { ...v, name } : v))); setDirty(true);
  };
  const addVectorizer = () => { setVectorizers((vs) => [...vs, defaultAzureOpenAIVectorizer(`aoai-vectorizer-${vs.length + 1}`)]); setDirty(true); };
  const removeVectorizer = (i: number) => {
    const removed = vectorizers[i]?.name;
    setVectorizers((vs) => vs.filter((_, n) => n !== i));
    // Detach any profile pointing at the removed vectorizer.
    if (removed) setProfiles((ps) => ps.map((p) => (p.vectorizer === removed ? { ...p, vectorizer: undefined } : p)));
    setDirty(true);
  };

  const save = async () => {
    if (algorithms.some((a) => !a.name.trim())) { setMsg({ intent: 'error', text: 'Every algorithm needs a name.' }); return; }
    if (profiles.some((p) => !p.name.trim() || !p.algorithm)) { setMsg({ intent: 'error', text: 'Every profile needs a name and an algorithm.' }); return; }
    if (vectorizers.some((v) => !v.name.trim() || !v.azureOpenAIParameters.resourceUri.trim() || !v.azureOpenAIParameters.deploymentId.trim())) {
      setMsg({ intent: 'error', text: 'Every vectorizer needs a name, an Azure OpenAI endpoint, and an embedding deployment.' }); return;
    }
    setSaving(true); setMsg(null);
    const definition = { ...idx, vectorSearch: buildVectorSearchSection(algorithms, profiles, vectorizers) };
    const j = await putIndexDefinition(indexBase, definition);
    setSaving(false);
    if (!j.ok) setMsg({ intent: 'error', text: j.error || 'Save failed' });
    else { setMsg({ intent: 'success', text: 'Vector search config saved (PUT /indexes).' }); setDirty(false); onSaved(); }
  };

  return (
    <div className={s.card}>
      <Subtitle2>Vector search</Subtitle2>
      <Caption1>
        Author vector algorithms + profiles that vector fields bind to (a field's <em>Vector profile</em> in the Fields
        designer must name a profile defined here). <strong>HNSW</strong> is the graph index (fast, approximate);{' '}
        <strong>exhaustiveKnn</strong> is brute-force (exact, slower). Save issues a real PUT /indexes/{idx.name}.
      </Caption1>

      {/* Algorithms */}
      <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
        <Subtitle2 style={{ fontSize: tokens.fontSizeBase300 }}>Algorithms ({algorithms.length})</Subtitle2>
        <Button size="small" onClick={addAlgo}>＋ Add algorithm</Button>
      </div>
      <div className={s.tableWrap}>
        <Table size="small" aria-label="Vector algorithms">
          <TableHeader><TableRow>
            <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Kind</TableHeaderCell>
            <TableHeaderCell>m</TableHeaderCell><TableHeaderCell>efConstruction</TableHeaderCell>
            <TableHeaderCell>efSearch</TableHeaderCell><TableHeaderCell>Metric</TableHeaderCell><TableHeaderCell></TableHeaderCell>
          </TableRow></TableHeader>
          <TableBody>
            {algorithms.length === 0 && (
              <TableRow><TableCell colSpan={7}><Caption1 style={{ color: tokens.colorNeutralForeground3 }}>No algorithms — add an HNSW or exhaustiveKnn algorithm to define how vectors are compared.</Caption1></TableCell></TableRow>
            )}
            {algorithms.map((a, i) => {
              const isHnsw = a.kind === 'hnsw';
              const hp = a.hnswParameters || defaultHnswParameters();
              const metric = isHnsw ? hp.metric : (a.exhaustiveKnnParameters?.metric || 'cosine');
              return (
                <TableRow key={i}>
                  <TableCell><Input size="small" value={a.name} aria-label={`algo-${i}-name`} onChange={(_, d) => patchAlgo(i, { name: d.value })} className={s.fdInput} /></TableCell>
                  <TableCell>
                    <Dropdown size="small" value={a.kind} selectedOptions={[a.kind]} aria-label={`algo-${i}-kind`}
                      onOptionSelect={(_, d) => {
                        const kind = (d.optionValue as VectorAlgorithm['kind']) || 'hnsw';
                        patchAlgo(i, kind === 'hnsw'
                          ? { kind, hnswParameters: a.hnswParameters || defaultHnswParameters(), exhaustiveKnnParameters: undefined }
                          : { kind, exhaustiveKnnParameters: { metric: metric as VectorMetric }, hnswParameters: undefined });
                      }}>
                      <Option value="hnsw">hnsw</Option>
                      <Option value="exhaustiveKnn">exhaustiveKnn</Option>
                    </Dropdown>
                  </TableCell>
                  <TableCell>{isHnsw ? <Input size="small" type="number" value={String(hp.m ?? 4)} aria-label={`algo-${i}-m`} className={s.fdNum} onChange={(_, d) => patchHnsw(i, { m: Number(d.value) })} /> : '—'}</TableCell>
                  <TableCell>{isHnsw ? <Input size="small" type="number" value={String(hp.efConstruction ?? 400)} aria-label={`algo-${i}-efc`} className={s.fdNum} onChange={(_, d) => patchHnsw(i, { efConstruction: Number(d.value) })} /> : '—'}</TableCell>
                  <TableCell>{isHnsw ? <Input size="small" type="number" value={String(hp.efSearch ?? 500)} aria-label={`algo-${i}-efs`} className={s.fdNum} onChange={(_, d) => patchHnsw(i, { efSearch: Number(d.value) })} /> : '—'}</TableCell>
                  <TableCell>
                    <Dropdown size="small" value={metric || 'cosine'} selectedOptions={[metric || 'cosine']} aria-label={`algo-${i}-metric`}
                      onOptionSelect={(_, d) => {
                        const mv = (d.optionValue as VectorMetric) || 'cosine';
                        if (isHnsw) patchHnsw(i, { metric: mv });
                        else patchAlgo(i, { exhaustiveKnnParameters: { metric: mv } });
                      }}>
                      {VECTOR_METRICS.map((m) => (<Option key={m} value={m}>{m}</Option>))}
                    </Dropdown>
                  </TableCell>
                  <TableCell><Button size="small" appearance="subtle" onClick={() => removeAlgo(i)} aria-label={`algo-${i}-delete`}>Delete</Button></TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {/* Profiles */}
      <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalM }}>
        <Subtitle2 style={{ fontSize: tokens.fontSizeBase300 }}>Profiles ({profiles.length})</Subtitle2>
        <Button size="small" onClick={addProfile} disabled={!algoNames.length}>＋ Add profile</Button>
      </div>
      <div className={s.tableWrap}>
        <Table size="small" aria-label="Vector profiles">
          <TableHeader><TableRow>
            <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Algorithm</TableHeaderCell>
            <TableHeaderCell>Vectorizer (integrated vectorization)</TableHeaderCell><TableHeaderCell></TableHeaderCell>
          </TableRow></TableHeader>
          <TableBody>
            {profiles.length === 0 && (
              <TableRow><TableCell colSpan={4}><Caption1 style={{ color: tokens.colorNeutralForeground3 }}>{algoNames.length ? 'No profiles — add a profile so a vector field can reference an algorithm.' : 'Add an algorithm first, then create a profile that binds to it.'}</Caption1></TableCell></TableRow>
            )}
            {profiles.map((p, i) => (
              <TableRow key={i}>
                <TableCell><Input size="small" value={p.name} aria-label={`profile-${i}-name`} onChange={(_, d) => patchProfile(i, { name: d.value })} className={s.fdInput} /></TableCell>
                <TableCell>
                  <Dropdown size="small" value={p.algorithm} selectedOptions={p.algorithm ? [p.algorithm] : []} placeholder="select algorithm" aria-label={`profile-${i}-algo`}
                    onOptionSelect={(_, d) => patchProfile(i, { algorithm: d.optionValue || '' })}>
                    {algoNames.map((n) => (<Option key={n} value={n}>{n}</Option>))}
                  </Dropdown>
                </TableCell>
                <TableCell>
                  <Dropdown size="small" value={p.vectorizer || '(none)'} selectedOptions={p.vectorizer ? [p.vectorizer] : ['']} placeholder="(none)" aria-label={`profile-${i}-vectorizer`}
                    onOptionSelect={(_, d) => patchProfile(i, { vectorizer: d.optionValue || undefined })}>
                    <Option value="" text="(none)">(none — raw vectors only)</Option>
                    {vecNames.map((n) => (<Option key={n} value={n}>{n}</Option>))}
                  </Dropdown>
                </TableCell>
                <TableCell><Button size="small" appearance="subtle" onClick={() => removeProfile(i)} aria-label={`profile-${i}-delete`}>Delete</Button></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {/* Vectorizers (integrated vectorization) */}
      <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalM }}>
        <Subtitle2 style={{ fontSize: tokens.fontSizeBase300 }}>Vectorizers ({vectorizers.length})</Subtitle2>
        <Button size="small" onClick={addVectorizer}>＋ Add Azure OpenAI vectorizer</Button>
      </div>
      <Caption1>
        A vectorizer lets AI Search embed query text <strong>server-side</strong> at query time (integrated vectorization),
        so a <code>kind:&apos;text&apos;</code> vector query needs no client-side embedding. Bind a profile to a vectorizer above.
      </Caption1>
      {vectorizers.length > 0 && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Grant the search identity access to Azure OpenAI</MessageBarTitle>
            The vectorizer calls the embedding deployment as the search service&apos;s managed identity. Grant that identity
            the <strong>Cognitive Services OpenAI User</strong> role on the Azure OpenAI (Foundry) account, or the server-side
            embed call returns 403. (bicep: ai-foundry.bicep wires this grant when the search principal id is passed.)
          </MessageBarBody>
        </MessageBar>
      )}
      {/* Discovery FAILED — say that, never "no accounts". The 503
          (CsNotConfiguredError) is a registered gate, so it renders the shared
          G2 surface with its inline Fix-it wizard; any other failure gets an
          honest error carrying the route's own error + hint and a Retry. Both
          branches leave the endpoint enterable below, so the vectorizer is
          still savable while discovery is broken. */}
      {aoaiDiscoveryFailed && (aoaiAccounts.notDeployed ? (
        <HonestGate
          gateId="svc-aoai"
          surface="AI Search vectorizers"
          detail={`${aoaiAccounts.error}${aoaiAccounts.hint ? ` — ${aoaiAccounts.hint}` : ''}`}
          onResolved={reloadAoaiAccounts}
        />
      ) : (
        <MessageBar intent="error">
          <MessageBarBody>
            <MessageBarTitle>Could not list Azure OpenAI accounts</MessageBarTitle>
            {aoaiAccounts.error}{aoaiAccounts.hint ? ` — ${aoaiAccounts.hint}` : ''}
            {' '}Loom established only that the listing call failed — not that this subscription has no
            Azure OpenAI account. Retry, or type the endpoint below to finish the vectorizer meanwhile.
          </MessageBarBody>
          <MessageBarActions>
            <Button size="small" icon={<ArrowClockwise20Regular />} onClick={reloadAoaiAccounts}>Retry</Button>
          </MessageBarActions>
        </MessageBar>
      ))}
      <div className={s.tableWrap}>
        <Table size="small" aria-label="Vectorizers">
          <TableHeader><TableRow>
            <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Azure OpenAI endpoint</TableHeaderCell>
            <TableHeaderCell>Embedding deployment</TableHeaderCell><TableHeaderCell>Model</TableHeaderCell><TableHeaderCell></TableHeaderCell>
          </TableRow></TableHeader>
          <TableBody>
            {vectorizers.length === 0 && (
              <TableRow><TableCell colSpan={5}><Caption1 style={{ color: tokens.colorNeutralForeground3 }}>No vectorizers — add an Azure OpenAI vectorizer to enable integrated (server-side) vectorization.</Caption1></TableCell></TableRow>
            )}
            {vectorizers.map((v, i) => (
              <TableRow key={i}>
                <TableCell><Input size="small" value={v.name} aria-label={`vectorizer-${i}-name`} onChange={(_, d) => patchVectorizerName(i, d.value)} className={s.fdInput} /></TableCell>
                <TableCell>
                  {aoaiPickable ? (
                    <Dropdown size="small" className={s.fdInput} aria-label={`vectorizer-${i}-endpoint`}
                      value={v.azureOpenAIParameters.resourceUri || ''}
                      selectedOptions={v.azureOpenAIParameters.resourceUri ? [v.azureOpenAIParameters.resourceUri] : []}
                      placeholder={aoaiEndpointPlaceholder}
                      onOptionSelect={(_, d) => patchVectorizer(i, { resourceUri: d.optionValue || '' })}>
                      {aoaiEndpoints.map((e) => <Option key={e.uri} value={e.uri} text={e.uri}>{e.label}</Option>)}
                    </Dropdown>
                  ) : (
                    // ESCAPE HATCH — never a disabled control asserting absence.
                    // Discovery is still loading, failed, or genuinely returned
                    // nothing; the endpoint stays enterable so `save()` (which
                    // refuses an empty resourceUri) can complete either way. Any
                    // rows discovery DID return are still offered as options.
                    <Combobox size="small" freeform className={s.fdInput} aria-label={`vectorizer-${i}-endpoint`}
                      value={v.azureOpenAIParameters.resourceUri || ''}
                      selectedOptions={v.azureOpenAIParameters.resourceUri ? [v.azureOpenAIParameters.resourceUri] : []}
                      placeholder={aoaiEndpointPlaceholder}
                      onChange={(ev) => patchVectorizer(i, { resourceUri: ev.target.value })}
                      onOptionSelect={(_, d) => patchVectorizer(i, { resourceUri: d.optionValue || '' })}>
                      {aoaiEndpoints.map((e) => <Option key={e.uri} value={e.uri} text={e.uri}>{e.label}</Option>)}
                    </Combobox>
                  )}
                </TableCell>
                <TableCell><Input size="small" value={v.azureOpenAIParameters.deploymentId} aria-label={`vectorizer-${i}-deployment`} placeholder="text-embedding-3-large" onChange={(_, d) => patchVectorizer(i, { deploymentId: d.value })} className={s.fdInput} /></TableCell>
                <TableCell>
                  <Dropdown size="small" value={v.azureOpenAIParameters.modelName || ''} selectedOptions={v.azureOpenAIParameters.modelName ? [v.azureOpenAIParameters.modelName] : []} placeholder="model" aria-label={`vectorizer-${i}-model`}
                    onOptionSelect={(_, d) => patchVectorizer(i, { modelName: d.optionValue || '' })}>
                    {EMBEDDING_MODELS.map((m) => (<Option key={m.model} value={m.model}>{`${m.model} (${m.dimensions}d)`}</Option>))}
                  </Dropdown>
                </TableCell>
                <TableCell><Button size="small" appearance="subtle" onClick={() => removeVectorizer(i)} aria-label={`vectorizer-${i}-delete`}>Delete</Button></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {/* AIF-2 consistency pre-flight — dimension mismatch + dangling refs. */}
      {consistencyIssues.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, marginTop: tokens.spacingVerticalS }}>
          {consistencyIssues.map((issue, i) => (
            <MessageBar key={`${issue.code}-${i}`} intent={issue.level === 'error' ? 'error' : 'warning'}>
              <MessageBarBody>
                <MessageBarTitle>
                  {issue.level === 'error' ? 'Vectorization issue' : 'Vectorization warning'}
                </MessageBarTitle>
                {' '}{issue.message}
              </MessageBarBody>
            </MessageBar>
          ))}
        </div>
      )}

      <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
        <Button appearance="primary" disabled={saving || !dirty} onClick={save}>{saving ? 'Saving…' : 'Save vector config'}</Button>
        {dirty && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>Unsaved changes</Caption1>}
      </div>
      {msg && <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar>}
    </div>
  );
}

/**
 * Indexer schedule panel — inline editor for one indexer's recurrence
 * (interval + startTime) and disabled flag. Preset dropdown + custom interval
 * input with validation; Save POSTs { action:'setSchedule' } to the indexers
 * route, which PUTs /indexers/{name} preserving every other property.
 */
function IndexerSchedulePanel({
  route, indexer, initialInterval, initialStartTime, initialDisabled, onSaved,
}: {
  route: string; indexer: string;
  initialInterval?: string; initialStartTime?: string; initialDisabled?: boolean;
  onSaved: () => void;
}) {
  const s = useStyles();
  const presetMatch = SCHEDULE_PRESETS.find((p) => p.interval && p.interval === (initialInterval || '').toUpperCase());
  const [preset, setPreset] = useState<string>(initialInterval ? (presetMatch ? presetMatch.label : 'Custom') : '');
  const [interval, setInterval] = useState(initialInterval || '');
  const [startTime, setStartTime] = useState(initialStartTime || '');
  const [disabled, setDisabled] = useState(!!initialDisabled);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  const isCustom = preset === 'Custom';
  const effectiveInterval = isCustom ? interval : (SCHEDULE_PRESETS.find((p) => p.label === preset)?.interval || '');

  const save = async (remove: boolean) => {
    setSaving(true); setMsg(null);
    let schedule: { interval: string; startTime?: string } | null = null;
    if (!remove) {
      const err = validateScheduleInterval(effectiveInterval);
      if (err) { setMsg({ intent: 'error', text: err }); setSaving(false); return; }
      schedule = { interval: effectiveInterval.toUpperCase(), ...(startTime ? { startTime } : {}) };
    }
    const j = await postJson(route, { action: 'setSchedule', indexer, schedule, disabled });
    setSaving(false);
    if (!j.ok) setMsg({ intent: 'error', text: j.error || 'Save failed' });
    else { setMsg({ intent: 'success', text: remove ? 'Schedule removed.' : 'Schedule saved (PUT /indexers).' }); onSaved(); }
  };

  return (
    <div className={s.card} style={{ marginTop: tokens.spacingVerticalS }}>
      <Subtitle2 style={{ fontSize: tokens.fontSizeBase300 }}>Schedule — {indexer}</Subtitle2>
      <div className={s.optGrid}>
        <span>Recurrence</span>
        <Dropdown size="small" value={preset || '(no schedule)'} selectedOptions={preset ? [preset] : ['']} placeholder="(no schedule)" aria-label={`schedule-${indexer}-preset`}
          onOptionSelect={(_, d) => {
            const label = d.optionValue || '';
            setPreset(label);
            const p = SCHEDULE_PRESETS.find((x) => x.label === label);
            if (p && p.interval) setInterval(p.interval);
            else if (!label) setInterval('');
          }}>
          <Option value="" text="(no schedule)">(no schedule)</Option>
          {SCHEDULE_PRESETS.map((p) => (<Option key={p.label} value={p.label}>{p.label}</Option>))}
        </Dropdown>
        {isCustom && (
          <>
            <span>Custom interval (ISO-8601)</span>
            <Input size="small" value={interval} aria-label={`schedule-${indexer}-interval`} placeholder="PT2H · PT30M · P1D"
              onChange={(_, d) => setInterval(d.value)} />
          </>
        )}
        <span>Start time (UTC, optional)</span>
        <Input size="small" value={startTime} aria-label={`schedule-${indexer}-start`} placeholder="2026-01-01T00:00:00Z"
          onChange={(_, d) => setStartTime(d.value)} />
        <span>Paused</span>
        <Checkbox checked={disabled} aria-label={`schedule-${indexer}-disabled`} label="Disable this indexer (no runs)"
          onChange={(_, d) => setDisabled(!!d.checked)} />
      </div>
      <Caption1>
        Min 5 minutes (PT5M), max 24 hours (P1D). On a schedule the indexer runs automatically; pausing keeps the
        definition but stops runs. Saved via PUT /indexers/{indexer}.
      </Caption1>
      <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
        <Button size="small" appearance="primary" disabled={saving} onClick={() => save(false)}>{saving ? 'Saving…' : 'Save schedule'}</Button>
        <Button size="small" disabled={saving} onClick={() => save(true)}>Remove schedule</Button>
      </div>
      {msg && <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar>}
    </div>
  );
}

export function AiSearchIndexEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const isNew = id === 'new' || id === 'create';

  // Navigator-selected index (by real name, service-scoped). When set, the
  // editor surfaces THAT index — independent of any Loom item binding — so the
  // left service navigator behaves like clicking an index in the portal.
  const [navIndex, setNavIndex] = useState<string | null>(null);
  const [treeRefresh, setTreeRefresh] = useState(0);
  // Knowledge Bases (agentic retrieval / Foundry IQ) surface toggle. Opened from
  // the service navigator's "Knowledge bases" group; mutually exclusive with an
  // open index.
  const [kbView, setKbView] = useState(false);

  // Catalog list mode (no specific item) — list every index on the service.
  const [list, reloadList] = useApi<{ indexes: any[] }>(isNew && !navIndex ? '/api/items/ai-search-index' : null);

  // Navigator detail — resolve the selected index by NAME (def + stats).
  const [navDetail, reloadNavDetail] = useApi<{ index: any; stats?: any }>(
    navIndex ? `/api/ai-search/indexes/${encodeURIComponent(navIndex)}` : null, [navIndex],
  );

  // Item mode — resolve the bound index (def + stats). 412 → unbound → picker.
  const [itemDetail, reloadItemDetail] = useApi<{ index: any; stats?: any; boundTo?: string; code?: string }>(
    isNew || navIndex ? null : `/api/items/ai-search-index/${encodeURIComponent(id)}`, [id],
  );

  // Active detail = navigator selection wins, else the bound item.
  const detail = navIndex ? navDetail : itemDetail;
  const reloadDetail = navIndex ? reloadNavDetail : reloadItemDetail;

  // The route used for index-scoped actions (search/analyze/schema/indexers).
  // Navigator mode hits the by-name service routes; item mode the item routes.
  const indexBase = navIndex
    ? `/api/ai-search/indexes/${encodeURIComponent(navIndex)}`
    : `/api/items/ai-search-index/${encodeURIComponent(id)}`;

  const [tab, setTab] = useState<'schema' | 'search' | 'stats' | 'indexers'>('schema');

  // Search/query state.
  const [search, setSearch] = useState('*');
  const [filter, setFilter] = useState('');
  const [select, setSelect] = useState('');
  const [top, setTop] = useState(25);
  const [hits, setHits] = useState<any>(null);
  const [searching, setSearching] = useState(false);

  // Search Explorer — query options (parity with the portal's search-explorer pane).
  const [queryType, setQueryType] = useState<'simple' | 'full' | 'semantic'>('simple');
  const [semanticConfig, setSemanticConfig] = useState('');
  const [searchFields, setSearchFields] = useState('');
  const [orderby, setOrderby] = useState('');
  const [countOn, setCountOn] = useState(true);
  const [answersOn, setAnswersOn] = useState(false);
  const [captionsOn, setCaptionsOn] = useState(false);
  // Vector-query builder rows.
  const [vectorQueries, setVectorQueries] = useState<VectorQuery[]>([]);
  // Search Explorer — extra portal-parity options.
  const [searchMode, setSearchMode] = useState<'any' | 'all'>('any');
  const [scoringProfile, setScoringProfile] = useState('');
  const [scoringParameters, setScoringParameters] = useState(''); // newline-separated "name-v1,v2"
  const [selectedFacets, setSelectedFacets] = useState<string[]>([]);
  const [highlightFields, setHighlightFields] = useState(''); // comma-separated searchable fields
  const [highlightPreTag, setHighlightPreTag] = useState('<em>');
  const [highlightPostTag, setHighlightPostTag] = useState('</em>');
  // Last request body actually sent (raw-JSON view).
  const [lastQueryBody, setLastQueryBody] = useState<any>(null);

  // Field designer (visual per-field grid) state.
  const [fieldRows, setFieldRows] = useState<FieldRow[]>([]);
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const [savingFields, setSavingFields] = useState(false);
  const [fieldsMsg, setFieldsMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  // Analyze state.
  const [analyzeTxt, setAnalyzeTxt] = useState('');
  const [analyzer, setAnalyzer] = useState('standard.lucene');
  const [analyzeRes, setAnalyzeRes] = useState<any>(null);

  // Schema-edit state.
  const [schemaText, setSchemaText] = useState('');
  const [schemaDirty, setSchemaDirty] = useState(false);
  const [savingSchema, setSavingSchema] = useState(false);
  const [schemaMsg, setSchemaMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  // Indexers state.
  const [indexerData, setIndexerData] = useState<any>(null);
  const [indexersLoading, setIndexersLoading] = useState(false);
  // Which indexer's schedule panel is expanded (by name).
  const [scheduleEditFor, setScheduleEditFor] = useState<string | null>(null);
  // Which indexer's operations panel (history + field mappings + reset) is expanded.
  const [opsFor, setOpsFor] = useState<string | null>(null);
  // Whether the service-administration panel is showing (AIF-17).
  const [showService, setShowService] = useState(false);

  const idx = detail.data?.index;
  const fields: any[] = idx?.fields || [];
  const semanticConfigs = useMemo(() => semanticConfigNames(idx), [idx]);
  const vectorProfiles = useMemo(() => vectorProfileNames(idx), [idx]);
  const scoringProfiles = useMemo(() => scoringProfileNames(idx), [idx]);
  // Custom analyzers authored in the AnalyzersDesigner (AIF-16) join the built-in
  // analyzer list so a field can actually reference one from its analyzer picker.
  const customAnalyzers = useMemo(() => customAnalyzerNames(idx), [idx]);
  const facetableFields = useMemo(() => facetableFieldNames(idx), [idx]);
  // Searchable, non-vector string fields are the only valid highlight targets.
  const highlightableFields = useMemo(
    () => fields.filter((f) => f.searchable && /Edm\.String/.test(f.type || '') && !isVectorFieldType(f.type)).map((f) => f.name),
    [fields],
  );
  // Vector field names — the only valid targets for a vector query's `fields`.
  const vectorFieldNames = useMemo(
    () => fields.filter((f) => isVectorFieldType(f.type)).map((f) => f.name),
    [fields],
  );

  useEffect(() => {
    if (idx) {
      setSchemaText(JSON.stringify(idx, null, 2));
      setSchemaDirty(false);
      setFieldRows((idx.fields || []).map(apiFieldToRow));
      setFieldsDirty(false);
      setFieldsMsg(null);
    }
  }, [idx]);

  // Default the semantic-config picker to the first config once one is known.
  useEffect(() => {
    if (semanticConfigs.length && !semanticConfig) setSemanticConfig(semanticConfigs[0]);
  }, [semanticConfigs, semanticConfig]);

  // Toggle a facetable field in/out of the selected facets set.
  const toggleFacet = (name: string, on: boolean) =>
    setSelectedFacets((prev) => (on ? [...new Set([...prev, name])] : prev.filter((f) => f !== name)));

  // Index-my-estate wizard (AIF-3) — estate-pick entry point from the AI Search
  // editor's ribbon (the source-editor entry points live in ItemEditorChrome).
  const [imdOpen, setImdOpen] = useState(false);

  const ribbon = useMemo(() => {
    const armId = idx?.id || idx?.armId;
    const portalUrl = armId
      ? `https://portal.azure.com/#@/resource${armId}/overview`
      : 'https://portal.azure.com/';
    const base = buildBaseRibbon(isNew ? reloadList : reloadDetail, portalUrl);
    // Add an "Ingest" group with the one-click index-my-data wizard.
    return base.map((t) =>
      t.id === 'home'
        ? { ...t, groups: [...t.groups, { label: 'Ingest', actions: [{ label: 'Index my data', icon: <DocumentBulletList20Regular />, onClick: () => setImdOpen(true), title: 'Import & vectorize a lakehouse / warehouse / ADX source into a new search index' }] }] }
        : t,
    );
  }, [isNew, reloadList, reloadDetail, idx]);
  useRegisterRibbonCommands(ribbon, item.slug);

  const runSearch = async () => {
    setSearching(true); setHits(null);
    // Assemble the full query-options payload. Only meaningful fields are sent;
    // semantic params ride along only on a semantic query (the BFF + the client's
    // buildSearchBody enforce the same rule).
    const payload: Record<string, unknown> = {
      search,
      filter: filter || undefined,
      select: select || undefined,
      searchFields: searchFields || undefined,
      orderby: orderby || undefined,
      top,
      queryType,
      searchMode,
      count: countOn,
    };
    if (queryType === 'semantic') {
      if (semanticConfig) payload.semanticConfiguration = semanticConfig;
      if (answersOn) payload.answers = 'extractive';
      if (captionsOn) payload.captions = 'extractive';
    }
    // Faceting — only facetable fields are valid targets (server still validates).
    if (selectedFacets.length) payload.facets = selectedFacets;
    // Scoring profile + its function inputs (one "name-v1,v2" per non-empty line).
    if (scoringProfile) {
      payload.scoringProfile = scoringProfile;
      const params = scoringParameters.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (params.length) payload.scoringParameters = params;
    }
    // Hit highlighting (with optional custom tags — only sent when non-default).
    if (highlightFields.trim()) {
      payload.highlight = highlightFields.trim();
      if (highlightPreTag && highlightPreTag !== '<em>') payload.highlightPreTag = highlightPreTag;
      if (highlightPostTag && highlightPostTag !== '</em>') payload.highlightPostTag = highlightPostTag;
    }
    // Only emit vector queries that name a field (k-NN needs a parsed vector; text
    // uses integrated vectorization). Empty/invalid rows are dropped at the wire.
    const vq = vectorQueries
      .filter((v) => v.fields && v.fields.trim())
      .map((v) => {
        const out: VectorQuery = { kind: v.kind, fields: v.fields.trim(), k: v.k };
        if (v.kind === 'text') out.text = v.text || '';
        else out.vector = v.vector || [];
        return out;
      })
      .filter((v) => (v.kind === 'text' ? !!v.text : Array.isArray(v.vector) && v.vector.length > 0));
    if (vq.length) payload.vectorQueries = vq;
    setLastQueryBody(payload);
    const j = await postJson(`${indexBase}/search`, payload);
    setHits(j); setSearching(false);
  };

  // ---- Vector-query builder row helpers ----
  const addVectorQuery = () =>
    setVectorQueries((rows) => [
      ...rows,
      { kind: 'text', fields: vectorFieldNames[0] || '', text: '', k: 5 },
    ]);
  const updateVectorQuery = (i: number, patch: Partial<VectorQuery>) =>
    setVectorQueries((rows) => rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const removeVectorQuery = (i: number) =>
    setVectorQueries((rows) => rows.filter((_, n) => n !== i));

  // ---- Field-designer grid helpers ----
  const patchFieldRow = (i: number, patch: Partial<FieldRow>) => {
    setFieldRows((rows) => rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
    setFieldsDirty(true);
  };
  const addFieldRow = () => {
    setFieldRows((rows) => [
      ...rows,
      { name: '', type: 'Edm.String', searchable: true, retrievable: true },
    ]);
    setFieldsDirty(true);
  };
  const removeFieldRow = (i: number) => {
    setFieldRows((rows) => rows.filter((_, n) => n !== i));
    setFieldsDirty(true);
  };

  // Save the visual field grid → real PUT /indexes/{name} via the same route the
  // JSON editor uses. We merge the rows onto the live definition so vectorSearch /
  // semantic / scoringProfiles survive the round-trip.
  const saveFields = async () => {
    if (!fieldRows.length) { setFieldsMsg({ intent: 'error', text: 'An index needs at least one field.' }); return; }
    if (!fieldRows.some((f) => f.key)) { setFieldsMsg({ intent: 'error', text: 'Exactly one field must be the key (Edm.String).' }); return; }
    if (fieldRows.some((f) => !f.name.trim())) { setFieldsMsg({ intent: 'error', text: 'Every field needs a name.' }); return; }
    const definition = applyFieldRows(idx, fieldRows);
    setSavingFields(true); setFieldsMsg(null);
    const r = await fetch(indexBase, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ definition }),
    });
    const ct = r.headers.get('content-type') || '';
    const j = ct.includes('json') ? withServerReason(await r.json()) : { ok: false, error: `HTTP ${r.status}` };
    setSavingFields(false);
    if (!j.ok) setFieldsMsg({ intent: 'error', text: j.error || `HTTP ${r.status}` });
    else {
      setFieldsMsg({ intent: 'success', text: 'Index fields saved (PUT /indexes).' });
      setFieldsDirty(false); reloadDetail(); setTreeRefresh((n) => n + 1);
    }
  };

  const runAnalyze = async () => {
    setAnalyzeRes(null);
    const j = await postJson(`${indexBase}/analyze`, { text: analyzeTxt, analyzer });
    setAnalyzeRes(j);
  };

  const saveSchema = async () => {
    let definition: any;
    try { definition = JSON.parse(schemaText); } catch (e: any) { setSchemaMsg({ intent: 'error', text: `Invalid JSON: ${e?.message}` }); return; }
    setSavingSchema(true); setSchemaMsg(null);
    // Navigator mode PUTs the by-name index route; item mode PUTs the item route.
    const r = await fetch(indexBase, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ definition }),
    });
    const ct = r.headers.get('content-type') || '';
    const j = ct.includes('json') ? withServerReason(await r.json()) : { ok: false, error: `HTTP ${r.status}` };
    setSavingSchema(false);
    if (!j.ok) setSchemaMsg({ intent: 'error', text: j.error || `HTTP ${r.status}` });
    else { setSchemaMsg({ intent: 'success', text: 'Index definition updated.' }); setSchemaDirty(false); reloadDetail(); setTreeRefresh((n) => n + 1); }
  };

  const loadIndexers = useCallback(async () => {
    setIndexersLoading(true);
    // Navigator mode lists the whole service's indexers; item mode scopes to the bound index.
    const url = navIndex ? '/api/ai-search/indexers' : `/api/items/ai-search-index/${encodeURIComponent(id)}/indexers`;
    const r = await fetch(url);
    const ct = r.headers.get('content-type') || '';
    setIndexerData(ct.includes('json') ? withServerReason(await r.json()) : { ok: false, error: `HTTP ${r.status}` });
    setIndexersLoading(false);
  }, [id, navIndex]);

  // reload indexers whenever the tab is active and the active index changes
  useEffect(() => { if (tab === 'indexers' && idx) loadIndexers(); }, [tab, idx, loadIndexers]);

  // The route that owns indexer lifecycle + schedule actions for the active index.
  const indexersRoute = navIndex ? '/api/ai-search/indexers' : `/api/items/ai-search-index/${encodeURIComponent(id)}/indexers`;

  const indexerAction = async (action: 'run' | 'reset', indexer: string) => {
    await postJson(indexersRoute, { action, indexer });
    loadIndexers();
  };

  // The AI Search service navigator — always the left pane (parity with the
  // ADF / Synapse / Databricks resource trees). Selecting an index opens it
  // by name in this editor; ＋ New per group creates real objects via REST.
  const serviceTree = (
    <AiSearchServiceTree
      selectedIndex={navIndex}
      refreshKey={treeRefresh}
      knowledgeActive={kbView}
      onOpenIndex={(name) => { setKbView(false); setShowService(false); setNavIndex(name); setTab('schema'); setHits(null); setAnalyzeRes(null); setIndexerData(null); }}
      onNewIndex={() => { setKbView(false); setShowService(false); setNavIndex(null); /* fall back to the create dialog within the tree */ }}
      onOpenKnowledge={() => { setNavIndex(null); setShowService(false); setKbView(true); }}
      onOpenService={() => { setKbView(false); setShowService(true); }}
    />
  );
  const chrome = (main: ReactNode) => (
    <>
      <ItemEditorChrome splitKeyPrefix={item.slug} item={item} id={id} ribbon={ribbon} commandSearch leftPanel={serviceTree} main={main} />
      <IndexMyDataWizard open={imdOpen} onOpenChange={setImdOpen} />
    </>
  );

  // Not a tenant admin: one state with the server's reason.
  const refused = [itemDetail, list, navDetail].find((r) => r.code === 'admin_only');
  if (refused) return <ItemEditorChrome splitKeyPrefix={item.slug} item={item} id={id} ribbon={ribbon} commandSearch main={<AiSearchAdminOnly reason={refused.error || ''} open={imdOpen} onOpenChange={setImdOpen} />} />;

  // -------- Knowledge Bases (agentic retrieval) surface --------
  if (kbView) {
    return chrome(<KnowledgeBasesPanel />);
  }

  // AIF-17 — service administration panel (keys / networking / monitoring / stats),
  // opened from the navigator's ⚙ Service action. Renders over the index surface.
  if (showService) {
    return chrome(<AiSearchServicePanel onClose={() => setShowService(false)} />);
  }

  // -------- Catalog list mode (no item, no navigator selection) --------
  if (isNew && !navIndex) {
    return chrome(
      <div className={s.pad}>
        <SectionHead icon={<Search20Regular />}>Azure AI Search indexes</SectionHead>
        <TeachingBanner
          surfaceKey="ai-search-index-editor-list"
          icon={Search20Regular}
          title="Design, populate and query a search index"
          message="Use the navigator on the left to open an index or ＋ New to create indexes, indexers, data sources, skillsets, synonym maps and aliases. Then design its fields and vector profiles here, run indexers to pull in data, and test full-text, vector and semantic queries against the live Azure AI Search service."
          learnMoreHref="https://learn.microsoft.com/azure/search/search-what-is-an-index"
        />
        <Caption1>Pick an index from the service navigator on the left to manage its schema, run queries, and drive its indexers — or use ＋ New to create indexes, indexers, data sources, skillsets, synonym maps and aliases.</Caption1>
        {list.loading ? <TableSkeleton /> : list.error ? <ErrorBar msg={list.error} hint={list.hint} notDeployed={list.notDeployed} /> : (list.data?.indexes || []).length === 0 ? (
          <EmptyState icon={<Search20Regular />} title="No indexes on this service"
            body="Use ＋ New in the service navigator on the left to create your first index, then design its fields, vector profiles, and indexers here." />
        ) : (
          <div className={s.tableWrap}>
            <Table size="small">
              <TableHeader><TableRow><TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Fields</TableHeaderCell><TableHeaderCell>Vector</TableHeaderCell></TableRow></TableHeader>
              <TableBody>
                {(list.data?.indexes || []).map((i: any) => (
                  <TableRow key={i.name} onClick={() => { setNavIndex(i.name); setTab('schema'); }} style={{ cursor: 'pointer' }}>
                    <TableCell className={s.cell}><strong>{i.name}</strong></TableCell>
                    <TableCell className={s.cell}>{i.fieldCount ?? (i.fields || []).length}</TableCell>
                    <TableCell className={s.cell}>{i.vectorEnabled ? <Badge color="brand">vector</Badge> : ''}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    );
  }

  // -------- Item mode: unbound / not-deployed → bind picker (full UI gate) --------
  // (skipped entirely in navigator mode — the navigator selected a real index by name)
  const unbound = !navIndex && detail.error && (detail as any).data == null && (detail.notDeployed || /not bound|unbound/i.test(detail.error || '') || (detail as any).code === 'unbound');
  if (!navIndex && !detail.loading && (unbound || detail.notDeployed)) {
    return chrome(
      <div className={s.pad}>
        <Subtitle2>{item.displayName} — AI Search index</Subtitle2>
        <AiSearchBindPicker id={id} onBound={reloadDetail} />
      </div>
    );
  }

  const docs: any[] = hits?.ok ? (hits.result?.value || []) : [];
  const facets: Record<string, any[]> = hits?.ok ? (hits.result?.['@search.facets'] || {}) : {};
  const totalCount = hits?.ok ? hits.result?.['@odata.count'] : undefined;
  const answers: any[] = hits?.ok ? (hits.result?.['@search.answers'] || []) : [];
  const hasReranker = docs.some((d) => d?.['@search.rerankerScore'] !== undefined);
  const hasHighlights = docs.some((d) => d?.['@search.highlights'] && Object.keys(d['@search.highlights']).length);
  const retrievable = fields.filter((f) => f.retrievable !== false).slice(0, 6);

  return chrome(
    <div className={s.pad}>
      {detail.loading ? <TableSkeleton rows={6} /> : detail.error ? (
        <>
          <ErrorBar msg={detail.error} hint={detail.hint} notDeployed={detail.notDeployed} />
          {!navIndex && <AiSearchBindPicker id={id} onBound={reloadDetail} />}
        </>
      ) : idx && (
        <>
          <div className={s.toolbar}>
            <SectionHead icon={<Search20Regular />}>Index: {idx.name}</SectionHead>
            {idx.vectorSearch && <Badge color="brand">vector</Badge>}
            {idx.semantic && <Badge color="success">semantic</Badge>}
            {(detail.data as any)?.source === 'bundle' && <Badge color="warning">bundle template</Badge>}
          </div>

          {/* Bundle-installed index: the full schema renders below from the
              stamped definition. It isn't bound to a real index on the service
              yet — surface the honest bind picker so the operator can create +
              bind it (PUT /indexes) and make search/stats/indexers live. */}
          {(detail.data as any)?.source === 'bundle' && !navIndex && (
            <>
              <MessageBar intent="warning">
                <MessageBarBody>
                  <MessageBarTitle>Template — not yet bound to a live index</MessageBarTitle>
                  This index opens from its installed bundle definition (schema + scoring profiles + vector config below).
                  Create &amp; bind it to a real Azure AI Search index to enable Search, Statistics, and Indexers against live data.
                </MessageBarBody>
              </MessageBar>
              <AiSearchBindPicker id={id} onBound={reloadDetail} />
            </>
          )}

          <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as typeof tab)}>
            <Tab value="schema">Schema ({fields.length})</Tab>
            <Tab value="search">Search</Tab>
            <Tab value="stats">Statistics</Tab>
            <Tab value="indexers">Indexers</Tab>
          </TabList>

          {/* ---- Schema tab: visual field designer (portal per-field grid) ---- */}
          {tab === 'schema' && (
            <>
              <div className={s.card}>
                <div className={s.toolbar}>
                  <Subtitle2>Fields ({fieldRows.length})</Subtitle2>
                  <Button size="small" onClick={addFieldRow}>＋ Add field</Button>
                </div>
                <Caption1>Edit fields visually — add/remove rows, set the type, key, the searchable/filterable/sortable/facetable/retrievable attributes, an analyzer (string fields), or dimensions + vector profile (vector fields). Save issues a real PUT /indexes/{idx.name}. Azure rejects breaking changes on a populated index (add new fields rather than retyping existing ones).</Caption1>
                <div className={s.tableWrap}>
                  <Table size="small" aria-label="Index field designer">
                    <TableHeader>
                      <TableRow>
                        <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell>
                        <TableHeaderCell>Key</TableHeaderCell><TableHeaderCell>Searchable</TableHeaderCell>
                        <TableHeaderCell>Filterable</TableHeaderCell><TableHeaderCell>Sortable</TableHeaderCell>
                        <TableHeaderCell>Facetable</TableHeaderCell><TableHeaderCell>Retrievable</TableHeaderCell>
                        <TableHeaderCell>Analyzer / Vector</TableHeaderCell><TableHeaderCell></TableHeaderCell>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {fieldRows.map((f, i) => {
                        const vector = isVectorFieldType(f.type);
                        return (
                          <TableRow key={i}>
                            <TableCell className={s.cell}>
                              <Input size="small" className={s.fdInput} value={f.name} aria-label={`field-${i}-name`}
                                onChange={(_, d) => patchFieldRow(i, { name: d.value })} placeholder="field name" />
                            </TableCell>
                            <TableCell className={s.cell}>
                              <Dropdown size="small" className={s.fdInput} value={f.type} selectedOptions={[f.type]} aria-label={`field-${i}-type`}
                                onOptionSelect={(_, d) => d.optionValue && patchFieldRow(i, { type: d.optionValue })}>
                                {FIELD_TYPES.map((t) => (<Option key={t} value={t}>{t}</Option>))}
                              </Dropdown>
                            </TableCell>
                            <TableCell className={s.cell}>
                              <Checkbox checked={!!f.key} aria-label={`field-${i}-key`}
                                onChange={(_, d) => patchFieldRow(i, { key: !!d.checked, type: d.checked ? 'Edm.String' : f.type })} />
                            </TableCell>
                            <TableCell className={s.cell}>
                              <Checkbox checked={!!f.searchable} aria-label={`field-${i}-searchable`}
                                onChange={(_, d) => patchFieldRow(i, { searchable: !!d.checked })} />
                            </TableCell>
                            <TableCell className={s.cell}>
                              <Checkbox checked={!vector && !!f.filterable} disabled={vector} aria-label={`field-${i}-filterable`}
                                onChange={(_, d) => patchFieldRow(i, { filterable: !!d.checked })} />
                            </TableCell>
                            <TableCell className={s.cell}>
                              <Checkbox checked={!vector && !!f.sortable} disabled={vector} aria-label={`field-${i}-sortable`}
                                onChange={(_, d) => patchFieldRow(i, { sortable: !!d.checked })} />
                            </TableCell>
                            <TableCell className={s.cell}>
                              <Checkbox checked={!vector && !!f.facetable} disabled={vector} aria-label={`field-${i}-facetable`}
                                onChange={(_, d) => patchFieldRow(i, { facetable: !!d.checked })} />
                            </TableCell>
                            <TableCell className={s.cell}>
                              <Checkbox checked={f.retrievable !== false} disabled={!!f.key} aria-label={`field-${i}-retrievable`}
                                onChange={(_, d) => patchFieldRow(i, { retrievable: !!d.checked })} />
                            </TableCell>
                            <TableCell className={s.cell}>
                              {vector ? (
                                <div className={s.toolbar} style={{ gap: tokens.spacingHorizontalXS }}>
                                  <Input size="small" type="number" className={s.fdNum} aria-label={`field-${i}-dimensions`}
                                    value={f.dimensions != null ? String(f.dimensions) : ''} placeholder="dims"
                                    onChange={(_, d) => patchFieldRow(i, { dimensions: d.value ? Number(d.value) : undefined })} />
                                  <Dropdown size="small" className={s.fdInput} aria-label={`field-${i}-profile`}
                                    value={f.vectorSearchProfile || ''} selectedOptions={f.vectorSearchProfile ? [f.vectorSearchProfile] : []}
                                    placeholder={vectorProfiles.length ? 'profile' : 'no profiles'}
                                    onOptionSelect={(_, d) => d.optionValue && patchFieldRow(i, { vectorSearchProfile: d.optionValue })}>
                                    {vectorProfiles.map((p) => (<Option key={p} value={p}>{p}</Option>))}
                                  </Dropdown>
                                </div>
                              ) : (
                                <Dropdown size="small" className={s.fdInput} aria-label={`field-${i}-analyzer`}
                                  value={f.analyzer || ''} selectedOptions={f.analyzer ? [f.analyzer] : []}
                                  disabled={!f.searchable} placeholder={f.searchable ? '(default)' : 'n/a'}
                                  onOptionSelect={(_, d) => patchFieldRow(i, { analyzer: d.optionValue || undefined })}>
                                  <Option value="">(default)</Option>
                                  {ANALYZERS.map((a) => (<Option key={a} value={a}>{a}</Option>))}
                                  {customAnalyzers.length > 0 && (
                                    <OptionGroup label="Custom analyzers">
                                      {customAnalyzers.map((a) => (<Option key={a} value={a}>{a}</Option>))}
                                    </OptionGroup>
                                  )}
                                </Dropdown>
                              )}
                            </TableCell>
                            <TableCell>
                              <Button size="small" appearance="subtle" onClick={() => removeFieldRow(i)} aria-label={`field-${i}-delete`}>Delete</Button>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
                <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
                  <Button appearance="primary" disabled={savingFields || !fieldsDirty} onClick={saveFields}>{savingFields ? 'Saving…' : 'Save fields'}</Button>
                  <Button disabled={!fieldsDirty} onClick={() => { setFieldRows((idx.fields || []).map(apiFieldToRow)); setFieldsDirty(false); setFieldsMsg(null); }}>Revert</Button>
                  {fieldsDirty && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>Unsaved changes</Caption1>}
                </div>
                {fieldsMsg && <MessageBar intent={fieldsMsg.intent}><MessageBarBody>{fieldsMsg.text}</MessageBarBody></MessageBar>}
              </div>

              {/* Vector search designer — visual builder for index.vectorSearch
                  (algorithms + profiles). Gated on the index having a vector field. */}
              {indexHasVectorField(idx) ? (
                <VectorSearchDesigner idx={idx} indexBase={indexBase} onSaved={() => { reloadDetail(); setTreeRefresh((n) => n + 1); }} />
              ) : (
                <div className={s.card}>
                  <Subtitle2>Vector search</Subtitle2>
                  <MessageBar intent="info"><MessageBarBody>
                    Add a vector field (<code>Collection(Edm.Single)</code> with dimensions) in the Fields designer to author
                    vector algorithms and profiles here.
                  </MessageBarBody></MessageBar>
                </div>
              )}

              {/* Semantic configuration designer — visual builder for index.semantic.configurations[]. */}
              <SemanticConfigDesigner idx={idx} indexBase={indexBase} onSaved={() => { reloadDetail(); setTreeRefresh((n) => n + 1); }} />

              {/* AIF-16 — visual designers for the sections that were JSON-only:
                  scoring profiles, custom analyzers, and CORS + customer-managed key.
                  Each writes into the same PUT /indexes/{name} (applyDesignerSections). */}
              <ScoringProfilesDesigner idx={idx} indexBase={indexBase} onSaved={() => { reloadDetail(); setTreeRefresh((n) => n + 1); }} />
              <AnalyzersDesigner idx={idx} indexBase={indexBase} onSaved={() => { reloadDetail(); setTreeRefresh((n) => n + 1); }} />
              <CorsAndCmkDesigner idx={idx} indexBase={indexBase} onSaved={() => { reloadDetail(); setTreeRefresh((n) => n + 1); }} />

              {/* rel-T107 — PARITY JSON VIEW (allowed). This is NOT a raw item-config
                  blob: the typed Fields designer above (name / type / key / searchable /
                  filterable / sortable / facetable / retrievable / analyzer / vector) is the
                  PRIMARY authoring surface and grounds 1:1 in the real Azure AI Search field
                  attributes (Learn: search-what-is-an-index#schema-of-a-search-index). This
                  secondary "full definition (JSON)" mirrors the portal's code-based index
                  definition for the parts a grid can't express — vectorSearch algorithms/
                  profiles, semantic configurations, scoringProfiles and custom analyzers —
                  and round-trips with the grid (same PUT /indexes/{name}). Portal itself
                  recommends a code approach for these advanced sections. */}
              <div className={s.card}>
                <Subtitle2>Advanced — full definition (JSON)</Subtitle2>
                <Caption1>The complete index definition, including vectorSearch profiles/algorithms, semantic configurations, scoring profiles and custom analyzers. The Fields designer above is the primary editor; this JSON view reflects the same definition. Save issues a real PUT /indexes/{idx.name}.</Caption1>
                <MonacoTextarea value={schemaText} onChange={(v) => { setSchemaText(v); setSchemaDirty(true); }} language="json" minHeight={260} ariaLabel="Index definition JSON" />
                <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalS }}>
                  <Button appearance="primary" disabled={savingSchema || !schemaDirty} onClick={saveSchema}>{savingSchema ? 'Saving…' : 'Save definition'}</Button>
                  <Button onClick={() => { setSchemaText(JSON.stringify(idx, null, 2)); setSchemaDirty(false); setSchemaMsg(null); }} disabled={!schemaDirty}>Revert</Button>
                  {schemaDirty && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>Unsaved changes</Caption1>}
                </div>
                {schemaMsg && <MessageBar intent={schemaMsg.intent}><MessageBarBody>{schemaMsg.text}</MessageBarBody></MessageBar>}
              </div>
            </>
          )}

          {/* ---- Search tab: full search explorer (query options + vector + raw JSON) ---- */}
          {tab === 'search' && (
            <>
              <div className={s.card}>
                <Subtitle2>Query</Subtitle2>
                <div className={s.optGrid}>
                  <span>Query type</span>
                  <Dropdown value={queryType} selectedOptions={[queryType]} aria-label="queryType"
                    onOptionSelect={(_, d) => d.optionValue && setQueryType(d.optionValue as typeof queryType)}>
                    <Option value="simple">simple</Option>
                    <Option value="full">full (Lucene)</Option>
                    <Option value="semantic">semantic</Option>
                  </Dropdown>

                  <span>Search text</span><Input value={search} onChange={(_, d) => setSearch(d.value)} placeholder="* (match all)" />

                  {queryType === 'semantic' && (
                    <>
                      <span>Semantic config</span>
                      {semanticConfigs.length ? (
                        <Dropdown value={semanticConfig} selectedOptions={semanticConfig ? [semanticConfig] : []} aria-label="semanticConfiguration"
                          placeholder="select a semantic configuration"
                          onOptionSelect={(_, d) => d.optionValue && setSemanticConfig(d.optionValue)}>
                          {semanticConfigs.map((c) => (<Option key={c} value={c}>{c}</Option>))}
                        </Dropdown>
                      ) : (
                        <Input value={semanticConfig} aria-label="semanticConfiguration"
                          onChange={(_, d) => setSemanticConfig(d.value)} placeholder="no semantic config on this index — name one" />
                      )}
                      <span>Answers / Captions</span>
                      <div className={s.toolbar} style={{ gap: tokens.spacingHorizontalL }}>
                        <Checkbox label="answers (extractive)" checked={answersOn} onChange={(_, d) => setAnswersOn(!!d.checked)} />
                        <Checkbox label="captions (extractive)" checked={captionsOn} onChange={(_, d) => setCaptionsOn(!!d.checked)} />
                      </div>
                    </>
                  )}

                  <span>Search mode</span>
                  <Dropdown value={searchMode} selectedOptions={[searchMode]} aria-label="searchMode"
                    onOptionSelect={(_, d) => d.optionValue && setSearchMode(d.optionValue as 'any' | 'all')}>
                    <Option value="any">any (OR terms)</Option>
                    <Option value="all">all (AND terms)</Option>
                  </Dropdown>

                  <span>Search fields</span><Input value={searchFields} onChange={(_, d) => setSearchFields(d.value)} placeholder="comma,separated (blank = all searchable)" />
                  <span>Filter (OData)</span><Input value={filter} onChange={(_, d) => setFilter(d.value)} placeholder="e.g. category eq 'docs'" />
                  <span>Select fields</span><Input value={select} onChange={(_, d) => setSelect(d.value)} placeholder="comma,separated (blank = all)" />
                  <span>Order by</span><Input value={orderby} onChange={(_, d) => setOrderby(d.value)} placeholder="e.g. created desc" />
                  <span>Top</span><Input type="number" value={String(top)} onChange={(_, d) => setTop(Number(d.value) || 25)} />
                  <span>Count</span><Checkbox label="return total match count" checked={countOn} onChange={(_, d) => setCountOn(!!d.checked)} />

                  <span>Scoring profile</span>
                  {scoringProfiles.length ? (
                    <Dropdown value={scoringProfile || '(none)'} selectedOptions={scoringProfile ? [scoringProfile] : ['(none)']} aria-label="scoringProfile"
                      onOptionSelect={(_, d) => setScoringProfile(d.optionValue === '(none)' ? '' : (d.optionValue || ''))}>
                      <Option value="(none)">(default ranking)</Option>
                      {scoringProfiles.map((p) => (<Option key={p} value={p}>{p}</Option>))}
                    </Dropdown>
                  ) : (
                    <Caption1>No scoring profiles on this index (author one in the Schema → Advanced JSON).</Caption1>
                  )}
                  {scoringProfile && (
                    <>
                      <span>Scoring parameters</span>
                      <Textarea value={scoringParameters} onChange={(_, d) => setScoringParameters(d.value)} rows={2}
                        placeholder={'one per line, e.g.\nmylocation--122.2,44.8'} aria-label="scoringParameters" />
                    </>
                  )}

                  <span>Highlight fields</span>
                  <Input value={highlightFields} onChange={(_, d) => setHighlightFields(d.value)} aria-label="highlight"
                    placeholder={highlightableFields.length ? `comma,separated (e.g. ${highlightableFields.slice(0, 2).join(',')}; suffix -N to cap)` : 'no searchable string fields'} />
                  {highlightFields.trim() && (
                    <>
                      <span>Highlight tags</span>
                      <div className={s.toolbar} style={{ gap: tokens.spacingHorizontalS }}>
                        <Input value={highlightPreTag} onChange={(_, d) => setHighlightPreTag(d.value)} aria-label="highlightPreTag" placeholder="<em>" style={{ maxWidth: 120 }} />
                        <Input value={highlightPostTag} onChange={(_, d) => setHighlightPostTag(d.value)} aria-label="highlightPostTag" placeholder="</em>" style={{ maxWidth: 120 }} />
                      </div>
                    </>
                  )}
                </div>

                {/* Faceting — pick facetable fields to bucket results by. */}
                {facetableFields.length > 0 && (
                  <div style={{ marginTop: tokens.spacingVerticalS }}>
                    <Caption1><strong>Facets</strong> — bucket results by a facetable field (returned under <code>@search.facets</code>).</Caption1>
                    <div className={s.toolbar} style={{ gap: tokens.spacingHorizontalM, flexWrap: 'wrap' }}>
                      {facetableFields.map((f) => (
                        <Checkbox key={f} label={f} checked={selectedFacets.includes(f)}
                          aria-label={`facet-${f}`} onChange={(_, d) => toggleFacet(f, !!d.checked)} />
                      ))}
                    </div>
                  </div>
                )}

                {/* Vector-query builder (k-NN / hybrid). */}
                <Subtitle2 style={{ marginTop: tokens.spacingVerticalM }}>Vector queries</Subtitle2>
                <Caption1>
                  Add a vector query for k-NN or hybrid search. <code>text</code> uses integrated
                  vectorization (the service embeds the text via the field's vectorizer);
                  <code> vector</code> takes a raw embedding (comma-separated numbers).
                  {vectorFieldNames.length === 0 && ' This index has no Collection(Edm.Single) vector fields.'}
                </Caption1>
                {vectorQueries.map((v, i) => (
                  <div key={i} className={s.vqRow}>
                    <Field label="Kind">
                      <Dropdown value={v.kind} selectedOptions={[v.kind]} aria-label={`vq-${i}-kind`}
                        onOptionSelect={(_, d) => d.optionValue && updateVectorQuery(i, { kind: d.optionValue as 'text' | 'vector' })}>
                        <Option value="text">text (vectorize)</Option>
                        <Option value="vector">vector (raw)</Option>
                      </Dropdown>
                    </Field>
                    <Field label="Vector field">
                      {vectorFieldNames.length ? (
                        <Dropdown value={v.fields} selectedOptions={v.fields ? [v.fields] : []} aria-label={`vq-${i}-fields`}
                          onOptionSelect={(_, d) => d.optionValue && updateVectorQuery(i, { fields: d.optionValue })}>
                          {vectorFieldNames.map((n) => (<Option key={n} value={n}>{n}</Option>))}
                        </Dropdown>
                      ) : (
                        <Input value={v.fields} aria-label={`vq-${i}-fields`} onChange={(_, d) => updateVectorQuery(i, { fields: d.value })} placeholder="vector field" />
                      )}
                    </Field>
                    {v.kind === 'text' ? (
                      <Field label="Text to vectorize">
                        <Input value={v.text || ''} aria-label={`vq-${i}-text`} onChange={(_, d) => updateVectorQuery(i, { text: d.value })} placeholder="mystery novel set in London" />
                      </Field>
                    ) : (
                      <Field label="Vector (comma-separated)">
                        <Input aria-label={`vq-${i}-vector`}
                          value={(v.vector || []).join(',')}
                          onChange={(_, d) => updateVectorQuery(i, { vector: d.value.split(',').map((x) => Number(x.trim())).filter((x) => !Number.isNaN(x)) })}
                          placeholder="0.12, 0.04, …" />
                      </Field>
                    )}
                    <Field label="k">
                      <Input type="number" className={s.fdNum} aria-label={`vq-${i}-k`}
                        value={v.k != null ? String(v.k) : ''} onChange={(_, d) => updateVectorQuery(i, { k: d.value ? Number(d.value) : undefined })} />
                    </Field>
                    <Button size="small" appearance="subtle" onClick={() => removeVectorQuery(i)} aria-label={`vq-${i}-remove`}>Remove</Button>
                  </div>
                ))}
                <Button size="small" style={{ marginTop: tokens.spacingVerticalS }} onClick={addVectorQuery}>＋ Add vector query</Button>

                <div className={s.toolbar} style={{ marginTop: tokens.spacingVerticalM }}>
                  <Button appearance="primary" onClick={runSearch} disabled={searching}>{searching ? 'Searching…' : 'Run query'}</Button>
                </div>

                {/* Raw request JSON actually posted to /docs/search. */}
                {lastQueryBody && (
                  <div style={{ marginTop: tokens.spacingVerticalS }}>
                    <Caption1>Request body (POST /indexes/{idx.name}/docs/search):</Caption1>
                    <pre className={s.monaco} style={{ minHeight: 0, maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(lastQueryBody, null, 2)}</pre>
                  </div>
                )}
              </div>
              {hits && !hits.ok && <ErrorBar msg={hits.error} hint={hits.hint} notDeployed={hits.notDeployed} />}
              {hits?.ok && (
                <>
                  <Subtitle2>Results ({docs.length}{totalCount !== undefined ? ` of ${totalCount}` : ''})</Subtitle2>
                  {answers.length > 0 && (
                    <div className={s.card}>
                      <Caption1><strong>Semantic answers</strong></Caption1>
                      {answers.map((a, i) => (
                        <Caption1 key={i}>· ({(a.score || 0).toFixed(3)}) {a.text || a.highlights || '—'}</Caption1>
                      ))}
                    </div>
                  )}
                  {Object.keys(facets).length > 0 && (
                    <Caption1>Facets: {Object.entries(facets).map(([k, vs]) => `${k} [${(vs as any[]).map((v) => `${v.value}:${v.count}`).join(', ')}]`).join('  ·  ')}</Caption1>
                  )}
                  {docs.length === 0 ? <Caption1>No documents matched.</Caption1> : (
                    <div className={s.tableWrap}>
                      <Table size="small" aria-label="Search results">
                        <TableHeader>
                          <TableRow>
                            <TableHeaderCell>Score</TableHeaderCell>
                            {hasReranker && <TableHeaderCell>Reranker</TableHeaderCell>}
                            {retrievable.map((f) => (<TableHeaderCell key={f.name}>{f.name}</TableHeaderCell>))}
                            {hasHighlights && <TableHeaderCell>Highlights</TableHeaderCell>}
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {docs.map((d, i) => (
                            <TableRow key={i}>
                              <TableCell className={s.cell}>{(d['@search.score'] || 0).toFixed(3)}</TableCell>
                              {hasReranker && <TableCell className={s.cell}>{d['@search.rerankerScore'] !== undefined ? Number(d['@search.rerankerScore']).toFixed(3) : '—'}</TableCell>}
                              {retrievable.map((f) => (
                                <TableCell key={f.name} className={s.cell}>
                                  {(() => {
                                    const v = d[f.name];
                                    if (v === undefined || v === null) return '—';
                                    const str = typeof v === 'string' ? v : JSON.stringify(v);
                                    return str.length > 80 ? str.slice(0, 80) + '…' : str;
                                  })()}
                                </TableCell>
                              ))}
                              {hasHighlights && (
                                <TableCell className={s.cell} style={{ whiteSpace: 'normal', maxWidth: 360 }}>
                                  {renderHighlights(d['@search.highlights'], highlightPreTag, highlightPostTag)}
                                </TableCell>
                              )}
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </>
              )}
              <div className={s.card}>
                <Subtitle2>Analyze text</Subtitle2>
                <Caption1>Run text through an analyzer to see the tokens it produces (POST /analyze).</Caption1>
                <div className={s.formRow}>
                  <span>Text</span><Input value={analyzeTxt} onChange={(_, d) => setAnalyzeTxt(d.value)} placeholder="The quick brown fox" />
                  <span>Analyzer</span><Input value={analyzer} onChange={(_, d) => setAnalyzer(d.value)} placeholder="standard.lucene" />
                </div>
                <Button appearance="primary" style={{ marginTop: tokens.spacingVerticalS }} onClick={runAnalyze} disabled={!analyzeTxt}>Analyze</Button>
                {analyzeRes && (analyzeRes.ok
                  ? <Caption1 style={{ marginTop: tokens.spacingVerticalS }}>Tokens: {(analyzeRes.result?.tokens || []).map((t: any) => t.token).join(' · ') || '—'}</Caption1>
                  : <ErrorBar msg={analyzeRes.error} hint={analyzeRes.hint} notDeployed={analyzeRes.notDeployed} />)}
              </div>
            </>
          )}

          {/* ---- Statistics tab ---- */}
          {tab === 'stats' && (
            <div className={s.card}>
              <Subtitle2>Index statistics</Subtitle2>
              {detail.data?.stats ? (
                <div className={s.formRow}>
                  <span>Document count</span><span>{detail.data.stats.documentCount?.toLocaleString?.() ?? detail.data.stats.documentCount}</span>
                  <span>Storage size</span><span>{((detail.data.stats.storageSize || 0) / 1048576).toFixed(2)} MB ({detail.data.stats.storageSize?.toLocaleString?.()} bytes)</span>
                  {detail.data.stats.vectorIndexSize !== undefined && (<>
                    <span>Vector index size</span><span>{((detail.data.stats.vectorIndexSize || 0) / 1048576).toFixed(2)} MB</span>
                  </>)}
                </div>
              ) : <Caption1>Statistics not available (collected every few minutes; reload to refresh).</Caption1>}
              <Button style={{ marginTop: tokens.spacingVerticalS }} onClick={reloadDetail}>Reload statistics</Button>
            </div>
          )}

          {/* ---- Indexers tab ---- */}
          {tab === 'indexers' && (
            <>
              {indexersLoading ? <TableSkeleton /> : indexerData && !indexerData.ok ? (
                <ErrorBar msg={indexerData.error} hint={indexerData.hint} notDeployed={indexerData.notDeployed} />
              ) : indexerData?.ok ? (
                <>
                  <Subtitle2>Indexers ({(indexerData.indexers || []).length})</Subtitle2>
                  {(indexerData.indexers || []).length === 0 ? <Caption1>No indexers on this service.</Caption1> : (
                    <div className={s.tableWrap}>
                      <Table size="small">
                        <TableHeader><TableRow>
                          <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Target index</TableHeaderCell>
                          <TableHeaderCell>Data source</TableHeaderCell><TableHeaderCell>Skillset</TableHeaderCell>
                          <TableHeaderCell>Schedule</TableHeaderCell><TableHeaderCell></TableHeaderCell>
                        </TableRow></TableHeader>
                        <TableBody>
                          {(indexerData.indexers || []).map((ix: any) => (
                            <TableRow key={ix.name}>
                              <TableCell className={s.cell}><strong>{ix.name}</strong>{ix.targetsThisIndex && <Badge color="brand" style={{ marginLeft: tokens.spacingHorizontalXS }}>this index</Badge>}</TableCell>
                              <TableCell className={s.cell}>{ix.targetIndexName || '—'}</TableCell>
                              <TableCell className={s.cell}>{ix.dataSourceName || '—'}</TableCell>
                              <TableCell className={s.cell}>{ix.skillsetName || '—'}</TableCell>
                              <TableCell className={s.cell}>
                                {ix.disabled ? <Badge color="warning">Paused</Badge>
                                  : ix.schedule?.interval ? <Badge color="success">{describeScheduleInterval(ix.schedule.interval)}</Badge>
                                  : <Caption1>On demand</Caption1>}
                              </TableCell>
                              <TableCell>
                                <Button size="small" onClick={() => indexerAction('run', ix.name)}>Run</Button>{' '}
                                <Button size="small" onClick={() => indexerAction('reset', ix.name)}>Reset</Button>{' '}
                                <Button size="small" appearance="primary" onClick={() => setScheduleEditFor((cur) => (cur === ix.name ? null : ix.name))}>
                                  {scheduleEditFor === ix.name ? 'Close' : 'Schedule'}
                                </Button>{' '}
                                <Button size="small" onClick={() => setOpsFor((cur) => (cur === ix.name ? null : ix.name))}>
                                  {opsFor === ix.name ? 'Close ops' : 'Ops'}
                                </Button>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                  {scheduleEditFor && (() => {
                    const ix = (indexerData.indexers || []).find((x: any) => x.name === scheduleEditFor);
                    if (!ix) return null;
                    return (
                      <IndexerSchedulePanel
                        route={indexersRoute}
                        indexer={ix.name}
                        initialInterval={ix.schedule?.interval}
                        initialStartTime={ix.schedule?.startTime}
                        initialDisabled={ix.disabled}
                        onSaved={() => { setScheduleEditFor(null); loadIndexers(); }}
                      />
                    );
                  })()}
                  {opsFor && (() => {
                    const ix = (indexerData.indexers || []).find((x: any) => x.name === opsFor);
                    if (!ix) return null;
                    return (
                      <IndexerOpsPanel route={indexersRoute} indexer={ix.name} skillsetName={ix.skillsetName} />
                    );
                  })()}
                  <Subtitle2 style={{ marginTop: tokens.spacingVerticalM }}>Data sources ({(indexerData.dataSources || []).length})</Subtitle2>
                  {(indexerData.dataSources || []).length === 0 ? <Caption1>No data sources.</Caption1> : (
                    <Caption1>{(indexerData.dataSources || []).map((d: any) => `${d.name}${d.type ? ` (${d.type})` : ''}`).join(' · ')}</Caption1>
                  )}
                  <Subtitle2 style={{ marginTop: tokens.spacingVerticalM }}>Skillsets ({(indexerData.skillsets || []).length})</Subtitle2>
                  {(indexerData.skillsets || []).length === 0 ? <Caption1>No skillsets.</Caption1> : (
                    <Caption1>{(indexerData.skillsets || []).map((sk: any) => `${sk.name} (${sk.skillCount} skills)`).join(' · ')}</Caption1>
                  )}
                  <Button style={{ marginTop: tokens.spacingVerticalS }} onClick={loadIndexers}>Reload</Button>
                </>
              ) : <TableSkeleton />}
            </>
          )}
        </>
      )}
    </div>
  );
}

// =====================================================================
// 7. ComputeEditor
// =====================================================================

export function ComputeEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const isNew = id === 'new' || id === 'create';
  const [list, reload] = useApi<{ computes: any[] }>(isNew ? '/api/items/compute' : null);
  const [detail, reloadDetail] = useApi<{ compute: any }>(isNew ? null : `/api/items/compute/${encodeURIComponent(id)}`, [id]);

  const [form, setForm] = useState({ name: '', computeType: 'AmlCompute', vmSize: 'Standard_DS3_v2', minNodeCount: 0, maxNodeCount: 1 });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true); setMsg(null);
    const r = await clientFetch('/api/items/compute', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(form),
    });
    const j = await r.json();
    setBusy(false);
    if (!j.ok) setMsg(j.reason || j.error || `HTTP ${r.status}`); else { setMsg('Created'); reload(); }
  };

  const power = async (action: 'start' | 'stop', name: string) => {
    const r = await clientFetch(`/api/items/compute/${encodeURIComponent(name)}/${action}`, { method: 'POST' });
    const j = await r.json();
    if (!j.ok) setMsg(j.reason || j.error); else { setMsg(`${action} requested`); reload(); reloadDetail(); }
  };

  // Compute resources are managed inside the Foundry workspace; ai.azure.com's
  // compute surface is the canonical deep-link.
  const ribbon = useMemo(
    () => buildBaseRibbon(isNew ? reload : reloadDetail, 'https://ai.azure.com/compute'),
    [isNew, reload, reloadDetail],
  );

  if (isNew) {
    return <Shell item={item} id={id} ribbon={ribbon}>
      <div className={s.pad}>
        <SectionHead icon={<Server20Regular />}>Foundry computes</SectionHead>
        <div className={s.card}>
          <Subtitle2>New compute</Subtitle2>
          <div className={s.formRow}>
            {/* v3.28 Phase 4.5: functional setForm so the Start/Stop polling
                refresh + concurrent typing don't clobber form edits. */}
            <span>Name</span><Input value={form.name} onChange={(_, d) => setForm((f) => ({ ...f, name: d.value }))} />
            <span>Type</span>
            <Dropdown value={form.computeType} selectedOptions={[form.computeType]}
              onOptionSelect={(_, d) => d.optionValue && setForm((f) => ({ ...f, computeType: d.optionValue! }))}>
              <Option value="AmlCompute">AmlCompute (cluster)</Option>
              <Option value="ComputeInstance">ComputeInstance</Option>
            </Dropdown>
            <span>VM size</span><Input value={form.vmSize} onChange={(_, d) => setForm((f) => ({ ...f, vmSize: d.value }))} />
            {form.computeType === 'AmlCompute' && <>
              <span>Min nodes</span><Input type="number" value={String(form.minNodeCount)} onChange={(_, d) => setForm((f) => ({ ...f, minNodeCount: Number(d.value) }))} />
              <span>Max nodes</span><Input type="number" value={String(form.maxNodeCount)} onChange={(_, d) => setForm((f) => ({ ...f, maxNodeCount: Number(d.value) }))} />
            </>}
          </div>
          <Button appearance="primary" onClick={create} disabled={busy || !form.name}>{busy ? 'Creating…' : 'Create compute'}</Button>
          {msg && <Caption1> {msg}</Caption1>}
        </div>
        {list.loading ? <TableSkeleton /> : list.error ? <ErrorBar msg={list.error} hint={list.hint} notDeployed={list.notDeployed} /> : (list.data?.computes || []).length === 0 ? (
          <EmptyState icon={<Server20Regular />} title="No compute targets yet"
            body="Create an AmlCompute cluster or ComputeInstance above to run flows, evaluations, and notebooks in this Foundry workspace." />
        ) : (
          <div className={s.tableWrap}>
            <Table size="small">
              <TableHeader><TableRow>
                <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell>
                <TableHeaderCell>VM</TableHeaderCell><TableHeaderCell>State</TableHeaderCell>
                <TableHeaderCell></TableHeaderCell>
              </TableRow></TableHeader>
              <TableBody>
                {(list.data?.computes || []).map((c: any) => (
                  <TableRow key={c.name}>
                    <TableCell className={s.cell}><strong>{c.name}</strong></TableCell>
                    <TableCell className={s.cell}>{c.computeType || '—'}</TableCell>
                    <TableCell className={s.cell}>{c.vmSize || '—'}</TableCell>
                    <TableCell className={s.cell}>{c.state || c.provisioningState || '—'}</TableCell>
                    <TableCell>
                      <Button size="small" onClick={() => power('start', c.name)}>Start</Button>{' '}
                      <Button size="small" onClick={() => power('stop', c.name)}>Stop</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </Shell>;
  }

  return <Shell item={item} id={id} ribbon={ribbon}>
    <div className={s.pad}>
      {detail.loading ? <TableSkeleton rows={4} /> : detail.error ? <ErrorBar msg={detail.error} hint={detail.hint} notDeployed={detail.notDeployed} /> : detail.data?.compute && (
        <>
          <SectionHead icon={<Server20Regular />}>{detail.data.compute.name}</SectionHead>
          <div className={s.formRow}>
            <span>Type</span><span>{detail.data.compute.computeType}</span>
            <span>VM</span><span>{detail.data.compute.vmSize || '—'}</span>
            <span>State</span><span>{detail.data.compute.state}</span>
            <span>Location</span><span>{detail.data.compute.location}</span>
          </div>
          <div className={s.toolbar}>
            <Button onClick={() => power('start', detail.data!.compute.name)}>Start</Button>
            <Button onClick={() => power('stop', detail.data!.compute.name)}>Stop</Button>
            <Button onClick={reloadDetail}>Reload</Button>
          </div>
          {msg && <Caption1>{msg}</Caption1>}
        </>
      )}
    </div>
  </Shell>;
}

// =====================================================================
// 8. DatasetEditor
// =====================================================================

/** One row of GET /api/foundry/datastores (shapeDatastore in foundry-client.ts). */
interface FoundryDatastoreRow {
  name: string;
  datastoreType?: string;
  isDefault?: boolean;
  description?: string;
  accountName?: string;
  containerName?: string;
}

/** A folder path the user is currently sitting in (prefix), plus its breadcrumb. */
function crumbsFor(prefix: string): string[] {
  return prefix.split('/').filter(Boolean);
}

/**
 * DataUriPickDialog — the data-asset location picker, with ONE field written by
 * TWO source tabs, one per address family AML accepts:
 *
 *   • "ADLS Gen2"      → `abfss://<container>@<host>/<path>` — walks the real
 *                        DLZ containers (/api/lakehouse/containers + /paths).
 *   • "Datastore path" → `azureml://datastores/<name>/paths/<path>` — walks the
 *                        workspace's REGISTERED datastores (/api/foundry/datastores)
 *                        and browses the account/container each one points at
 *                        (/api/storage/[account]/containers/[container]/paths).
 *
 * Both tabs are PICKERS: no URI is composed by hand (loom_no_freeform_config),
 * and neither family can be registered only via the other. Making the ADLS
 * browser the sole writer of the field had removed the azureml:// family
 * outright and, because that browser gates entirely when the DLZ containers are
 * unreachable, made data-asset registration impossible in a gated deployment —
 * the affordance-removal shortcut ui-parity.md forbids.
 */
function DataUriPickDialog({ open, onClose, onPick }: {
  open: boolean; onClose: () => void;
  onPick: (uri: string, dataType: 'uri_file' | 'uri_folder') => void;
}) {
  const [source, setSource] = useState<'adls' | 'datastore'>('adls');
  useEffect(() => { if (open) setSource('adls'); }, [open]);
  return (
    <Dialog open={open} onOpenChange={(_, d) => { if (!d.open) onClose(); }}>
      <DialogSurface style={{ maxWidth: 720 }}>
        <DialogBody>
          <DialogTitle>Pick a data URI</DialogTitle>
          <DialogContent>
            <TabList selectedValue={source} onTabSelect={(_, d) => setSource(d.value as 'adls' | 'datastore')}>
              <Tab value="adls">ADLS Gen2</Tab>
              <Tab value="datastore">Datastore path</Tab>
            </TabList>
            {source === 'adls'
              ? <AdlsBrowsePanel open={open} onPick={onPick} onUseDatastore={() => setSource('datastore')} />
              : <DatastoreBrowsePanel onPick={onPick} />}
          </DialogContent>
          <DialogActions><Button appearance="secondary" onClick={onClose}>Close</Button></DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/** AdlsBrowsePanel — lists DLZ containers, walks paths, emits abfss (file → uri_file, folder → uri_folder). Container
 *  listing is tenant-admin only: a 403 shows its reason plus a jump to the "Datastore path" tab, so the dialog stays usable. */
function AdlsBrowsePanel({ open, onPick, onUseDatastore }: {
  open: boolean; onPick: (uri: string, dataType: 'uri_file' | 'uri_folder') => void; onUseDatastore: () => void;
}) {
  const s = useStyles();
  const [containers, setContainers] = useState<{ name: string; url: string }[] | null>(null);
  const [gate, setGate] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [container, setContainer] = useState<string>('');
  const [account, setAccount] = useState<string>('');
  const [prefix, setPrefix] = useState('');
  const [entries, setEntries] = useState<{ name: string; isDirectory: boolean; size: number }[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setContainer(''); setPrefix(''); setEntries([]); setErr(null); setGate(null); setRefused(null);
    (async () => {
      const r = await clientFetch('/api/lakehouse/containers');
      const j = await r.json();
      if (j.gate) { setGate(j.gate.remediation || j.gate.reason); setContainers([]); return; }
      const cs = j.containers || [];
      setContainers(cs);
      if (!cs.length) setGate('No DLZ ADLS Gen2 containers reachable. Set LOOM_LANDING_URL / LOOM_BRONZE_URL etc.');
    })();
  }, [open]);

  const loadPaths = useCallback(async (c: string, p: string) => {
    setLoading(true); setErr(null);
    const r = await clientFetch(`/api/lakehouse/paths?container=${encodeURIComponent(c)}&prefix=${encodeURIComponent(p)}`);
    const j = await r.json();
    if (r.status === 403) { setRefused(j.error || `Listing ${c} was refused (HTTP 403).`); setContainer(''); }
    else if (!j.ok) setErr(j.error || 'List failed'); else setEntries(j.paths || []);
    setLoading(false);
  }, []);

  const enterContainer = (c: { name: string; url: string }) => {
    const acct = (c.url.match(/^https:\/\/([^./]+)\./i) || [])[1] || '';
    setContainer(c.name); setAccount(acct); setPrefix(''); loadPaths(c.name, '');
  };
  const openDir = (name: string) => { setPrefix(name); loadPaths(container, name); };
  const dfsHost = useMemo(() => (containers?.find((c) => c.name === container)?.url.match(/^https:\/\/([^/]+)/i) || [])[1] || `${account}.dfs.core.windows.net`, [containers, container, account]);
  const pickUri = (path: string) => `abfss://${container}@${dfsHost}/${path.replace(/^\/+/, '')}`;
  const goUp = () => { const next = prefix.split('/').slice(0, -1).join('/'); setPrefix(next); loadPaths(container, next); };

  return (
    <>
      {gate ? (
        <>
          <ErrorBar msg={gate} notDeployed />
          <Caption1>
            The <strong>Datastore path</strong> tab does not depend on the DLZ containers — a data asset can still
            be registered against a workspace datastore while this is unreachable.
          </Caption1>
        </>
      ) : refused ? (
        <MessageBar intent="warning"><MessageBarBody><MessageBarTitle>Container browsing is not available to you</MessageBarTitle>
          {refused}{' '}<Button size="small" appearance="primary" onClick={onUseDatastore}>Use Datastore path</Button>
        </MessageBarBody></MessageBar>
      ) : !container ? (
        containers === null ? <TableSkeleton rows={4} /> : (
          <div className={s.tableWrap}>
            <Table size="small"><TableHeader><TableRow><TableHeaderCell>Container</TableHeaderCell><TableHeaderCell>Account</TableHeaderCell></TableRow></TableHeader>
              <TableBody>
                {containers.map((c) => (
                  <TableRow key={c.name} onClick={() => enterContainer(c)} style={{ cursor: 'pointer' }}>
                    <TableCell className={s.cell}><FolderOpen20Regular /> <strong>{c.name}</strong></TableCell>
                    <TableCell className={s.cell}>{(c.url.match(/^https:\/\/([^./]+)\./i) || [])[1] || '—'}</TableCell>
                  </TableRow>
                ))}
              </TableBody></Table>
          </div>
        )
      ) : (
        <>
          <div className={s.toolbar}>
            <Breadcrumb>
              <BreadcrumbItem><BreadcrumbButton onClick={() => { setContainer(''); setPrefix(''); }}>{container}</BreadcrumbButton></BreadcrumbItem>
              {crumbsFor(prefix).map((seg) => (<BreadcrumbItem key={seg}><BreadcrumbButton>{seg}</BreadcrumbButton></BreadcrumbItem>))}
            </Breadcrumb>
            {prefix && <Button size="small" icon={<ArrowUp20Regular />} onClick={goUp}>Up</Button>}
            <Button size="small" appearance="primary" onClick={() => onPick(pickUri(prefix), 'uri_folder')}>Use this folder</Button>
          </div>
          {err && <ErrorBar msg={err} />}
          {loading ? <TableSkeleton rows={4} /> : (
            <div className={s.tableWrap}>
              <Table size="small"><TableBody>
                {entries.length === 0 && <TableRow><TableCell className={s.cell}>Empty.</TableCell></TableRow>}
                {entries.map((e) => {
                  const leaf = e.name.split('/').pop() || e.name;
                  return (
                    <TableRow key={e.name}>
                      <TableCell className={s.cell}>
                        {e.isDirectory
                          ? <Button size="small" appearance="subtle" icon={<Folder20Regular />} onClick={() => openDir(e.name)}>{leaf}</Button>
                          : <span><Document20Regular /> {leaf}</span>}
                      </TableCell>
                      <TableCell className={s.cell}>{e.isDirectory ? 'folder' : `${(e.size / 1024).toFixed(1)} KB`}</TableCell>
                      <TableCell className={s.cell}><Button size="small" onClick={() => onPick(pickUri(e.name), e.isDirectory ? 'uri_folder' : 'uri_file')}>Select</Button></TableCell>
                    </TableRow>
                  );
                })}
              </TableBody></Table>
            </div>
          )}
        </>
      )}
    </>
  );
}

/**
 * DatastoreBrowsePanel — the `azureml://datastores/<name>/paths/<path>` half of
 * the picker. Datastores come from GET /api/foundry/datastores (the real AML
 * `/datastores` list); the path inside one is BROWSED through
 * /api/storage/[account]/containers/[container]/paths, the generic ADLS lister
 * that takes an arbitrary account — so the URI is picked, never typed.
 *
 * A datastore whose ARM record carries no accountName/containerName (a type
 * this listing does not project a blob address for) cannot be walked: that is
 * stated as what it is — Loom does not have the address, NOT "the datastore is
 * empty" (deploy-integrity R7) — and its ROOT stays selectable, so the asset is
 * still registerable.
 */
function DatastoreBrowsePanel({ onPick }: {
  onPick: (uri: string, dataType: 'uri_file' | 'uri_folder') => void;
}) {
  const s = useStyles();
  const [stores, reloadStores] = useApi<{ datastores: FoundryDatastoreRow[] }>('/api/foundry/datastores');
  const [picked, setPicked] = useState<FoundryDatastoreRow | null>(null);
  const [prefix, setPrefix] = useState('');
  const [entries, setEntries] = useState<{ name: string; isDirectory: boolean; size: number }[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  /** `azureml://datastores/<name>/paths/<path>` — the AML datastore address. */
  const dsUri = (name: string, path: string) => `azureml://datastores/${name}/paths/${path.replace(/^\/+/, '')}`;

  const loadPaths = useCallback(async (ds: FoundryDatastoreRow, p: string) => {
    if (!ds.accountName || !ds.containerName) return;
    setLoading(true); setErr(null);
    const r = await clientFetch(
      `/api/storage/${encodeURIComponent(ds.accountName)}/containers/${encodeURIComponent(ds.containerName)}/paths`
      + `?prefix=${encodeURIComponent(p)}`);
    const j = await r.json();
    if (!j.ok) { setErr(j.error || 'List failed'); setEntries([]); } else setEntries(j.paths || []);
    setLoading(false);
  }, []);

  const enter = (ds: FoundryDatastoreRow) => { setPicked(ds); setPrefix(''); setEntries([]); setErr(null); loadPaths(ds, ''); };
  const openDir = (name: string) => { if (picked) { setPrefix(name); loadPaths(picked, name); } };
  const goUp = () => {
    const next = prefix.split('/').slice(0, -1).join('/');
    setPrefix(next); if (picked) loadPaths(picked, next);
  };

  if (stores.loading) return <TableSkeleton rows={4} />;
  if (stores.error) {
    return (
      <>
        <ErrorBar msg={stores.error} hint={stores.hint} notDeployed={stores.notDeployed} />
        <Button size="small" icon={<ArrowClockwise20Regular />} onClick={reloadStores}>Retry</Button>
      </>
    );
  }
  // `stores.data` is the read-success evidence, not a convenience: `useApi` writes
  // `data: null` on the not-ok branch AND on the throw branch, so it is non-null
  // ONLY after /api/foundry/datastores answered `ok:true`. Requiring it before
  // anything below means the emptiness this panel can report is an answer Loom
  // received, never an inference from a read that did not land (R7). It also
  // covers the first commit, where `useApi` has set neither `data` nor `loading`
  // yet. Dominating early return on purpose: nested inside `if (!picked)` the
  // read-evidence ratchet cannot see the condition at all.
  if (!stores.data) return <TableSkeleton rows={4} />;
  const rows = stores.data.datastores || [];
  if (!picked) {
    if (!rows.length) {
      return (
        <EmptyState icon={<Database20Regular />} title="No datastores registered"
          body="The Foundry/AML workspace returned no datastores. Register one in the workspace, or use the ADLS Gen2 tab to point the asset straight at a lake path." />
      );
    }
    return (
      <div className={s.tableWrap}>
        <Table size="small">
          <TableHeader><TableRow>
            <TableHeaderCell>Datastore</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell><TableHeaderCell>Backing store</TableHeaderCell>
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((d) => (
              <TableRow key={d.name} onClick={() => enter(d)} style={{ cursor: 'pointer' }}>
                <TableCell className={s.cell}>
                  <FolderOpen20Regular /> <strong>{d.name}</strong>
                  {d.isDefault && <Badge appearance="tint" color="brand" size="small">default</Badge>}
                </TableCell>
                <TableCell className={s.cell}>{d.datastoreType || '—'}</TableCell>
                <TableCell className={s.cell}>{d.accountName && d.containerName ? `${d.accountName}/${d.containerName}` : '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    );
  }

  const walkable = !!(picked.accountName && picked.containerName);
  return (
    <>
      <div className={s.toolbar}>
        <Breadcrumb>
          <BreadcrumbItem><BreadcrumbButton onClick={() => { setPicked(null); setPrefix(''); setEntries([]); setErr(null); }}>{picked.name}</BreadcrumbButton></BreadcrumbItem>
          {crumbsFor(prefix).map((seg) => (<BreadcrumbItem key={seg}><BreadcrumbButton>{seg}</BreadcrumbButton></BreadcrumbItem>))}
        </Breadcrumb>
        {prefix && <Button size="small" icon={<ArrowUp20Regular />} onClick={goUp}>Up</Button>}
        <Button size="small" appearance="primary" onClick={() => onPick(dsUri(picked.name, prefix), 'uri_folder')}>
          {prefix ? 'Use this folder' : 'Use datastore root'}
        </Button>
      </div>
      {!walkable && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Loom cannot browse inside this datastore</MessageBarTitle>
            The AML datastore record for <strong>{picked.name}</strong>
            {picked.datastoreType ? ` (${picked.datastoreType})` : ''} carries no storage account / container,
            so there is no address to list. Loom established only that — not that the datastore is empty.
            Its root is selectable above, or use the ADLS Gen2 tab.
          </MessageBarBody>
        </MessageBar>
      )}
      {err && <ErrorBar msg={err} />}
      {walkable && (loading ? <TableSkeleton rows={4} /> : (
        <div className={s.tableWrap}>
          <Table size="small"><TableBody>
            {entries.length === 0 && !err && <TableRow><TableCell className={s.cell}>Empty.</TableCell></TableRow>}
            {entries.map((e) => {
              const leaf = e.name.split('/').pop() || e.name;
              return (
                <TableRow key={e.name}>
                  <TableCell className={s.cell}>
                    {e.isDirectory
                      ? <Button size="small" appearance="subtle" icon={<Folder20Regular />} onClick={() => openDir(e.name)}>{leaf}</Button>
                      : <span><Document20Regular /> {leaf}</span>}
                  </TableCell>
                  <TableCell className={s.cell}>{e.isDirectory ? 'folder' : `${(e.size / 1024).toFixed(1)} KB`}</TableCell>
                  <TableCell className={s.cell}>
                    <Button size="small" onClick={() => onPick(dsUri(picked.name, e.name), e.isDirectory ? 'uri_folder' : 'uri_file')}>Select</Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody></Table>
        </div>
      ))}
    </>
  );
}

/**
 * DatasetPreviewPanel — live data preview + schema profile for a registered
 * data asset. Both read GET /api/items/dataset/<id>/preview, which resolves the
 * asset's dataUri server-side and samples it through Synapse Serverless
 * OPENROWSET: the preview asks for 50 rows, and "Profile schema" asks for a
 * larger sample whose per-column profile (count / null count / min / max /
 * mean / stddev) the route computes and returns as `profile`.
 */
const DATASET_PREVIEW_TOP = 50;
const DATASET_PROFILE_TOP = 1000;

function DatasetPreviewPanel({ datasetId, project, uri }: { datasetId: string; project: string; uri: string | undefined }) {
  const [pv, setPv] = useState<{ loading: boolean; cols: string[]; rows: unknown[][]; total: number; ms?: number; truncated?: boolean; error?: string; notDeployed?: boolean } | null>(null);
  const [stats, setStats] = useState<Record<string, ColStat> | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [sampled, setSampled] = useState<number | null>(null);

  const readSample = useCallback(async (top: number) => {
    const qs = new URLSearchParams({ top: String(top) });
    if (project) qs.set('project', project);
    const r = await clientFetch(`/api/items/dataset/${encodeURIComponent(datasetId)}/preview?${qs.toString()}`);
    const j = await r.json().catch(() => ({}));
    return { status: r.status, j };
  }, [datasetId, project]);

  const runPreview = useCallback(async () => {
    setPv({ loading: true, cols: [], rows: [], total: 0 });
    try {
      const { status, j } = await readSample(DATASET_PREVIEW_TOP);
      if (!j.ok) { setPv({ loading: false, cols: [], rows: [], total: 0, error: j.error || `Preview failed (HTTP ${status}).`, notDeployed: !!j.notDeployed }); return; }
      if (j.previewable === false) { setPv({ loading: false, cols: [], rows: [], total: 0, error: j.message || 'Not tabular — not previewable.' }); return; }
      const allRows = (j.rows || []) as unknown[][];
      setPv({ loading: false, cols: j.columns || [], rows: allRows.slice(0, DATASET_PREVIEW_TOP), total: j.rowCount ?? allRows.length, ms: j.executionMs, truncated: allRows.length > DATASET_PREVIEW_TOP || !!j.truncated });
    } catch (e: any) {
      setPv({ loading: false, cols: [], rows: [], total: 0, error: e?.message || String(e) });
    }
  }, [readSample]);

  useEffect(() => { if (uri) runPreview(); else setPv(null); }, [uri, runPreview]);

  const profile = useCallback(async () => {
    setStatsLoading(true); setStatsError(null); setStats(null); setSampled(null);
    try {
      const { status, j } = await readSample(DATASET_PROFILE_TOP);
      if (j.ok && j.previewable !== false && j.profile) {
        setStats(j.profile as Record<string, ColStat>);
        setSampled(typeof j.rowCount === 'number' ? j.rowCount : (j.rows || []).length);
      } else {
        setStatsError(j.error || j.message || `Profile failed (HTTP ${status}).`);
      }
    } catch (e: any) {
      setStatsError(e?.message || String(e));
    } finally {
      setStatsLoading(false);
    }
  }, [readSample]);

  if (!uri) return <Caption1>This version has no data URI.</Caption1>;
  if (pv?.loading || !pv) return <TableSkeleton rows={6} />;
  if (pv.error) return <ErrorBar msg={pv.error} notDeployed={pv.notDeployed} />;
  return (
    <>
      <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button size="small" icon={<TableSimple20Regular />} onClick={runPreview}>Reload preview</Button>
        <Button size="small" appearance="primary" disabled={statsLoading} onClick={profile}>{statsLoading ? 'Profiling…' : 'Profile schema'}</Button>
        <Caption1>
          {sampled !== null
            ? `Profile computed over a sample of ${sampled} row${sampled === 1 ? '' : 's'}.`
            : `The profile is computed over a sample of up to ${DATASET_PROFILE_TOP} rows.`}
        </Caption1>
      </div>
      <DeltaPreviewGrid columns={pv.cols} rows={pv.rows} rowCount={Math.min(pv.total, DATASET_PREVIEW_TOP)} executionMs={pv.ms} truncated={pv.truncated}
        columnStats={stats} statsLoading={statsLoading} statsError={statsError} mode="file" />
    </>
  );
}

export function DatasetEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const isNew = id === 'new' || id === 'create';
  const [project, setProject] = useState<string>('');
  const listUrl = `/api/items/dataset${project ? `?project=${encodeURIComponent(project)}` : ''}`;
  const [detail, reloadDetail] = useApi<{ asset: any; versions: any[] }>(isNew ? null : `/api/items/dataset/${encodeURIComponent(id)}${project ? `?project=${encodeURIComponent(project)}` : ''}`, [id, project]);
  const unlinked = !!detail.data && detail.data.asset === null;
  const [list, reload] = useApi<{ assets: any[] }>(unlinked ? listUrl : null, [project]);

  // Datasets live under the Foundry project; deep-link to the project's data
  // surface when scoped, otherwise to the hub-level data tab.
  const ribbon = useMemo(() => {
    const portalUrl = project ? `https://ai.azure.com/projects/${encodeURIComponent(project)}/data` : 'https://ai.azure.com/data';
    return buildBaseRibbon(unlinked ? reload : reloadDetail, portalUrl);
  }, [unlinked, reload, reloadDetail, project]);

  const [typeFilter, setTypeFilter] = useState<string>('');
  const [form, setForm] = useState({ name: '', dataType: 'uri_folder', dataUri: '', version: '1', description: '' });
  const [msg, setMsg] = useState<string | null>(null);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [tab, setTab] = useState<'versions' | 'preview' | 'lineage' | 'quality'>('versions');
  const [diffA, setDiffA] = useState<string>('');
  const [diffB, setDiffB] = useState<string>('');
  const [lineage] = useApi<{ producers: any[]; consumers: any[]; jobsScanned: number }>(
    isNew ? null : `/api/items/dataset/${encodeURIComponent(id)}/lineage${project ? `?project=${encodeURIComponent(project)}` : ''}`, [id, project]);

  const create = async () => {
    setMsg(null);
    const r = await clientFetch('/api/items/dataset', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...form, project: project || undefined }),
    });
    const j = await r.json();
    if (!j.ok) setMsg(refusalText(j, r.status)); else { setMsg('Created'); reloadDetail(); }
  };

  const filtered = (list.data?.assets || []).filter((a: any) => !typeFilter || a.dataType === typeFilter);

  if (isNew) return <NewItemCreateGate item={item} createLabel="Create dataset" intro="A dataset item stands for one Azure ML data asset. Create the item, then pick a file or folder in the lake or a registered datastore, and create the asset from it." />;
  if (unlinked) {
    return <Shell item={item} id={id} ribbon={ribbon}>
      <div className={s.pad}>
        <SectionHead icon={<Database20Regular />}>Foundry datasets</SectionHead>
        <div className={s.toolbar}>
          <Field label="Scope">
            <Dropdown value={project || 'hub'} selectedOptions={[project || 'hub']}
              onOptionSelect={(_, d) => setProject(d.optionValue === 'hub' ? '' : (d.optionValue || ''))}>
              <Option value="hub">Hub (all)</Option>
              {/* Real project list is fetched lazily inside ProjectPicker; for the dataset scope picker, hub is canonical. */}
            </Dropdown>
          </Field>
          <ProjectPicker value={project || null} onChange={(v) => setProject(v)} />
          <Field label="Type">
            <Dropdown value={typeFilter || 'all'} selectedOptions={[typeFilter || 'all']}
              onOptionSelect={(_, d) => setTypeFilter(d.optionValue === 'all' ? '' : (d.optionValue || ''))}>
              <Option value="all">All</Option>
              <Option value="uri_file">uri_file</Option>
              <Option value="uri_folder">uri_folder</Option>
              <Option value="mltable">mltable</Option>
            </Dropdown>
          </Field>
        </div>
        <div className={s.card}>
          <Subtitle2>New asset</Subtitle2>
          <div className={s.formRow}>
            <span>Name</span><Input value={form.name} onChange={(_, d) => setForm((f) => ({ ...f, name: d.value }))} />
            <span>Type</span>
            <Dropdown value={form.dataType} selectedOptions={[form.dataType]}
              onOptionSelect={(_, d) => d.optionValue && setForm((f) => ({ ...f, dataType: d.optionValue! }))}>
              <Option value="uri_file">uri_file</Option>
              <Option value="uri_folder">uri_folder</Option>
              <Option value="mltable">mltable</Option>
            </Dropdown>
            <span>URI</span>
            {/* AUTO-BIND (#3543, boy-scout on this file): the data URI is PICKED
                — never typed — from EITHER address family AML accepts, through
                DataUriPickDialog's two source tabs: the real DLZ ADLS Gen2
                containers (`abfss://…`) and the workspace's registered
                datastores (`azureml://datastores/<ds>/paths/<p>`). The field
                stays read-only; both families stay registerable, and neither
                tab's gate can block the other. */}
            <div className={s.toolbar} style={{ gap: tokens.spacingHorizontalS }}>
              <Input readOnly value={form.dataUri} aria-label="Data asset URI"
                placeholder="Pick a lake path or datastore path with Browse…" style={{ flex: 1, minWidth: 240 }} />
              <Button icon={<FolderOpen20Regular />} onClick={() => setBrowseOpen(true)}>Browse…</Button>
              {form.dataUri && <Button appearance="subtle" onClick={() => setForm((f) => ({ ...f, dataUri: '' }))}>Clear</Button>}
            </div>
            <span>Version</span><Input value={form.version} onChange={(_, d) => setForm((f) => ({ ...f, version: d.value }))} />
            <span>Description</span><Input value={form.description} onChange={(_, d) => setForm((f) => ({ ...f, description: d.value }))} />
          </div>
          <Button appearance="primary" onClick={create} disabled={!form.name || !form.dataUri}>Create asset</Button>
          {msg && <Caption1> {msg}</Caption1>}
        </div>
        {list.loading ? <TableSkeleton /> : list.error ? <ErrorBar msg={list.error} hint={list.hint} notDeployed={list.notDeployed} /> : filtered.length === 0 ? (
          <EmptyState icon={<Database20Regular />} title="No data assets yet"
            body="Register a uri_file, uri_folder, or mltable asset above to use it in flows, evaluations, and training jobs. Adjust the scope or type filter to broaden the list." />
        ) : (
          <div className={s.tableWrap}>
            <Table size="small">
              <TableHeader><TableRow>
                <TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Latest version</TableHeaderCell>
                <TableHeaderCell>Type</TableHeaderCell><TableHeaderCell>URI</TableHeaderCell>
              </TableRow></TableHeader>
              <TableBody>
                {filtered.map((a: any) => (
                  <TableRow key={a.id || a.name}>
                    <TableCell className={s.cell}><strong>{a.name}</strong></TableCell>
                    <TableCell className={s.cell}>{a.latestVersion || '—'}</TableCell>
                    <TableCell className={s.cell}>{a.dataType || '—'}</TableCell>
                    <TableCell className={s.cell}>{a.dataUri || '—'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
      <DataUriPickDialog open={browseOpen} onClose={() => setBrowseOpen(false)}
        onPick={(uri, dataType) => { setForm((f) => ({ ...f, dataUri: uri, dataType })); setBrowseOpen(false); }} />
    </Shell>;
  }

  // Active version drives the preview/profile panel — latest by default.
  const versions: any[] = detail.data?.versions || [];
  const activeUri = detail.data?.asset?.dataUri || versions[0]?.dataUri;

  return <Shell item={item} id={id} ribbon={ribbon}>
    <div className={s.pad}>
      {detail.loading ? <TableSkeleton rows={4} /> : detail.error && detail.code === DATASET_ITEM_NOT_FOUND ? <DatasetItemMappingNotice /> : detail.error ? <ErrorBar msg={detail.error} hint={detail.hint} notDeployed={detail.notDeployed} /> : detail.data?.asset && (
        <>
          <SectionHead icon={<Database20Regular />}>{detail.data.asset.name}</SectionHead>
          <Body1>{detail.data.asset.description || '—'}</Body1>
          <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as typeof tab)}>
            <Tab value="versions">Versions ({versions.length})</Tab>
            <Tab value="preview">Data &amp; schema</Tab>
            <Tab value="lineage">Lineage</Tab>
            <Tab value="quality">Quality &amp; drift</Tab>
          </TabList>
          {tab === 'versions' && (
            <>
            {versions.length >= 2 && (
              <div className={s.toolbar} style={{ alignItems: 'flex-end' }}>
                <Field label="Diff A">
                  <Dropdown value={diffA || versions[0]?.version} selectedOptions={[diffA || versions[0]?.version]}
                    onOptionSelect={(_, d) => setDiffA(d.optionValue || '')}>
                    {versions.map((v: any) => <Option key={v.version} value={String(v.version)}>{`v${v.version}`}</Option>)}
                  </Dropdown>
                </Field>
                <Field label="Diff B">
                  <Dropdown value={diffB || versions[1]?.version} selectedOptions={[diffB || versions[1]?.version]}
                    onOptionSelect={(_, d) => setDiffB(d.optionValue || '')}>
                    {versions.map((v: any) => <Option key={v.version} value={String(v.version)}>{`v${v.version}`}</Option>)}
                  </Dropdown>
                </Field>
                {(() => {
                  const a = versions.find((v: any) => String(v.version) === (diffA || String(versions[0]?.version)));
                  const b = versions.find((v: any) => String(v.version) === (diffB || String(versions[1]?.version)));
                  if (!a || !b) return null;
                  const changed = a.dataUri !== b.dataUri || a.dataType !== b.dataType;
                  return <Caption1>{changed ? `URI/type changed: ${a.dataType}→${b.dataType}` : 'No URI/type change between versions'}</Caption1>;
                })()}
              </div>
            )}
            <div className={s.tableWrap}>
              <Table size="small">
                <TableHeader><TableRow>
                  <TableHeaderCell>Version</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell>
                  <TableHeaderCell>URI</TableHeaderCell><TableHeaderCell>Created</TableHeaderCell>
                </TableRow></TableHeader>
                <TableBody>
                  {versions.map((v: any) => (
                    <TableRow key={v.version}>
                      <TableCell className={s.cell}><strong>{v.version}</strong></TableCell>
                      <TableCell className={s.cell}>{v.dataType || '—'}</TableCell>
                      <TableCell className={s.cell}>{v.dataUri || '—'}</TableCell>
                      <TableCell className={s.cell}>{v.createdAt || '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            </>
          )}
          {tab === 'preview' && <DatasetPreviewPanel datasetId={id} project={project} uri={activeUri} />}
          {tab === 'lineage' && (
            lineage.loading ? <TableSkeleton rows={3} /> : lineage.error ? <ErrorBar msg={lineage.error} notDeployed={lineage.notDeployed} /> : (
              (lineage.data?.producers?.length || lineage.data?.consumers?.length) ? (
                <div className={s.tableWrap}>
                  <Table size="small">
                    <TableHeader><TableRow><TableHeaderCell>Role</TableHeaderCell><TableHeaderCell>Job</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell><TableHeaderCell>Status</TableHeaderCell></TableRow></TableHeader>
                    <TableBody>
                      {(lineage.data?.producers || []).map((p: any) => <TableRow key={`pr-${p.name}`}><TableCell><Badge appearance="tint" color="brand">producer</Badge></TableCell><TableCell className={s.cell}>{p.displayName || p.name}</TableCell><TableCell className={s.cell}>{p.jobType}</TableCell><TableCell className={s.cell}>{p.status}</TableCell></TableRow>)}
                      {(lineage.data?.consumers || []).map((c: any) => <TableRow key={`co-${c.name}`}><TableCell><Badge appearance="tint">consumer</Badge></TableCell><TableCell className={s.cell}>{c.displayName || c.name}</TableCell><TableCell className={s.cell}>{c.jobType}</TableCell><TableCell className={s.cell}>{c.status}</TableCell></TableRow>)}
                    </TableBody>
                  </Table>
                </div>
              ) : <EmptyState icon={<Database20Regular />} title="No lineage yet" body={`Scanned ${lineage.data?.jobsScanned ?? 0} AML jobs; none reference this asset's URI as input or output. Run a job consuming/producing this dataset to populate lineage.`} />
            )
          )}
          {/* KNOWN-BARE G2 bar, disclosed not masked (#4359). LOOM_DRIFT_MONITOR
              has no gate-registry entry, so there is no Fix-it wizard to route
              it through yet. It reads as covered only because
              check-honest-gate-coverage's `honestGate > 0` short-circuit zeroes
              this whole file once ANY <HonestGate> mounts — see #4359. Do not
              treat this file's empty bare-gate count as evidence about this bar. */}
          {tab === 'quality' && (
            <MessageBar intent="warning"><MessageBarBody>
              <MessageBarTitle>Data quality / drift requires a Data Drift monitor</MessageBarTitle>
              Quality profiling + drift use an AML Data Drift monitor (or Synapse data quality scan) over this asset. Provision one and set <code>LOOM_DRIFT_MONITOR</code>; the Data &amp; schema tab already profiles the active version live.
            </MessageBarBody></MessageBar>
          )}
        </>
      )}
    </div>
  </Shell>;
}
