'use client';

import { clientFetch } from '@/lib/client-fetch';
/**
 * DataPipelineEditor — Fabric Data Pipeline parity rebuild.
 *
 * Three-pane layout (matches Fabric exactly):
 *   ┌──────────┬────────────────────────────────────┬───────────────┐
 *   │ Activities│      Canvas (DAG + DnD)            │  Properties  │
 *   │  palette  │                                    │   (selected) │
 *   ├──────────┴────────────────────────────────────┴───────────────┤
 *   │  Top tabs: Pipeline | Parameters | Variables | Settings | Output│
 *   └─────────────────────────────────────────────────────────────────┘
 *
 * Ribbon (above): Home (Save, Refresh, Validate, Run, Debug, Schedule,
 * Add trigger, Discard), View (Show grid, Snap to grid, Fit to screen,
 * Reset zoom), Output (pin/unpin).
 *
 * Real backend per .claude/rules/no-vaporware.md:
 *   - Save     → PUT /api/items/data-pipeline/[id] (ADF upsertPipeline)
 *   - Validate → POST /api/items/data-pipeline/[id]/validate
 *   - Run      → POST /api/items/data-pipeline/[id]/run
 *   - Debug    → POST /api/items/data-pipeline/[id]/debug
 *   - Schedule → POST /api/items/data-pipeline/[id]/triggers
 *   - Output   → GET  /api/items/data-pipeline/[id]/output[?runId=...]
 *   - List/Create → /api/items/data-pipeline
 *
 * Activities not natively supported by ADF (DataflowGen2 refresh,
 * Office365 send-email) are saveable but flagged "Save-only" with a
 * MessageBar so the editor stays honest.
 */

import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react';
import {
  Subtitle2, Caption1, Badge, Button, Spinner, Input,
  Tree, TreeItem, TreeItemLayout, Select, Field, Textarea,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  MessageBar, MessageBarBody, MessageBarTitle,
  Dialog, DialogSurface, DialogTitle, DialogBody, DialogContent, DialogActions,
  RadioGroup, Radio,
  makeStyles, mergeClasses, tokens,
  Toast, ToastTitle, useToastController, Toaster, useId,
} from '@fluentui/react-components';
// A5/G3: shared draggable divider — sizes the palette column and the
// canvas↔config-dock split with persisted sizingKeys (ux-baseline G3).
import { SplitPane } from '@/lib/components/shared/split-pane';
import { StackedSplit } from '@/lib/components/shared/stacked-split';
import {
  Play20Regular, Add20Regular, Save20Regular, ArrowSync20Regular, Delete20Regular, Flow20Regular,
  Checkmark20Regular, Bug20Regular, Clock20Regular, Settings20Regular, CloudArrowUp20Regular,
  ArrowDownload20Regular, ArrowUpload20Regular, AppsList20Regular,
  PlugConnected20Regular, Database20Regular,
  Flow24Regular, NumberSymbol20Regular, Tag20Regular, Code20Regular, CalendarClock20Regular,
} from '@fluentui/react-icons';
import { ItemEditorChrome } from './item-editor-chrome';
import { ExplainNodeDrawer, type ExplainNodeTarget } from '@/lib/components/explain-this';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import { ManagePanel } from '@/lib/components/pipeline/manage-panel';
import { PipelineManageHub } from '@/lib/components/pipeline/pipeline-manage-hub';
import { ActivityPalette } from '@/lib/components/pipeline/palette';
import { PipelineCanvas, type CanvasHandle } from '@/lib/components/pipeline/canvas';
import { PropertiesPanel } from '@/lib/components/pipeline/properties-panel';
import { TopTabs, type TopTabId } from '@/lib/components/pipeline/top-tabs';
import { TriggerWizard } from '@/lib/components/pipeline/trigger-wizard';
import type { ParamBinding } from '@/lib/components/pipeline/param-source-picker';
import { OutputPane } from '@/lib/components/pipeline/output-pane';
import { PipelineOutputDock } from '@/lib/components/pipeline/pipeline-output-dock';
import { streamDataPipelineRun } from '@/lib/components/pipeline/pipeline-debug-overlay';
import { TemplateGalleryFlyout } from '@/lib/components/pipeline/templates/gallery';
import { PIPELINE_TEMPLATES, type PipelineTemplate } from '@/lib/components/pipeline/templates/catalog';
import {
  ACTIVITY_CATALOG, findByKey, nextNameSuffix, type ActivityTypeDef,
} from '@/lib/components/pipeline/activity-catalog';
import {
  type PipelineActivity, type PipelineSpec, type PipelineParameter, type PipelineVariable,
  type PipelineParameterType, type PipelineRuntime, DEFAULT_PIPELINE_RUNTIME,
  textToSpec, specToText, paramsFromSpec, paramsToSpec, varsFromSpec, varsToSpec,
} from '@/lib/components/pipeline/types';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import type { RibbonTab } from '@/lib/components/ribbon';
import { MonacoTextarea } from '@/lib/components/editor/monaco-textarea';
// Azure-native runtime delegates (Contract B): when this unified editor is the
// one mounted for a slug — `data-pipeline`, or one of the TWO slugs that carry
// `aliasOf:'data-pipeline'` in the catalog (`adf-pipeline`, runtimePreset 'adf',
// catalog/item-types/azure-data-factory.ts:12-13; and `synapse-pipeline`,
// runtimePreset 'synapse', catalog/item-types/synapse-analytics.ts:100-101) —
// its 'adf'/'synapse' runtime paths delegate to the SAME purpose-built editors
// so bind/run/save/validate/debug/runs/triggers reuse the EXISTING
// `/api/items/{adf-pipeline|synapse-pipeline}/{id}/*` routes (no new routes, no
// duplicated binding logic).
//
// All three slugs therefore share ONE editor while their PERSISTED `c.itemType`
// stays the original slug — which is the whole of #3698: the generic
// `/api/items/[type]/[id]/…` routes match `c.itemType` EXACTLY, so the type
// handed down to the canvas must be the ITEM'S slug, never this editor's
// runtime-keyed `config.slug`. Back-compat for existing adf-pipeline /
// synapse-pipeline / geo-pipeline instances holds because
// `SynapsePipelineEditor` is PipelineEditorCore-backed — the same core this file
// delegates to. 'fabric' keeps this file's existing body.
import { AdfPipelineEditor, SynapsePipelineEditor } from './azure-services-editors';
// A12 — dock the Pipeline Copilot in the flagship editor's right rail (same pane
// the alias editors mount via pipeline-editor-core.tsx:755). It POSTs the real
// SSE orchestrator at /api/items/data-pipeline/{id}/copilot (Azure-native ADF
// backend per no-fabric-dependency.md) and applies the generated spec to THIS
// file's canvas via onApplySpec.
import { PipelineCopilotPane } from './pipeline-editor';
import { useSharedEditorStyles } from './shared-styles';
import { refusalText } from '@/lib/util/admin-refusal';
import { deletePipeline } from './pipeline-fetch';

const useLocalStyles = makeStyles({
  shell: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, padding: tokens.spacingHorizontalM, flex: 1, minHeight: 0,
  },
  topbar: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', flexWrap: 'wrap' },
  threePane: { display: 'flex', flex: 1, minHeight: '480px', gap: tokens.spacingHorizontalS },
  paletteCol: {
    flexShrink: 0,
    backgroundColor: tokens.colorNeutralBackground1,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusSmall,
    overflow: 'hidden',
    display: 'flex',
    // A5/G3: the SplitPane pane owns the column width — let the ActivityPalette
    // fill whatever width the user drags instead of its content max-width
    // (mirrors pipeline-designer.tsx paletteCol).
    '> :last-child': { maxWidth: '100%' },
  },
  centerCol: { flex: 1, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  tabBody: { padding: tokens.spacingHorizontalM, overflow: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS },

  // ── ADF-Studio designer layout (A5): palette | (canvas over config dock) ──
  // ONE vertical SplitPane (`adf-data-pipeline.config-dock`) reallocates space
  // between the canvas (which FILLS everything above the divider, exactly like
  // ADF Studio) and the bottom activity-config dock, which keeps its own
  // internal scroll. Dragging the single visible divider therefore resizes the
  // CANVAS too — the previous fixed-height canvas region + independent dock
  // divider contradicted the ADF muscle-memory it emulates
  // (research/canvas-resize.md §2.4).
  designerRow: { display: 'flex', flex: 1, minHeight: '560px', gap: tokens.spacingHorizontalS, minWidth: 0 },
  designerMain: { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 },
  // The canvas↔dock SplitPane fills the main column; the U13 output dock (when
  // pinned) stacks below it, so the split flexes instead of claiming 100%.
  dockSplit: { flex: 1, minHeight: 0, height: 'auto' },
  // StackedSplit's pane body is a block (not flex), so the canvas wrapper fills
  // it by percentage height; `stackCanvasFill` below gives the canvas pane's
  // natural-height wrapper a definite 100% so that percentage resolves.
  stackCanvasFill: {
    '& [data-pane-id="canvas"] > div:last-child > div': { height: '100%' },
  },
  canvasWrap: {
    position: 'relative',
    height: '100%',
    minHeight: 0,
    display: 'flex',
    overflow: 'hidden',
    borderRadius: tokens.borderRadiusMedium,
  },

  // ── Web-5.0 polish: elevated, interactive start-cards (blank / practice /
  //    templates). Flat→shadow4, hover→shadow16, brand-accented hairline. ──
  startCard: {
    cursor: 'pointer',
    padding: tokens.spacingHorizontalXL,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4,
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalS,
    minWidth: 0,
    overflowWrap: 'anywhere',
    transitionProperty: 'box-shadow, border-color, transform',
    transitionDuration: tokens.durationNormal,
    transitionTimingFunction: tokens.curveEasyEase,
    ':hover': {
      boxShadow: tokens.shadow16,
      borderTopColor: tokens.colorBrandStroke1,
      borderRightColor: tokens.colorBrandStroke1,
      borderBottomColor: tokens.colorBrandStroke1,
      borderLeftColor: tokens.colorBrandStroke1,
    },
  },
  startCardDisabled: {
    cursor: 'not-allowed',
    opacity: 0.6,
    ':hover': {
      boxShadow: tokens.shadow4,
      borderTopColor: tokens.colorNeutralStroke2,
      borderRightColor: tokens.colorNeutralStroke2,
      borderBottomColor: tokens.colorNeutralStroke2,
      borderLeftColor: tokens.colorNeutralStroke2,
    },
  },
  cardIcon: { color: tokens.colorBrandForeground1, fontSize: '24px' },
  sectionHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
});

function useStyles() {
  const shared = useSharedEditorStyles();
  const local = useLocalStyles();
  return useMemo(() => ({ ...shared, ...local }), [shared, local]);
}

interface WorkspaceLite { id: string; name: string; isOnDedicatedCapacity?: boolean; }
interface PipelineLite { id: string; displayName: string; description?: string; }

function fromB64(b: string): string {
  try {
    return typeof window === 'undefined' ? Buffer.from(b, 'base64').toString('utf-8')
      : decodeURIComponent(escape(atob(b)));
  } catch { return ''; }
}

// ── Activity-config dock (A5: shared vertical SplitPane) ────────────────────
// The dock is the sized ("primary") pane of ONE vertical SplitPane; the canvas
// flex-fills everything above the divider (the ADF Studio model — dragging the
// divider reallocates canvas↔dock space). Raw px below are resize bounds that
// no Fluent token expresses (documented carve-out from web3-ui).
const DOCK_DEFAULT_PX = 300;      // initial dock height
// Legacy persistence (kept for the one-time migration; never deleted so a
// downgrade still finds them): the A5 SplitPane sizingKey, the pre-A5
// custom-divider key, and the U13 output dock's ResizableCanvasRegion key.
const DOCK_SIZING_KEY = 'adf-data-pipeline.config-dock';
const LEGACY_DOCK_STORAGE_KEY = 'loom.dockHeight.adf-data-pipeline';
const LEGACY_OUTPUT_DOCK_STORAGE_KEY = 'loom.canvasHeight.data-pipeline-output-dock';
const OUTPUT_DOCK_DEFAULT_PX = 300;

// #3699 Phase 3 — the designer's ONE StackedSplit (canvas | configDock |
// outputDock). `loom.stackedsplit.<key>` holds `{v:1, shares, collapsed}`.
export const DESIGNER_STACK_KEY = 'data-pipeline.designer-stack';
export const DESIGNER_STACK_STORAGE_KEY = `loom.stackedsplit.${DESIGNER_STACK_KEY}`;
const OUTPUT_PANE_ID = 'outputDock';
// Reference stack height the legacy px sizes are converted against. Shares are
// relative weights, so the exact value only matters for the canvas↔dock ratio
// (≈ designerRow min-height 560 + chrome).
const STACK_REF_PX = 640;
const STACK_CANVAS_MIN_PX = 120;
const STACK_DOCK_MIN_PX = 80;

/**
 * Convert legacy px sizes to StackedSplit flex shares.
 *
 * Legacy layout: canvas = H - config (output dock closed, the default state),
 * and with the output dock open it took `output` px MORE off the bottom.
 * Shares are weights over the EXPANDED panes, so we pick them such that:
 *   - output closed: canvas:config = (REF - config):config   (as the old SplitPane)
 *   - output open:   output / total = output / REF            (as the old region)
 * i.e. canvas = REF - config, config = config, output = output*REF / (REF - output).
 * Inputs are clamped so a wild stored value cannot produce a degenerate stack.
 */
export function pxToStackShares(configPx: number, outputPx: number): { canvas: number; configDock: number; outputDock: number } {
  const cfg = Math.min(Math.max(configPx, STACK_DOCK_MIN_PX), STACK_REF_PX - STACK_CANVAS_MIN_PX);
  const out = Math.min(Math.max(outputPx, STACK_DOCK_MIN_PX), STACK_REF_PX * 0.9);
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  return {
    canvas: r3(STACK_REF_PX - cfg),
    configDock: r3(cfg),
    outputDock: r3((out * STACK_REF_PX) / (STACK_REF_PX - out)),
  };
}

export const DESIGNER_STACK_DEFAULT_SHARES = pxToStackShares(DOCK_DEFAULT_PX, OUTPUT_DOCK_DEFAULT_PX);

const parseLegacyPx = (raw: string | null): number | null => {
  if (raw == null) return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * One-time seed of the StackedSplit key from the legacy px keys (G3). Never
 * overwrites an existing new-format key; malformed legacy values are ignored;
 * legacy keys are left in place. Never throws.
 */
export function migrateDesignerStackLayout(storage: StorageLike): void {
  try {
    if (storage.getItem(DESIGNER_STACK_STORAGE_KEY) != null) return;
    const cfg = parseLegacyPx(storage.getItem(`loom.splitpane.${DOCK_SIZING_KEY}`))
      ?? parseLegacyPx(storage.getItem(LEGACY_DOCK_STORAGE_KEY));
    const out = parseLegacyPx(storage.getItem(LEGACY_OUTPUT_DOCK_STORAGE_KEY));
    if (cfg == null && out == null) return;
    const sh = pxToStackShares(cfg ?? DOCK_DEFAULT_PX, out ?? OUTPUT_DOCK_DEFAULT_PX);
    storage.setItem(DESIGNER_STACK_STORAGE_KEY, JSON.stringify({
      v: 1,
      shares: { canvas: sh.canvas, configDock: sh.configDock, [OUTPUT_PANE_ID]: sh.outputDock },
      collapsed: { [OUTPUT_PANE_ID]: true },
    }));
  } catch { /* storage unavailable / quota — defaults apply */ }
}

/** Set the persisted output-dock collapsed flag, leaving everything else untouched. */
export function writeOutputDockCollapsed(storage: StorageLike, collapsed: boolean): void {
  try {
    const raw = storage.getItem(DESIGNER_STACK_STORAGE_KEY);
    let parsed: { v?: unknown; shares?: unknown; collapsed?: Record<string, unknown> } | null = null;
    if (raw != null) { try { parsed = JSON.parse(raw); } catch { parsed = null; } }
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
      // Nothing valid stored — the pane's defaultCollapsed already matches state.
      if (raw != null) return;
      parsed = { v: 1, shares: {}, collapsed: {} };
    }
    const cur = parsed.collapsed && typeof parsed.collapsed === 'object' ? parsed.collapsed : {};
    if (cur[OUTPUT_PANE_ID] === collapsed) return;
    storage.setItem(DESIGNER_STACK_STORAGE_KEY, JSON.stringify({ ...parsed, collapsed: { ...cur, [OUTPUT_PANE_ID]: collapsed } }));
  } catch { /* storage unavailable */ }
}

const STARTER: PipelineSpec = {
  properties: {
    activities: [],
    parameters: {},
    variables: {},
    annotations: [],
  },
};

function useWorkspaces() {
  const [workspaces, setWorkspaces] = useState<WorkspaceLite[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true); setError(null); setHint(null);
    try {
      const r = await clientFetch('/api/loom/workspaces');
      const j = await r.json();
      if (!j.ok) { setError(refusalText(j, 'failed')); setHint(j.hint || null); setWorkspaces([]); }
      else setWorkspaces(j.workspaces || []);
    } catch (e: any) { setError(e?.message || String(e)); setWorkspaces([]); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  return { workspaces, error, hint, loading };
}

interface Props {
  item: FabricItemType;
  id: string;
  /**
   * Lock the runtime selector to this backend (Contract D). Set by the item
   * page when the opened slug is an alias/preset (e.g. `adf-pipeline` →
   * runtimePreset 'adf', `synapse-pipeline` → 'synapse'). When undefined the
   * selector defaults to the Azure-native ADF runtime and stays user-changeable.
   */
  runtimePreset?: PipelineRuntime;
  /**
   * Instantiate this template's spec onto the canvas on mount when creating a
   * NEW pipeline (Contract F — e.g. the geo-pipeline alias passes 'geo-enrich').
   */
  templateId?: string;
}

export function DataPipelineEditor({ item, id, runtimePreset, templateId }: Props) {
  const s = useStyles();
  const ws = useWorkspaces();

  /**
   * #3698 — THIS ITEM'S REAL catalog slug, for every GENERIC item route.
   *
   * This one editor opens for THREE slugs: `data-pipeline` plus `adf-pipeline`
   * and `synapse-pipeline`, which BOTH carry `aliasOf:'data-pipeline'` (see
   * `catalog/item-types/azure-data-factory.ts` and `synapse-analytics.ts`), so
   * the item page resolves them onto this editor while the URL — and the
   * PERSISTED `c.itemType` — stay the original slug.
   *
   * The generic routes under `/api/items/[type]/[id]/…` and
   * `/api/cosmos-items/[type]/[id]` match `c.itemType` EXACTLY, so a hardcoded
   * `'data-pipeline'` 404s for every adf-/synapse-pipeline item. Use this, never
   * a literal, for those. (The per-runtime ADF/Synapse BFF routes are a separate
   * contract — they take the runtime-keyed slug and accept the alias explicitly
   * via their own ACCEPTED_TYPES.)
   */
  const itemSlug = item.slug;

  // ── Runtime selector (Contract A/B) — the ONE unified pipeline authoring
  //    experience. 'adf' (Azure-native ADF, standalone factory) is the DEFAULT
  //    per no-fabric-dependency.md. 'synapse' is the Azure-native Synapse path.
  //    'fabric' is STRICTLY opt-in: selectable only when a Fabric workspace is
  //    bound, never auto-selected, never a gate. When a runtimePreset prop is
  //    set, the selector is locked. Two slugs reach THIS editor with a preset,
  //    both via `aliasOf:'data-pipeline'`: `adf-pipeline` (preset 'adf') and
  //    `synapse-pipeline` (preset 'synapse'). geo-pipeline (templateOf → 'adf'
  //    preset + templateId) also reaches this editor and locks to ADF.
  const [runtime, setRuntime] = useState<PipelineRuntime>(runtimePreset ?? DEFAULT_PIPELINE_RUNTIME);
  useEffect(() => { if (runtimePreset) setRuntime(runtimePreset); }, [runtimePreset]);
  const runtimeLocked = !!runtimePreset;
  // The Fabric path reuses the existing /api/loom/workspaces picker below; the
  // 'fabric' option is enabled only once at least one Fabric workspace is
  // reachable (i.e. a workspace IS bound). We never auto-select it.
  const fabricAvailable = (ws.workspaces?.length ?? 0) > 0;
  const toastId = useId('pipeline-toaster');
  const { dispatchToast } = useToastController(toastId);
  const canvasRef = useRef<CanvasHandle>(null);

  // Workspace / pipeline picker state
  const [workspaceId, setWorkspaceId] = useState('');
  const [pipelines, setPipelines] = useState<PipelineLite[] | null>(null);
  const [pipelineId, setPipelineId] = useState('');
  const [listErr, setListErr] = useState<string | null>(null);
  const [listHint, setListHint] = useState<string | null>(null);
  const [detailErr, setDetailErr] = useState<string | null>(null);

  // Spec state — single source of truth: a parsed PipelineSpec.
  const [spec, setSpec] = useState<PipelineSpec>(STARTER);
  const [dirty, setDirty] = useState(false);

  // Editor chrome state
  const [topTab, setTopTab] = useState<TopTabId>('pipeline');
  // U13 — the in-canvas Output dock (ADF's output strip below the canvas).
  // Opens automatically when a ribbon Debug run starts; user-resizable
  // (persisted under its own key) and dismissible.
  const [outputDockOpen, setOutputDockOpen] = useState(false);
  const [selectedActivity, setSelectedActivity] = useState<string | null>(null);
  // "Explain this step" (W19) — the activity name whose node-scoped Explain
  // drawer is open (null = closed). Set by the canvas node Explain action.
  const [explainActivity, setExplainActivity] = useState<string | null>(null);
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [showGrid, setShowGrid] = useState(true);
  const [outputPinned, setOutputPinned] = useState(false);

  // A5 + #3699 — one-time key migration: carry the dock heights users dragged
  // under the older layouts (pre-A5 loom.dockHeight.*, the A5 SplitPane key,
  // the U13 output-region key) into the StackedSplit key, so the chosen sizes
  // survive the layout-model change. A lazy initializer runs during the FIRST
  // render — before the StackedSplit child's mount effect reads its key. The
  // output dock always starts closed per session (outputDockOpen=false), so
  // the persisted collapsed flag is reconciled to that too.
  useState<null>(() => {
    if (typeof window !== 'undefined') {
      try {
        migrateDesignerStackLayout(window.localStorage);
        writeOutputDockCollapsed(window.localStorage, true);
      } catch { /* storage unavailable (private mode / quota) — defaults apply */ }
    }
    return null;
  });
  // The ONE writer of output-dock open/closed from the ribbon / debug run.
  // StackedSplit's collapse is uncontrolled (it re-reads storage when the
  // pane's defaultCollapsed flips), so mirror the flag into storage FIRST, then
  // flip state. Chevron clicks take the opposite path via onLayoutChange.
  const setOutputDock = useCallback((open: boolean) => {
    if (typeof window !== 'undefined') writeOutputDockCollapsed(window.localStorage, !open);
    setOutputDockOpen(open);
  }, []);

  // Lifecycle state
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [debugging, setDebugging] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validation, setValidation] = useState<{ ok: boolean; message: string } | null>(null);

  // Create dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

  // Schedule dialog
  const [scheduleOpen, setScheduleOpen] = useState(false);
  // Manage hub (linked services / datasets) — Synapse-backed, the Azure-native
  // default for the Fabric data pipeline item.
  const [manageOpen, setManageOpen] = useState(false);
  // Catalog-driven Manage hub (connector gallery + dataset wizard + IR manager)
  // — the Wave-2 authoring foundation, surfaced additively alongside ManagePanel.
  const [manageHubOpen, setManageHubOpen] = useState(false);
  const [manageHubTab, setManageHubTab] = useState<'linked-services' | 'datasets' | 'integration-runtimes'>('linked-services');
  const openManageHub = useCallback((tab: 'linked-services' | 'datasets' | 'integration-runtimes') => {
    setManageHubTab(tab); setManageHubOpen(true);
  }, []);
  const [triggerName, setTriggerName] = useState('');
  const [triggerBusy, setTriggerBusy] = useState(false);
  const [triggerErr, setTriggerErr] = useState<string | null>(null);
  const [triggers, setTriggers] = useState<Array<{ name: string; type?: string; runtimeState?: string }>>([]);
  // F4: which schedule-time parameter sources the deployment has configured.
  const [paramSources, setParamSources] = useState<{ kvAvailable: boolean; appConfigAvailable: boolean }>(
    { kvAvailable: false, appConfigAvailable: false },
  );

  // "Practice with sample data" landing-card state. Seeds real ADLS + runs a
  // real ADF copy pipeline — honest gate when LOOM_SAMPLE_ADLS is unset.
  const [seeding, setSeeding] = useState(false);
  const [seedErr, setSeedErr] = useState<string | null>(null);
  const [seedErrIntent, setSeedErrIntent] = useState<'warning' | 'error'>('error');

  // ── Import / Export / Template gallery (F3 + F28) ──
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ============ Loaders ============
  const loadList = useCallback(async (wsId: string) => {
    setListErr(null); setListHint(null);
    try {
      const r = await clientFetch(`/api/items/data-pipeline?workspaceId=${encodeURIComponent(wsId)}`);
      const j = await r.json();
      if (!j.ok) { setPipelines([]); setListErr(refusalText(j)); setListHint(j.hint); return; }
      setPipelines(j.pipelines || []);
      if ((j.pipelines || []).length && !pipelineId) setPipelineId(j.pipelines[0].id);
    } catch (e: any) { setPipelines([]); setListErr(e?.message || String(e)); }
  }, [pipelineId]);

  const loadDetail = useCallback(async (wsId: string, pId: string) => {
    setDetailErr(null);
    try {
      const r = await clientFetch(`/api/items/data-pipeline/${encodeURIComponent(pId)}?workspaceId=${encodeURIComponent(wsId)}`);
      const j = await r.json();
      if (!j.ok) { setDetailErr(refusalText(j)); return; }
      // The detail route returns `definition` as the raw ADF pipeline JSON
      // (with `properties.activities`). Older format had `parts: [...]`
      // (Fabric InlineBase64) which we still tolerate for back-compat.
      let nextSpec: PipelineSpec | null = null;
      const def = j.definition;
      if (def?.properties) {
        nextSpec = { name: def.name, properties: def.properties };
      } else if (def?.parts) {
        const part = def.parts.find((p: any) => /pipeline-content\.json$/.test(p.path));
        if (part?.payload) {
          const decoded = fromB64(part.payload);
          nextSpec = textToSpec(decoded);
        }
      }
      // Contract F race-guard: on the primary inline-create flow loadDetail
      // resolves the just-persisted (still-empty) definition. If the template
      // seed has already fired, an empty load here would clobber the seeded
      // geo-enrich canvas — so never overwrite a seeded template with an empty
      // spec. A real saved pipeline (non-empty activities) always loads.
      const loadedActivities = nextSpec?.properties?.activities?.length ?? 0;
      if (templateSeeded.current && loadedActivities === 0) {
        setDirty(false);
        setSelectedActivity(null);
        return;
      }
      setSpec(nextSpec || STARTER);
      setDirty(false);
      setSelectedActivity(null);
    } catch (e: any) { setDetailErr(e?.message || String(e)); }
  }, []);

  const loadTriggers = useCallback(async (wsId: string, pId: string) => {
    try {
      const r = await clientFetch(`/api/items/data-pipeline/${encodeURIComponent(pId)}/triggers?workspaceId=${encodeURIComponent(wsId)}`);
      const j = await r.json();
      if (j.ok) {
        setTriggers(j.triggers || []);
        if (j.paramSources) setParamSources(j.paramSources);
      }
    } catch { /* keep last */ }
  }, []);

  // Resolve THIS item's workspace + bind to its pipeline id from the route id,
  // so a deep-linked / app-installed pipeline auto-loads its canvas instead of
  // showing an empty "Select a workspace" state with the activities stranded in
  // the bundle banner. Mirrors the notebook editor's wsId self-resolution.
  useEffect(() => {
    if (!id || id === 'new' || workspaceId) return;
    let alive = true;
    (async () => {
      try {
        const r = await clientFetch(`/api/cosmos-items/${encodeURIComponent(itemSlug)}/${encodeURIComponent(id)}`);
        const j = await r.json().catch(() => ({}));
        if (alive && j?.workspaceId) { setWorkspaceId(j.workspaceId); setPipelineId(id); }
      } catch { /* fall back to manual workspace pick */ }
    })();
    return () => { alive = false; };
  }, [id, workspaceId]);

  useEffect(() => { if (workspaceId) loadList(workspaceId); }, [workspaceId, loadList]);
  useEffect(() => {
    if (workspaceId && pipelineId) {
      loadDetail(workspaceId, pipelineId);
      loadTriggers(workspaceId, pipelineId);
    }
  }, [workspaceId, pipelineId, loadDetail, loadTriggers]);

  // ============ Derived ============
  const activities = spec.properties.activities;

  /**
   * #3755 / #3549 — THE EMPTY-PIPELINE GATE, ON THIS EDITOR'S OWN CONTROLS.
   *
   * #3696 gated Run / Debug / Add-trigger inside `PipelineEditorCore`, and this file
   * delegates to that core for the mainline open (`!templateId && runtime is adf|synapse`,
   * see the branch near the bottom). It does NOT delegate for a TEMPLATED create
   * (`templateId` set) or for the opt-in `runtime === 'fabric'`, and on those two paths
   * this file's own Run (Run/Debug/Publish group), Debug and Schedule / Add-trigger
   * controls were reachable with zero `seedIncomplete` consumers app-wide — so a pipeline
   * bound to a real-but-EMPTY backing object could still be run, debugged and put on a
   * recurrence, every execution reporting Succeeded having done nothing. That is exactly
   * the defect #3549 exists to close, surviving on the two paths the core never sees.
   *
   * WHERE THE FLAG COMES FROM HERE, and why it is not `autoBind.seedError`.
   * `seedError` is produced by the ADF/Synapse *bind* route, which these two paths do not
   * call — there is no bind GET on the Fabric runtime, and a templated create authors its
   * graph client-side. What IS available, and is the same property `seedError` is a proxy
   * for, is the canvas itself: this editor's Run/Debug PUBLISH `spec` and then execute it
   * (`publishToAdf` → `/run`), so an activity-less `spec` means the thing that gets run is
   * empty by construction. Deriving the gate from the graph rather than from a server flag
   * also means it cannot go stale against the surface the user is looking at, which was
   * SHOULD-FIX 4 of the #3549 review.
   *
   * NOT an error banner, per ux-baseline.md §6: a freshly created item opens clean, with
   * the compute controls disabled and a title naming the reason. Save / Validate / Publish
   * / Import / Templates all stay live, so the way OUT of the state is the surface itself.
   */
  const seedIncomplete = activities.length === 0;
  const EMPTY_PIPELINE_TITLE =
    'This pipeline is empty — add at least one activity before running or scheduling it';

  const parameters = useMemo<PipelineParameter[]>(() => paramsFromSpec(spec), [spec]);
  const variables = useMemo<PipelineVariable[]>(() => varsFromSpec(spec), [spec]);
  const selected = activities.find((a) => a.name === selectedActivity) || null;

  const errorActivities = useMemo(() => {
    return activities.filter((a) => {
      const def = ACTIVITY_CATALOG.find((c) => c.type === a.type);
      return def && !def.runnable;
    });
  }, [activities]);

  // "Explain this step" (W19) target — resolves the focused activity's JSON plus
  // its in-canvas neighbors (upstream = the steps it dependsOn; downstream = the
  // steps that dependOn it) so the node-scoped Explain drawer can ground the AOAI
  // call on the single step in the context of the DAG around it.
  const explainNodeTarget = useMemo<ExplainNodeTarget | null>(() => {
    if (!explainActivity) return null;
    const focus = activities.find((a) => a.name === explainActivity);
    if (!focus) return null;
    const upstream = (focus.dependsOn || []).map((d) => d.activity).filter(Boolean);
    const downstream = activities
      .filter((a) => (a.dependsOn || []).some((d) => d.activity === focus.name))
      .map((a) => a.name);
    return { name: focus.name, definition: focus, upstream, downstream };
  }, [explainActivity, activities]);

  // ============ Spec mutators ============
  const patchSpec = (updater: (prev: PipelineSpec) => PipelineSpec) => {
    setSpec((prev) => {
      const next = updater(prev);
      setDirty(true);
      return next;
    });
  };

  const insertActivity = useCallback((def: ActivityTypeDef) => {
    let newName = '';
    patchSpec((prev) => {
      const n = nextNameSuffix(prev.properties.activities, def.namePrefix);
      newName = `${def.namePrefix}${n}`;
      const a = def.build(newName);
      return {
        ...prev,
        properties: {
          ...prev.properties,
          activities: [...prev.properties.activities, a],
        },
      };
    });
    setTimeout(() => { if (newName) setSelectedActivity(newName); }, 0);
  }, []);

  const patchActivity = useCallback((name: string, patch: Partial<PipelineActivity>) => {
    patchSpec((prev) => ({
      ...prev,
      properties: {
        ...prev.properties,
        activities: prev.properties.activities.map((a) => a.name === name ? { ...a, ...patch } : a),
      },
    }));
    if (patch.name && patch.name !== name) setSelectedActivity(patch.name);
  }, []);

  const deleteActivity = useCallback((name: string) => {
    patchSpec((prev) => ({
      ...prev,
      properties: {
        ...prev.properties,
        activities: prev.properties.activities
          .filter((a) => a.name !== name)
          .map((a) => ({
            ...a,
            dependsOn: (a.dependsOn || []).filter((d) => d.activity !== name),
          })),
      },
    }));
    setSelectedActivity(null);
  }, []);

  // Wire a dependency from→to (drag a node's output port to another node's
  // input port). The port dragged from carries the ADF/Synapse dependency
  // CONDITION — Succeeded / Failed / Completed / Skipped — which the canvas
  // passes as `cond`. (Before 2026-07-17 this hardcoded 'Succeeded', so every
  // edge — no matter which coloured port — became a success dependency, which
  // read as "the other connect types are missing".) Cycle-guarded so the DAG
  // stays acyclic. An existing from→to edge gains the new condition (ADF allows
  // multiple conditions on one dependency, e.g. Succeeded + Skipped).
  const connect = useCallback((from: string, to: string, cond: 'Succeeded' | 'Failed' | 'Completed' | 'Skipped' = 'Succeeded') => {
    if (from === to) return;
    patchSpec((prev) => {
      const acts = prev.properties.activities;
      // ancestry walk from `from`; refuse if `to` already an ancestor
      const ancestors = new Set<string>();
      const stack = [from];
      while (stack.length) {
        const cur = stack.pop()!;
        const node = acts.find((a) => a.name === cur);
        for (const d of node?.dependsOn || []) {
          if (!ancestors.has(d.activity)) { ancestors.add(d.activity); stack.push(d.activity); }
        }
      }
      if (ancestors.has(to)) return prev;
      return {
        ...prev,
        properties: {
          ...prev.properties,
          activities: acts.map((a) => {
            if (a.name !== to) return a;
            const deps = a.dependsOn || [];
            const existing = deps.find((d) => d.activity === from);
            if (existing) {
              // Same edge already there — add the condition if it's a new one.
              const conds = existing.dependencyConditions || [];
              if (conds.includes(cond)) return a;
              return {
                ...a,
                dependsOn: deps.map((d) =>
                  d.activity === from ? { ...d, dependencyConditions: [...conds, cond] } : d,
                ),
              };
            }
            return { ...a, dependsOn: [...deps, { activity: from, dependencyConditions: [cond] }] };
          }),
        },
      };
    });
  }, []);

  // ============ Backend actions ============
  const save = useCallback(async () => {
    if (!workspaceId || !pipelineId) return;
    setSaving(true); setDetailErr(null);
    try {
      const payload = {
        definition: {
          name: spec.name,
          properties: spec.properties,
        },
      };
      const r = await clientFetch(`/api/items/data-pipeline/${encodeURIComponent(pipelineId)}?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (!j.ok) {
        setDetailErr(refusalText(j, 'save failed'));
        dispatchToast(<Toast><ToastTitle>Save failed: {refusalText(j, 'unknown')}</ToastTitle></Toast>, { intent: 'error' });
      } else {
        setDirty(false);
        dispatchToast(<Toast><ToastTitle>Saved.</ToastTitle></Toast>, { intent: 'success' });
      }
    } catch (e: any) {
      setDetailErr(e?.message || String(e));
      dispatchToast(<Toast><ToastTitle>Save failed: {e?.message || e}</ToastTitle></Toast>, { intent: 'error' });
    } finally { setSaving(false); }
  }, [workspaceId, pipelineId, spec, dispatchToast]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (workspaceId && pipelineId && dirty && !saving) save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [workspaceId, pipelineId, dirty, saving, save]);

  const validate = useCallback(async () => {
    if (!workspaceId || !pipelineId) return;
    setValidating(true); setValidation(null);
    try {
      const r = await clientFetch(`/api/items/data-pipeline/${encodeURIComponent(pipelineId)}/validate?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ definition: { properties: spec.properties } }),
      });
      const j = await r.json();
      const warnCount = j.validation?.warningCount ?? 0;
      const actCount = j.validation?.activities?.length ?? activities.length;
      const okMsg = j.ok
        ? `Validation passed — ${actCount} activit${actCount === 1 ? 'y' : 'ies'} checked${warnCount ? `, ${warnCount} warning${warnCount === 1 ? '' : 's'}` : ''}.`
        : `Validation failed: ${refusalText(j, 'unknown')}`;
      setValidation({ ok: !!j.ok, message: okMsg });
      dispatchToast(
        <Toast><ToastTitle>{okMsg}</ToastTitle></Toast>,
        { intent: j.ok ? 'success' : 'error' },
      );
    } catch (e: any) {
      setValidation({ ok: false, message: e?.message || String(e) });
      dispatchToast(<Toast><ToastTitle>Validate failed: {e?.message || e}</ToastTitle></Toast>, { intent: 'error' });
    } finally { setValidating(false); }
  }, [workspaceId, pipelineId, spec, activities.length, dispatchToast]);

  // Publish the current canvas to a LIVE Azure Data Factory pipeline (creates
  // the ADF backing + stamps adfPipelineName) so Run / Debug / Schedule work.
  // This is the concrete resolution for the "no ADF backing yet" gate. Returns
  // true on success so Run/Debug can publish-then-retry transparently.
  const publishToAdf = useCallback(async (): Promise<boolean> => {
    if (!workspaceId || !pipelineId) return false;
    const r = await clientFetch(`/api/items/data-pipeline/${encodeURIComponent(pipelineId)}/publish?workspaceId=${encodeURIComponent(workspaceId)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ definition: { name: spec.name, properties: spec.properties } }),
    });
    const j = await r.json();
    if (!j.ok) {
      dispatchToast(<Toast><ToastTitle>Publish failed: {j.gate?.remediation || refusalText(j)}</ToastTitle></Toast>, { intent: 'error' });
      return false;
    }
    setDirty(false);
    dispatchToast(<Toast><ToastTitle>Published to ADF · {j.adfPipelineName}</ToastTitle></Toast>, { intent: 'success' });
    return true;
  }, [workspaceId, pipelineId, spec, dispatchToast]);

  const publish = useCallback(async () => {
    setPublishing(true);
    try { await publishToAdf(); } finally { setPublishing(false); }
  }, [publishToAdf]);

  const run = useCallback(async () => {
    if (!workspaceId || !pipelineId) return;
    setRunning(true);
    try {
      const url = `/api/items/data-pipeline/${encodeURIComponent(pipelineId)}/run?workspaceId=${encodeURIComponent(workspaceId)}`;
      let r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
      let j = await r.json();
      // Not yet backed by ADF → publish, then retry once. No dead-end.
      if (!j.ok && (j.gate || /no ADF backing/i.test(j.error || ''))) {
        dispatchToast(<Toast><ToastTitle>Publishing to ADF first…</ToastTitle></Toast>, { intent: 'info' });
        if (await publishToAdf()) {
          r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
          j = await r.json();
        }
      }
      if (!j.ok) dispatchToast(<Toast><ToastTitle>Run failed: {j.gate?.remediation || refusalText(j)}</ToastTitle></Toast>, { intent: 'error' });
      else {
        dispatchToast(<Toast><ToastTitle>Run queued · {j.runId?.slice(0, 8)}</ToastTitle></Toast>, { intent: 'success' });
        setTopTab('output');
      }
    } finally { setRunning(false); }
  }, [workspaceId, pipelineId, dispatchToast, publishToAdf]);

  // U13 — stream a ribbon-dispatched debug run's per-activity receipts onto
  // the canvas via the shared overlay poller (SAME /output route the Output
  // pane reads — one run path; rerun callbacks dispatch REAL recovery runs).
  const streamRunToCanvas = useCallback((initialRunId: string) => {
    if (!workspaceId || !pipelineId) return;
    streamDataPipelineRun({
      workspaceId, pipelineId, runId: initialRunId,
      notify: (message, intent) =>
        dispatchToast(<Toast><ToastTitle>{message}</ToastTitle></Toast>, { intent }),
    });
  }, [workspaceId, pipelineId, dispatchToast]);

  const debug = useCallback(async () => {
    if (!workspaceId || !pipelineId) return;
    setDebugging(true);
    try {
      const url = `/api/items/data-pipeline/${encodeURIComponent(pipelineId)}/debug?workspaceId=${encodeURIComponent(workspaceId)}`;
      let r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
      let j = await r.json();
      if (!j.ok && (j.gate || /no ADF backing/i.test(j.error || ''))) {
        dispatchToast(<Toast><ToastTitle>Publishing to ADF first…</ToastTitle></Toast>, { intent: 'info' });
        if (await publishToAdf()) {
          r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
          j = await r.json();
        }
      }
      if (!j.ok) dispatchToast(<Toast><ToastTitle>Debug failed: {j.gate?.remediation || refusalText(j)}</ToastTitle></Toast>, { intent: 'error' });
      else {
        dispatchToast(<Toast><ToastTitle>Debug run started · {j.runId?.slice(0, 8)}</ToastTitle></Toast>, { intent: 'success' });
        // U13 ADF parity — stay ON the canvas: paint per-activity status on
        // the nodes and open the Output dock below (instead of leaving for
        // the Output tab, which hid the graph while the run streamed).
        if (j.runId) streamRunToCanvas(j.runId);
        setTopTab('pipeline');
        setOutputDock(true);
      }
    } finally { setDebugging(false); }
  }, [workspaceId, pipelineId, dispatchToast, publishToAdf, streamRunToCanvas, setOutputDock]);

  const create = useCallback(async () => {
    if (!workspaceId || !createName.trim()) return;
    setCreateBusy(true); setCreateErr(null);
    try {
      // #3549-adjacent: POST /api/items/data-pipeline reads `definition.properties`
      // directly (the same flat ADF shape the PUT/save route and `upsertPipeline`
      // consume — see [id]/route.ts's `body.definition.properties || body.definition`).
      // This used to wrap STARTER in a Fabric git-integration `parts[].payload`
      // (base64 JSON) envelope, which the route never reads, so
      // `body?.definition?.properties` was always `undefined` and the route's own
      // `|| { activities: [] }` fallback fired unconditionally. Harmless today only
      // because STARTER itself is empty — the mismatch would silently drop any
      // future non-empty starter/template content sent through this exact call.
      const definition = { properties: STARTER.properties };
      const r = await clientFetch(`/api/items/data-pipeline?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: createName.trim(), definition }),
      });
      const j = await r.json();
      if (!j.ok) { setCreateErr(refusalText(j, 'create failed')); return; }
      setCreateOpen(false); setCreateName('');
      await loadList(workspaceId);
      if (j.pipeline?.id) setPipelineId(j.pipeline.id);
      if (j.gate) dispatchToast(<Toast><ToastTitle>Saved in Loom only. {j.gate.reason}</ToastTitle></Toast>, { intent: 'warning' });
    } finally { setCreateBusy(false); }
  }, [workspaceId, createName, loadList, dispatchToast]);

  const del = useCallback(async () => {
    if (!workspaceId || !pipelineId || !confirm('Delete this pipeline? This cannot be undone.')) return;
    const r = await deletePipeline(workspaceId, pipelineId);
    setDetailErr(r.error ? `The pipeline was not deleted. ${r.error}` : null); if (r.error) return;
    setPipelineId('');
    await loadList(workspaceId);
  }, [workspaceId, pipelineId, loadList]);

  const discard = useCallback(() => {
    if (!workspaceId || !pipelineId) return;
    if (dirty && !confirm('Discard unsaved changes?')) return;
    loadDetail(workspaceId, pipelineId);
  }, [workspaceId, pipelineId, dirty, loadDetail]);

  // "Practice with sample data" — seed real ADLS Gen2 with a sample CSV, create
  // + run an ADF copy pipeline, then navigate to the generated pipeline item and
  // surface its Output tab. No simulated success: an honest MessageBar renders
  // the precise infra gate when LOOM_SAMPLE_ADLS / ADF is unset.
  const practiceWithSampleData = useCallback(async () => {
    setSeedErr(null);
    if (!workspaceId) {
      setSeedErr('Select a workspace first (dropdown above) before seeding sample data.');
      setSeedErrIntent('warning');
      return;
    }
    setSeeding(true);
    try {
      const r = await clientFetch('/api/items/data-pipeline/practice-seed', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId }),
      });
      const j = await r.json();
      if (!j.ok) {
        setSeedErr(j.gate?.remediation || j.gate?.reason || refusalText(j, 'Seeding failed'));
        setSeedErrIntent(j.gate ? 'warning' : 'error');
        return;
      }
      // Navigate to the generated pipeline and surface its real run in Output.
      setPipelineId(j.pipelineId);
      setTopTab('output');
      await loadList(workspaceId);
      dispatchToast(
        <Toast><ToastTitle>Sample data seeded · run {String(j.runId || '').slice(0, 8)} queued</ToastTitle></Toast>,
        { intent: 'success' },
      );
    } catch (e: any) {
      setSeedErr(e?.message || String(e));
      setSeedErrIntent('error');
    } finally { setSeeding(false); }
  }, [workspaceId, dispatchToast, loadList]);

  // ── Export: GET the packaged .zip and trigger a browser download ──
  const exportPipeline = useCallback(async () => {
    if (!workspaceId || !pipelineId) return;
    try {
      const r = await clientFetch(
        `/api/items/data-pipeline/${encodeURIComponent(pipelineId)}/export?workspaceId=${encodeURIComponent(workspaceId)}`,
      );
      if (!r.ok) {
        const j = await r.json().catch(() => ({} as any));
        dispatchToast(<Toast><ToastTitle>Export failed: {refusalText(j, r.statusText)}</ToastTitle></Toast>, { intent: 'error' });
        return;
      }
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(spec.name || 'pipeline').replace(/[^\w\s-]/g, '_')}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      dispatchToast(<Toast><ToastTitle>Exported.</ToastTitle></Toast>, { intent: 'success' });
    } catch (e: any) {
      dispatchToast(<Toast><ToastTitle>Export error: {e?.message || e}</ToastTitle></Toast>, { intent: 'error' });
    }
  }, [workspaceId, pipelineId, spec.name, dispatchToast]);

  // ── Import: POST the .zip; on success reload the list and select it ──
  const importPipeline = useCallback(async (file: File) => {
    if (!workspaceId) return;
    setImportErr(null);
    const form = new FormData();
    form.append('file', file);
    try {
      const r = await clientFetch(
        `/api/items/data-pipeline/import?workspaceId=${encodeURIComponent(workspaceId)}&displayName=${encodeURIComponent(file.name.replace(/\.zip$/i, ''))}`,
        { method: 'POST', body: form },
      );
      const j = await r.json().catch(() => ({ ok: false, error: r.statusText }));
      if (!j.ok) {
        setImportErr(refusalText(j, 'import failed'));
        dispatchToast(<Toast><ToastTitle>Import failed: {refusalText(j)}</ToastTitle></Toast>, { intent: 'error' });
        return;
      }
      await loadList(workspaceId);
      if (j.pipeline?.id) setPipelineId(j.pipeline.id);
      dispatchToast(<Toast><ToastTitle>Imported &ldquo;{j.pipeline?.displayName}&rdquo;
        {j.gate ? ` (Loom only — ${j.gate.reason})` : j.adfPublished ? ' and published to ADF.' : '.'}
      </ToastTitle></Toast>, { intent: j.gate ? 'warning' : 'success' });
    } catch (e: any) {
      setImportErr(e?.message || String(e));
      dispatchToast(<Toast><ToastTitle>Import error: {e?.message || e}</ToastTitle></Toast>, { intent: 'error' });
    }
  }, [workspaceId, loadList, dispatchToast]);

  // ── Template gallery: instantiate the selected spec onto the canvas ──
  const instantiateTemplate = useCallback((templateSpec: PipelineSpec, t: PipelineTemplate) => {
    patchSpec(() => ({
      ...templateSpec,
      name: `${templateSpec.name || t.id}_${Date.now().toString(36)}`,
    }));
    setSelectedActivity(null);
    setTopTab('pipeline');
    dispatchToast(
      <Toast><ToastTitle>Template &ldquo;{t.title}&rdquo; loaded — wire in linked services and datasets, then Save.</ToastTitle></Toast>,
      { intent: 'info' },
    );
  }, [dispatchToast]);

  // ── Contract F: when opened with a templateId (e.g. the geo-pipeline alias →
  //    'geo-enrich'), instantiate that template's complete, ADF-runnable spec
  //    onto the canvas once. This must fire for BOTH the legacy no-workspace
  //    flow (id==='new', router.push('/items/geo-pipeline/new')) AND the primary
  //    Wave-C inline-create flow, where new-item-dialog.tsx persists the
  //    data-pipeline item FIRST then navigates to
  //    /items/data-pipeline/<REAL_ID>?runtime=adf&templateId=geo-enrich. In that
  //    case `id` is a real persisted id and loadDetail loads the still-empty
  //    STARTER definition — so the seed MUST run on a freshly-created item too,
  //    else the user gets a BLANK pipeline instead of the geo-enrichment they
  //    picked (a no-vaporware violation). We no longer gate on id==='new';
  //    instead we seed whenever the loaded canvas is still empty. Re-seeding is
  //    impossible (templateSeeded ref) and a saved pipeline is never clobbered
  //    (activities.length>0 guard). `activities.length` is in the deps so the
  //    seed re-evaluates AFTER loadDetail resolves the empty persisted spec.
  const templateSeeded = useRef(false);
  useEffect(() => {
    if (templateSeeded.current) return;
    if (!templateId) return;
    if (activities.length > 0) return;
    const t = PIPELINE_TEMPLATES.find((x) => x.id === templateId);
    if (!t) return;
    templateSeeded.current = true;
    instantiateTemplate(t.spec, t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateId, id, activities.length, instantiateTemplate]);

  // Create any ADF trigger type from the guided wizard's payload (no JSON/cron).
  // paramBindings carry per-parameter value sources (direct / Key Vault / App
  // Config); the BFF route resolves KV/App Config server-side at creation time.
  const createTriggerWith = useCallback(async (
    name: string,
    properties: Record<string, unknown>,
    paramBindings: Record<string, ParamBinding>,
  ) => {
    if (!workspaceId || !pipelineId || !name.trim()) return;
    setTriggerBusy(true); setTriggerErr(null);
    try {
      const r = await clientFetch(`/api/items/data-pipeline/${encodeURIComponent(pipelineId)}/triggers?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), properties, parameterBindings: paramBindings }),
      });
      const j = await r.json();
      if (!j.ok) { setTriggerErr(refusalText(j, 'create failed')); return; }
      setScheduleOpen(false); setTriggerName('');
      await loadTriggers(workspaceId, pipelineId);
      dispatchToast(<Toast><ToastTitle>Trigger created — start it from the list below.</ToastTitle></Toast>, { intent: 'success' });
    } finally { setTriggerBusy(false); }
  }, [workspaceId, pipelineId, loadTriggers, dispatchToast]);

  const startStopTrigger = useCallback(async (name: string, action: 'start' | 'stop') => {
    if (!workspaceId || !pipelineId) return;
    const r = await clientFetch(`/api/items/data-pipeline/${encodeURIComponent(pipelineId)}/triggers?workspaceId=${encodeURIComponent(workspaceId)}&triggerName=${encodeURIComponent(name)}&action=${action}`, {
      method: 'PUT',
    });
    const j = await r.json();
    if (!j.ok) dispatchToast(<Toast><ToastTitle>{action} failed: {refusalText(j)}</ToastTitle></Toast>, { intent: 'error' });
    else {
      dispatchToast(<Toast><ToastTitle>Trigger {action}ed.</ToastTitle></Toast>, { intent: 'success' });
      await loadTriggers(workspaceId, pipelineId);
    }
  }, [workspaceId, pipelineId, loadTriggers, dispatchToast]);

  // ============ Ribbon ============
  // #3755 — every control that puts THIS pipeline on a compute gates on
  // `seedIncomplete`, exactly as `buildPipelineRibbon` does for the core-backed
  // twin: Run, Debug, Schedule AND Add trigger. Enumerated together rather than
  // fixed one at a time, because that is how #3696 round 3 left `Add trigger`
  // live next to a correctly-greyed Run — and a schedule trigger over an empty
  // pipeline is strictly worse than a single manual one, being unattended and
  // repeating.
  const canRun = !running && !!pipelineId && !seedIncomplete;
  const canDebug = !debugging && !!pipelineId && !seedIncomplete;
  const canSchedule = !!pipelineId && !seedIncomplete;
  const canSave = !saving && !!pipelineId && dirty;
  const canValidate = !validating && !!pipelineId;
  const canDelete = !!pipelineId;
  const canCreate = !!workspaceId;
  const canDiscard = !!pipelineId;

  const ribbon: RibbonTab[] = useMemo(() => [
    {
      id: 'home', label: 'Home', groups: [
        { label: 'Item', actions: [
          { label: 'New pipeline', icon: <Add20Regular />, onClick: canCreate ? () => setCreateOpen(true) : undefined, disabled: !canCreate },
          { label: saving ? 'Saving…' : 'Save', icon: <Save20Regular />, onClick: canSave ? save : undefined, disabled: !canSave },
          { label: 'Refresh', icon: <ArrowSync20Regular />, onClick: workspaceId ? () => loadList(workspaceId) : undefined, disabled: !workspaceId },
          { label: 'Discard', onClick: canDiscard ? discard : undefined, disabled: !canDiscard || !dirty },
        ]},
        { label: 'Validate', actions: [
          { label: validating ? 'Validating…' : 'Validate', icon: <Checkmark20Regular />, onClick: canValidate ? validate : undefined, disabled: !canValidate },
        ]},
        { label: 'Manage', actions: [
          { label: 'Manage', icon: <Settings20Regular />, onClick: () => setManageOpen(true), title: 'Linked services and datasets (quick)' },
          { label: 'Linked services', icon: <PlugConnected20Regular />, onClick: () => openManageHub('linked-services'), title: 'Connector gallery — browse 30+ connectors and create a connection' },
          { label: 'Datasets', icon: <Database20Regular />, onClick: () => openManageHub('datasets'), title: 'New dataset wizard — connector → connection → shape → schema' },
        ]},
        { label: 'Run', actions: [
          { label: publishing ? 'Publishing…' : 'Publish', icon: <CloudArrowUp20Regular />, onClick: pipelineId && !publishing ? publish : undefined, disabled: !pipelineId || publishing, title: 'Deploy this pipeline to Azure Data Factory so it can Run / Debug / schedule' },
          { label: running ? 'Queuing…' : 'Run', icon: <Play20Regular />, onClick: canRun ? run : undefined, disabled: !canRun, title: seedIncomplete ? EMPTY_PIPELINE_TITLE : undefined },
          { label: debugging ? 'Debugging…' : 'Debug', icon: <Bug20Regular />, onClick: canDebug ? debug : undefined, disabled: !canDebug, title: seedIncomplete ? EMPTY_PIPELINE_TITLE : undefined },
        ]},
        { label: 'Schedule', actions: [
          { label: 'Schedule', icon: <Clock20Regular />, onClick: canSchedule ? () => setScheduleOpen(true) : undefined, disabled: !canSchedule, title: seedIncomplete ? EMPTY_PIPELINE_TITLE : undefined },
          { label: 'Add trigger', onClick: canSchedule ? () => setScheduleOpen(true) : undefined, disabled: !canSchedule, title: seedIncomplete ? EMPTY_PIPELINE_TITLE : undefined },
        ]},
        { label: 'Delete', actions: [
          { label: 'Delete', icon: <Delete20Regular />, onClick: canDelete ? del : undefined, disabled: !canDelete },
        ]},
        { label: 'Import / Export', actions: [
          { label: 'Export', icon: <ArrowDownload20Regular />, onClick: pipelineId ? exportPipeline : undefined, disabled: !pipelineId, title: 'Download this pipeline as a .zip (pipeline-content.json)' },
          { label: 'Import', icon: <ArrowUpload20Regular />, onClick: workspaceId ? () => fileInputRef.current?.click() : undefined, disabled: !workspaceId, title: 'Import a pipeline from a .zip' },
          { label: 'Templates', icon: <AppsList20Regular />, onClick: () => setGalleryOpen(true), title: 'Open the curated template gallery' },
        ]},
      ],
    },
    {
      id: 'view', label: 'View', groups: [
        { label: 'Grid', actions: [
          { label: showGrid ? 'Hide grid' : 'Show grid', onClick: () => setShowGrid((v) => !v) },
          { label: snapToGrid ? 'Snap: on' : 'Snap: off', onClick: () => setSnapToGrid((v) => !v) },
        ]},
        { label: 'Zoom', actions: [
          { label: 'Fit to screen', onClick: () => canvasRef.current?.fitToScreen() },
          { label: 'Reset zoom', onClick: () => canvasRef.current?.resetZoom() },
        ]},
      ],
    },
    {
      id: 'output', label: 'Output', groups: [
        { label: 'Output', actions: [
          { label: outputPinned ? 'Unpin' : 'Pin output', onClick: () => setOutputPinned((v) => !v) },
          { label: 'Open Output tab', onClick: pipelineId ? () => setTopTab('output') : undefined, disabled: !pipelineId },
          // U13 — toggle the in-canvas Output dock (run receipts + canvas together).
          { label: outputDockOpen ? 'Hide output dock' : 'Show output dock', onClick: pipelineId ? () => { setOutputDock(!outputDockOpen); setTopTab('pipeline'); } : undefined, disabled: !pipelineId },
        ]},
      ],
    },
  ], [
    canCreate, saving, canSave, save, workspaceId, loadList, canDiscard, dirty, discard,
    validating, canValidate, validate, running, canRun, run, debugging, canDebug, debug,
    publish, publishing,
    pipelineId, canDelete, del, showGrid, snapToGrid, outputPinned, outputDockOpen, setOutputDock,
    exportPipeline, openManageHub,
  ]);

  // ============ Render ============
  // Runtime selector (Contract A/B) — rendered at the top of EVERY runtime path
  // so this stays the single, unified pipeline authoring experience. Fluent v9
  // RadioGroup, Loom tokens only (web3-ui), no JSON/freeform. Locked (read-only
  // Caption) when the editor was opened from an alias/preset slug.
  const runtimeSelector = (
    <div
      style={{
        display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS,
        padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
        backgroundColor: tokens.colorNeutralBackground1,
        border: `1px solid ${tokens.colorNeutralStroke2}`,
        borderRadius: tokens.borderRadiusMedium,
      }}
    >
      <div className={s.sectionHead}>
        <Flow20Regular style={{ color: tokens.colorBrandForeground1 }} />
        <Subtitle2>Runtime</Subtitle2>
        {runtimeLocked && <Badge size="small" appearance="outline" color="brand">{runtime === 'adf' ? 'ADF preset' : runtime === 'synapse' ? 'Synapse preset' : 'preset'}</Badge>}
      </div>
      <RadioGroup
        layout="horizontal"
        value={runtime}
        disabled={runtimeLocked}
        onChange={(_, d) => {
          const next = d.value as PipelineRuntime;
          // Never auto-/force-select fabric without a bound workspace.
          if (next === 'fabric' && !fabricAvailable) return;
          setRuntime(next);
        }}
        aria-label="Pipeline runtime"
      >
        <Radio value="adf" label="Azure Data Factory (standalone)" />
        <Radio value="synapse" label="Synapse workspace" />
        <Radio value="fabric" label="Microsoft Fabric (opt-in)" disabled={!fabricAvailable} />
      </RadioGroup>
      {runtimeLocked ? (
        <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
          Runtime is locked to the{' '}
          {runtime === 'synapse' ? 'Synapse' : 'Azure Data Factory'} preset for this item type.
        </Caption1>
      ) : !fabricAvailable ? (
        <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
          Azure Data Factory is the default. Bind a Fabric workspace to enable the Microsoft Fabric runtime (opt-in).
        </Caption1>
      ) : (
        <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
          Azure-native by default — ADF or Synapse. Microsoft Fabric is opt-in.
        </Caption1>
      )}
    </div>
  );

  // For the Azure-native runtimes ('adf' / 'synapse') delegate the full
  // bind/run/save/validate/debug/runs/triggers surface to the SAME purpose-built
  // editors (Contract B) — they consume the existing
  // `/api/items/{adf-pipeline|synapse-pipeline}/{id}/*` routes and ship the same
  // rich three-pane designer. We only prepend the runtime selector so the user
  // can switch backends. (Note: the `synapse-pipeline` SLUG also carries
  // aliasOf:'data-pipeline', so it reaches this editor and then delegates here
  // via its 'synapse' runtimePreset; this delegation ALSO fires when the user
  // picks the 'synapse' runtime inside the unified editor.) 'fabric' keeps this
  // file's existing body below.
  //
  // Exception (Contract F): when this editor is hosting a TEMPLATE instantiation
  // (templateId set, e.g. the geo-pipeline alias → 'geo-enrich'), we stay on
  // THIS file's own canvas so the seeded, ADF-runnable spec is visible and
  // editable here (the delegate editors take no spec/template prop). This holds
  // for the legacy id==='new' flow AND the primary Wave-C inline-create flow,
  // where the data-pipeline item is persisted FIRST and we arrive with a real
  // id plus ?templateId=… — delegating to <AdfPipelineEditor> there would show a
  // BLANK pipeline (it has no spec prop), dropping the geo-enrichment the user
  // picked. A `templateId` is only present for templated creates (geo-pipeline /
  // templated data-pipeline); plain adf-pipeline / synapse-pipeline instances
  // carry none, so they still delegate exactly as before (back-compat intact).
  const hostTemplate = !!templateId;
  if (!hostTemplate && (runtime === 'adf' || runtime === 'synapse')) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minHeight: 0, flex: 1 }}>
        <Toaster toasterId={toastId} />
        {runtimeSelector}
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {runtime === 'adf'
            ? <AdfPipelineEditor item={item} id={id} />
            : <SynapsePipelineEditor item={item} id={id} />}
        </div>
      </div>
    );
  }

  return (
    <ItemEditorChrome splitKeyPrefix={item.slug} item={item} id={id} ribbon={ribbon} dirty={dirty}
      rightPanelLabel="Copilot"
      explain={{ family: 'pipeline', getDefinition: () => ({ properties: spec.properties }) }}
      rightPanel={
        // A12 — docked Pipeline Copilot. ItemEditorChrome renders this in a
        // collapsible right rail (Fluent v9 CollapseToggle / CollapsedRail,
        // per-surface persisted, dark-legible) exactly like the alias editors
        // (pipeline-editor-core.tsx:755), so the palette|canvas|properties
        // designer below is untouched. The pane streams real SSE from
        // /api/items/data-pipeline/{id}/copilot and applies the generated spec
        // to THIS file's canvas (setSpec is the spec source-of-truth at :311);
        // mirrors applyGeneratedSpec at pipeline-editor-core.tsx:594.
        //
        // A12 id-mismatch fix: the canvas and EVERY real action (Save/Run/
        // Debug/Triggers) operate on `pipelineId` — the selected pipeline,
        // which defaults to the first in the workspace (loadList :506), NOT the
        // route `id`. Anchoring the Copilot to the route `id` let it generate /
        // run against a DIFFERENT pipeline than the one on the canvas. Bind the
        // pane to the SAME `pipelineId` (falling back to the route `id` only
        // while unbound, when `bound` is null and no request fires anyway) so
        // Copilot always targets the pipeline the user sees.
        <PipelineCopilotPane
          apiBase={`/api/items/data-pipeline/${encodeURIComponent(pipelineId || id)}`}
          bound={pipelineId || null}
          onApplySpec={(genSpec) => {
            setSpec(genSpec);
            setDirty(true);
            setSelectedActivity(null);
            setTopTab('pipeline');
            setTimeout(() => canvasRef.current?.fitToScreen(), 150);
          }}
        />
      }
      leftPanel={
        <div className={s.treePad}>
          <div className={s.sectionHead} style={{ marginBottom: tokens.spacingVerticalS }}>
            <Flow24Regular style={{ color: tokens.colorBrandForeground1 }} />
            <Subtitle2>Pipelines</Subtitle2>
          </div>
          {!workspaceId && <Caption1>Select a workspace.</Caption1>}
          {workspaceId && pipelines === null && <Spinner size="tiny" label="Loading…" />}
          {pipelines && pipelines.length === 0 && !listErr && <Caption1>No pipelines.</Caption1>}
          <Tree aria-label="Pipelines">
            {(pipelines || []).map((p) => (
              <TreeItem key={p.id} itemType="leaf" value={p.id} onClick={() => setPipelineId(p.id)}>
                <TreeItemLayout iconBefore={<Flow20Regular />}>
                  {pipelineId === p.id ? <strong>{p.displayName}</strong> : p.displayName}
                </TreeItemLayout>
              </TreeItem>
            ))}
          </Tree>
        </div>
      }
      main={
        <div className={s.shell}>
          <Toaster toasterId={toastId} />
          {/* "Explain this step" (W19) — node-scoped Explain drawer, opened by a
              pipeline node's inline Explain action. Real AOAI over the single
              activity + its canvas/lineage neighbors. */}
          <ExplainNodeDrawer
            open={!!explainActivity}
            onOpenChange={(o) => { if (!o) setExplainActivity(null); }}
            itemType={itemSlug}
            itemId={pipelineId || id}
            family="pipeline"
            node={explainNodeTarget}
          />
          {runtimeSelector}
          <div className={s.topbar}>
            <Badge appearance="filled" color="brand">
              {runtime === 'adf' ? 'Azure Data Factory' : runtime === 'synapse' ? 'Synapse pipeline' : 'Microsoft Fabric'}
            </Badge>
            <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: 280 }}>
              <Caption1>Workspace</Caption1>
              <Select value={workspaceId} onChange={(_, d) => setWorkspaceId(d.value)} disabled={ws.loading || (ws.workspaces?.length ?? 0) === 0}>
                {!workspaceId && <option value="">{ws.loading ? 'Loading workspaces…' : 'Select a workspace'}</option>}
                {(ws.workspaces || []).map((w) => (
                  <option key={w.id} value={w.id}>{w.name}{w.isOnDedicatedCapacity ? ' · F/P SKU' : ''}</option>
                ))}
              </Select>
            </div>
            {dirty && <Badge appearance="outline" color="warning">unsaved</Badge>}
            {validation && (
              <Badge appearance="filled" color={validation.ok ? 'success' : 'danger'}>
                {validation.ok ? 'Validated' : 'Invalid'}
              </Badge>
            )}
            {errorActivities.length > 0 && (
              <Badge appearance="outline" color="warning" title={`${errorActivities.length} activity(s) will not run on ADF backing`}>
                {errorActivities.length} save-only
              </Badge>
            )}
          </div>

          {(ws.error || listErr) && (
            <MessageBar intent="error">
              <MessageBarBody>
                <MessageBarTitle>Fabric not reachable</MessageBarTitle>
                {ws.error || listErr}
                {(ws.hint || listHint) && <><br /><Caption1>{ws.hint || listHint}</Caption1></>}
              </MessageBarBody>
            </MessageBar>
          )}
          {detailErr && <MessageBar intent="error"><MessageBarBody>{detailErr}</MessageBarBody></MessageBar>}

          {/* Onboarding banner + start cards: only while the canvas is EMPTY and
              no pipeline is bound. The moment the first activity is dropped (or a
              pipeline loads), collapse them so the designer + the selected-node
              properties panel get the full height — previously they stayed
              (pipelineId still null until Save) and squeezed the properties into
              a tiny bottom strip you could only read by collapsing the palette. */}
          {!pipelineId && activities.length === 0 && (
            <div>
              {seedErr && (
                <MessageBar intent={seedErrIntent} style={{ marginBottom: tokens.spacingVerticalS }}>
                  <MessageBarBody>
                    <MessageBarTitle>Practice with sample data</MessageBarTitle>
                    {seedErr}
                  </MessageBarBody>
                </MessageBar>
              )}
              <MessageBar intent="info" style={{ marginBottom: tokens.spacingVerticalS }}>
                <MessageBarBody>
                  Pipelines run Azure-native by default — switch the <strong>Runtime</strong> above to
                  <strong> Azure Data Factory</strong> (the default) or <strong>Synapse</strong> to author against
                  Azure with no Fabric capacity required. The <strong>Microsoft Fabric</strong> runtime shown here
                  is opt-in. Design your pipeline below — drag activities from the palette onto the canvas and wire
                  them up. To <strong>Save / Validate / Run</strong> against the Fabric backing, pick a workspace and
                  pipeline from the left rail, click <strong>New pipeline</strong>, or start from a card below.
                </MessageBarBody>
              </MessageBar>
              <TileGrid minTileWidth={220}>
                {/* Card: Start with a blank canvas */}
                <div
                  role="button"
                  tabIndex={0}
                  className={mergeClasses(s.startCard, !canCreate && s.startCardDisabled)}
                  onClick={canCreate ? () => setCreateOpen(true) : undefined}
                  onKeyDown={(e) => { if (canCreate && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setCreateOpen(true); } }}
                >
                  <Add20Regular className={s.cardIcon} />
                  <Subtitle2>Start with blank canvas</Subtitle2>
                  <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                    Create an empty pipeline and drag activities from the palette.
                    {!canCreate ? ' Select a workspace first.' : ''}
                  </Caption1>
                </div>

                {/* Card: Practice with sample data (real ADLS seed + ADF run) */}
                <div
                  role="button"
                  tabIndex={0}
                  aria-busy={seeding}
                  className={s.startCard}
                  style={seeding ? { cursor: 'default' } : undefined}
                  onClick={seeding ? undefined : practiceWithSampleData}
                  onKeyDown={(e) => { if (!seeding && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); practiceWithSampleData(); } }}
                >
                  {seeding
                    ? <Spinner size="extra-small" label="Seeding ADLS…" />
                    : <CloudArrowUp20Regular className={s.cardIcon} />}
                  <Subtitle2>Practice with sample data</Subtitle2>
                  <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                    Seed a real CSV to ADLS Gen2, run an auto-generated copy pipeline,
                    and see live Output rows — no mock data.
                  </Caption1>
                </div>

                {/* Card: Templates gallery — opens the real curated gallery */}
                <div
                  role="button"
                  tabIndex={0}
                  className={s.startCard}
                  onClick={() => setGalleryOpen(true)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setGalleryOpen(true); } }}
                >
                  <AppsList20Regular className={s.cardIcon} />
                  <Subtitle2>Templates gallery</Subtitle2>
                  <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                    Curated templates: incremental copy, metadata-driven, ForEach patterns.
                  </Caption1>
                </div>
              </TileGrid>
            </div>
          )}

          {/* Visual designer always renders so the canvas + palette are
              available even before a backend pipeline is selected. Only the
              ribbon's Save/Validate/Run wire to the live Fabric backing. */}
          {(
            <TopTabs active={topTab} onChange={setTopTab}
              counts={{
                parameters: parameters.length,
                variables: variables.length,
                pipeline: activities.length,
              }}>
              {topTab === 'pipeline' && (
                <div className={s.designerRow}>
                  {/* A5/G3: the palette | designer split is user-draggable
                      (keyboard-accessible) and persisted under
                      loom.splitpane.adf-data-pipeline.palette — mirroring the
                      pipeline designer's palette split. */}
                  <SplitPane
                    direction="horizontal"
                    primary="first"
                    storageKey="adf-data-pipeline.palette"
                    defaultSize={280}
                    minSize={260}
                    maxSize={440}
                    dividerLabel="Resize activities palette"
                  >
                    <div className={s.paletteCol}>
                      <ActivityPalette onInsert={(d) => insertActivity(d)} />
                    </div>
                    <div className={s.designerMain}>
                      {/* #3699 Phase 3: ONE 3-pane StackedSplit (canvas | activity
                          config dock | output dock) replaces the old canvas↔dock
                          SplitPane + separate output dock, so growing any dock
                          reflows the others (docks first, canvas last) and each
                          dock collapses to its header. Layout persisted under
                          loom.stackedsplit.data-pipeline.designer-stack.
                          Output-dock collapse has ONE owner: `outputDockOpen`
                          (writes go through setOutputDock; chevron clicks come
                          back via onLayoutChange). */}
                      <StackedSplit
                        sizingKey={DESIGNER_STACK_KEY}
                        className={mergeClasses(s.dockSplit, s.stackCanvasFill)}
                        onLayoutChange={(st) => setOutputDockOpen(!st.collapsed[OUTPUT_PANE_ID])}
                        panes={[
                          {
                            id: 'canvas',
                            role: 'canvas',
                            title: 'Pipeline canvas',
                            collapsible: false,
                            defaultFlex: DESIGNER_STACK_DEFAULT_SHARES.canvas,
                            content: (
                              <div className={s.canvasWrap}>
                                <PipelineCanvas
                                  ref={canvasRef}
                                  activities={activities}
                                  selectedName={selectedActivity || undefined}
                                  onSelect={setSelectedActivity}
                                  snapToGrid={snapToGrid}
                                  showGrid={showGrid}
                                  onDropPaletteKey={(key) => {
                                    const def = findByKey(key);
                                    if (def) insertActivity(def);
                                  }}
                                  onConnect={connect}
                                  onDeleteActivity={deleteActivity}
                                  onExplainNode={setExplainActivity}
                                  aiSuggest
                                  itemType={itemSlug}
                                  itemId={pipelineId || undefined}
                                />
                              </div>
                            ),
                          },
                          // Bottom-docked activity configuration — own scroll.
                          {
                            id: 'configDock',
                            role: 'dock',
                            title: 'Activity configuration',
                            minHeight: 80,
                            defaultFlex: DESIGNER_STACK_DEFAULT_SHARES.configDock,
                            content: (
                              <PropertiesPanel
                                activity={selected}
                                allActivities={activities}
                                parameters={parameters}
                                variables={variables}
                                layout="dock"
                                itemId={pipelineId}
                                pipelineId={pipelineId}
                                workspaceId={workspaceId}
                                apiSlug="data-pipeline"
                                onPatch={(patch) => { if (selected) patchActivity(selected.name, patch); }}
                                onDelete={() => { if (selected) deleteActivity(selected.name); }}
                              />
                            ),
                          },
                          // U13 — the Output dock (ADF's output strip below the
                          // canvas): run receipts + graph together. The pane only
                          // exists once a pipeline is bound (pipelineId gate).
                          ...(pipelineId ? [{
                            id: OUTPUT_PANE_ID,
                            role: 'dock' as const,
                            title: 'Output',
                            minHeight: 80,
                            defaultFlex: DESIGNER_STACK_DEFAULT_SHARES.outputDock,
                            defaultCollapsed: !outputDockOpen,
                            headerActions: (
                              <Button size="small" appearance="subtle" onClick={() => setTopTab('output')}>
                                Open full tab
                              </Button>
                            ),
                            content: (
                              <PipelineOutputDock
                                layout="dock"
                                workspaceId={workspaceId}
                                pipelineId={pipelineId}
                                pipelineParams={parameters}
                                paramNames={parameters.map((p) => p.name)}
                                variableNames={variables.map((v) => v.name)}
                                activityNames={activities.map((a) => a.name)}
                                onOpenFullTab={() => setTopTab('output')}
                                onClose={() => setOutputDock(false)}
                              />
                            ),
                          }] : []),
                        ]}
                      />
                    </div>
                  </SplitPane>
                </div>
              )}

              {topTab === 'parameters' && (
                <div className={s.tabBody}>
                  <div className={s.sectionHead}>
                    <NumberSymbol20Regular style={{ color: tokens.colorBrandForeground1 }} />
                    <Subtitle2>Pipeline parameters</Subtitle2>
                  </div>
                  <Caption1>Typed inputs passed in at run time. Reference with <code>@pipeline().parameters.&lt;name&gt;</code>.</Caption1>
                  <Table size="small">
                    <TableHeader>
                      <TableRow>
                        <TableHeaderCell>Name</TableHeaderCell>
                        <TableHeaderCell>Type</TableHeaderCell>
                        <TableHeaderCell>Default value</TableHeaderCell>
                        <TableHeaderCell></TableHeaderCell>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {parameters.length === 0 && (
                        <TableRow><TableCell colSpan={4}><Caption1>No parameters yet.</Caption1></TableCell></TableRow>
                      )}
                      {parameters.map((p) => (
                        <TableRow key={p.name}>
                          <TableCell>
                            <Input size="small" value={p.name}
                              onChange={(_, d) => patchSpec((prev) => {
                                const next = parameters.map((x) => x.name === p.name ? { ...x, name: d.value } : x);
                                return { ...prev, properties: { ...prev.properties, parameters: paramsToSpec(next) } };
                              })} />
                          </TableCell>
                          <TableCell>
                            <Select size="small" value={p.type}
                              onChange={(_, d) => patchSpec((prev) => {
                                const next = parameters.map((x) => x.name === p.name ? { ...x, type: d.value as PipelineParameterType } : x);
                                return { ...prev, properties: { ...prev.properties, parameters: paramsToSpec(next) } };
                              })}>
                              <option value="string">string</option>
                              <option value="int">int</option>
                              <option value="float">float</option>
                              <option value="bool">bool</option>
                              <option value="array">array</option>
                              <option value="object">object</option>
                              <option value="secureString">secureString</option>
                            </Select>
                          </TableCell>
                          <TableCell>
                            <Input size="small" value={String(p.defaultValue ?? '')}
                              onChange={(_, d) => patchSpec((prev) => {
                                const next = parameters.map((x) => x.name === p.name ? { ...x, defaultValue: d.value } : x);
                                return { ...prev, properties: { ...prev.properties, parameters: paramsToSpec(next) } };
                              })} />
                          </TableCell>
                          <TableCell>
                            <Button size="small" appearance="subtle" icon={<Delete20Regular />}
                              aria-label="Delete parameter"
                              onClick={() => patchSpec((prev) => {
                                const next = parameters.filter((x) => x.name !== p.name);
                                return { ...prev, properties: { ...prev.properties, parameters: paramsToSpec(next) } };
                              })} />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  <Button size="small" icon={<Add20Regular />}
                    onClick={() => patchSpec((prev) => {
                      const n = parameters.length + 1;
                      const next: PipelineParameter[] = [...parameters, { name: `param${n}`, type: 'string', defaultValue: '' }];
                      return { ...prev, properties: { ...prev.properties, parameters: paramsToSpec(next) } };
                    })}>Add parameter</Button>
                </div>
              )}

              {topTab === 'variables' && (
                <div className={s.tabBody}>
                  <div className={s.sectionHead}>
                    <Tag20Regular style={{ color: tokens.colorBrandForeground1 }} />
                    <Subtitle2>Pipeline variables</Subtitle2>
                  </div>
                  <Caption1>Scoped variables you can SetVariable / AppendVariable from activities.</Caption1>
                  <Table size="small">
                    <TableHeader>
                      <TableRow>
                        <TableHeaderCell>Name</TableHeaderCell>
                        <TableHeaderCell>Type</TableHeaderCell>
                        <TableHeaderCell>Default value</TableHeaderCell>
                        <TableHeaderCell></TableHeaderCell>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {variables.length === 0 && (
                        <TableRow><TableCell colSpan={4}><Caption1>No variables yet.</Caption1></TableCell></TableRow>
                      )}
                      {variables.map((v) => (
                        <TableRow key={v.name}>
                          <TableCell>
                            <Input size="small" value={v.name}
                              onChange={(_, d) => patchSpec((prev) => {
                                const next = variables.map((x) => x.name === v.name ? { ...x, name: d.value } : x);
                                return { ...prev, properties: { ...prev.properties, variables: varsToSpec(next) } };
                              })} />
                          </TableCell>
                          <TableCell>
                            <Select size="small" value={v.type}
                              onChange={(_, d) => patchSpec((prev) => {
                                const next = variables.map((x) => x.name === v.name ? { ...x, type: d.value as PipelineVariable['type'] } : x);
                                return { ...prev, properties: { ...prev.properties, variables: varsToSpec(next) } };
                              })}>
                              <option value="String">String</option>
                              <option value="Boolean">Boolean</option>
                              <option value="Array">Array</option>
                            </Select>
                          </TableCell>
                          <TableCell>
                            <Input size="small" value={String(v.defaultValue ?? '')}
                              onChange={(_, d) => patchSpec((prev) => {
                                const next = variables.map((x) => x.name === v.name ? { ...x, defaultValue: d.value } : x);
                                return { ...prev, properties: { ...prev.properties, variables: varsToSpec(next) } };
                              })} />
                          </TableCell>
                          <TableCell>
                            <Button size="small" appearance="subtle" icon={<Delete20Regular />}
                              aria-label="Delete variable"
                              onClick={() => patchSpec((prev) => {
                                const next = variables.filter((x) => x.name !== v.name);
                                return { ...prev, properties: { ...prev.properties, variables: varsToSpec(next) } };
                              })} />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  <Button size="small" icon={<Add20Regular />}
                    onClick={() => patchSpec((prev) => {
                      const n = variables.length + 1;
                      const next: PipelineVariable[] = [...variables, { name: `var${n}`, type: 'String', defaultValue: '' }];
                      return { ...prev, properties: { ...prev.properties, variables: varsToSpec(next) } };
                    })}>Add variable</Button>
                </div>
              )}

              {topTab === 'settings' && (
                <div className={s.tabBody}>
                  <div className={s.sectionHead}>
                    <Settings20Regular style={{ color: tokens.colorBrandForeground1 }} />
                    <Subtitle2>Pipeline settings</Subtitle2>
                  </div>
                  <Field label="Description">
                    <Textarea value={spec.properties.description || ''} rows={3}
                      onChange={(_, d) => patchSpec((prev) => ({
                        ...prev, properties: { ...prev.properties, description: d.value },
                      }))} />
                  </Field>
                  <Field label="Concurrency (max parallel runs)">
                    <Input type="number" value={String(spec.properties.concurrency ?? 1)}
                      onChange={(_, d) => patchSpec((prev) => ({
                        ...prev, properties: { ...prev.properties, concurrency: parseInt(d.value, 10) || 1 },
                      }))} />
                  </Field>
                  <Field label="Annotations (comma-separated)">
                    <Input value={(spec.properties.annotations || []).join(', ')}
                      onChange={(_, d) => patchSpec((prev) => ({
                        ...prev, properties: { ...prev.properties, annotations: d.value.split(',').map((x) => x.trim()).filter(Boolean) },
                      }))} />
                  </Field>

                  <div className={s.sectionHead} style={{ marginTop: tokens.spacingVerticalL }}>
                    <CalendarClock20Regular style={{ color: tokens.colorBrandForeground1 }} />
                    <Subtitle2>Active triggers ({triggers.length})</Subtitle2>
                  </div>
                  {triggers.length === 0 && <Caption1>No triggers wired to this pipeline yet.</Caption1>}
                  <Table size="small">
                    <TableBody>
                      {triggers.map((t) => (
                        <TableRow key={t.name}>
                          <TableCell><code style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{t.name}</code></TableCell>
                          <TableCell>{t.type}</TableCell>
                          <TableCell>
                            <Badge size="small" color={t.runtimeState === 'Started' ? 'success' : 'subtle'}>
                              {t.runtimeState || '—'}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            {t.runtimeState === 'Started'
                              ? <Button size="small" onClick={() => startStopTrigger(t.name, 'stop')}>Stop</Button>
                              : <Button size="small" appearance="primary" onClick={() => startStopTrigger(t.name, 'start')}>Start</Button>}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>

                  <div className={s.sectionHead} style={{ marginTop: tokens.spacingVerticalL }}>
                    <Code20Regular style={{ color: tokens.colorBrandForeground1 }} />
                    <Subtitle2>Raw spec</Subtitle2>
                  </div>
                  <Caption1>Edit pipeline JSON directly. Saved on Save.</Caption1>
                  <MonacoTextarea
                    value={specToText(spec)}
                    onChange={(v) => {
                      const next = textToSpec(v);
                      if (next) setSpec(next);
                      setDirty(true);
                    }}
                    language="json"
                    height={260}
                    minHeight={200}
                    ariaLabel="Pipeline JSON"
                  />
                </div>
              )}

              {topTab === 'output' && (
                <OutputPane
                  workspaceId={workspaceId}
                  pipelineId={pipelineId}
                  pipelineParams={parameters}
                  paramNames={parameters.map((p) => p.name)}
                  variableNames={variables.map((v) => v.name)}
                  activityNames={activities.map((a) => a.name)}
                />
              )}
            </TopTabs>
          )}

          {/* Manage hub — linked services / datasets (Synapse-backed) */}
          <ManagePanel open={manageOpen} backend="synapse" onOpenChange={setManageOpen} />

          {/* Catalog-driven Manage hub — connector gallery + dataset wizard
              (Synapse-backed; IR tab is ADF-only and stays hidden here). */}
          <PipelineManageHub
            open={manageHubOpen}
            onOpenChange={setManageHubOpen}
            engine="synapse"
            initialTab={manageHubTab}
            itemId={pipelineId || undefined}
            workspaceId={workspaceId || undefined}
          />

          {/* Create dialog */}
          <Dialog open={createOpen} onOpenChange={(_, d) => setCreateOpen(d.open)}>
            <DialogSurface>
              <DialogBody>
                <DialogTitle>Create Fabric data pipeline</DialogTitle>
                <DialogContent>
                  <Input placeholder="displayName" value={createName} onChange={(_, d) => setCreateName(d.value)} style={{ width: '100%' }} />
                  {createErr && <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalS }}><MessageBarBody>{createErr}</MessageBarBody></MessageBar>}
                </DialogContent>
                <DialogActions>
                  <Button appearance="secondary" onClick={() => setCreateOpen(false)}>Cancel</Button>
                  <Button appearance="primary" disabled={createBusy || !createName.trim()} onClick={create}>{createBusy ? 'Creating…' : 'Create'}</Button>
                </DialogActions>
              </DialogBody>
            </DialogSurface>
          </Dialog>

          {/* Schedule dialog */}
          <TriggerWizard
            open={scheduleOpen}
            onClose={() => { setScheduleOpen(false); setTriggerErr(null); }}
            onCreate={createTriggerWith}
            onActivate={(name) => startStopTrigger(name, 'start')}
            pipelineParams={parameters}
            kvAvailable={paramSources.kvAvailable}
            appConfigAvailable={paramSources.appConfigAvailable}
            busy={triggerBusy}
            error={triggerErr}
          />

          {/* Hidden file input for Import (.zip) */}
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) importPipeline(f);
              e.target.value = '';  // reset so the same file can be re-selected
            }}
          />

          {importErr && (
            <MessageBar intent="error">
              <MessageBarBody>Import failed: {importErr}</MessageBarBody>
            </MessageBar>
          )}

          {/* Template gallery flyout */}
          <TemplateGalleryFlyout
            open={galleryOpen}
            onOpenChange={setGalleryOpen}
            onSelect={instantiateTemplate}
          />
        </div>
      }
    />
  );
}
