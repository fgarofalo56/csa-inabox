'use client';

import { clientFetch } from '@/lib/client-fetch';
/**
 * Slate app builder — the real, live dashboard/app builder surface for the
 * Loom IQ `slate-app` item (Palantir Foundry Slate parity). Replaces the old
 * flat "title + kind + REST path" widget list with:
 *
 *   • a multi-type QUERY ENGINE + Queries panel (rest-dab / KQL / SQL) with
 *     Run/Preview against real Azure backends (ADX, Synapse serverless, DAB/APIM
 *     REST) via POST /api/items/slate-app/[id]/query/run — no mock data;
 *   • a DRAG-RESIZE widget CANVAS with a typed palette (Table / Chart / Metric /
 *     Text / Container) and a Fluent property inspector — every widget carries a
 *     persisted { x, y, w, h } layout;
 *   • a live in-editor PREVIEW (Run mode) that binds each widget to its query's
 *     live results with per-widget Spinner / EmptyState / honest-gate states.
 *
 * Azure-native by default (no Microsoft Fabric / Power BI). All config is
 * dropdown / structured-form driven; the only freeform surfaces are the KQL /
 * SQL query editors (legitimate query surfaces, allowed by .claude/rules).
 *
 * Persistence is via the parent editor's item PATCH (Cosmos): `onQueriesChange`
 * / `onWidgetsChange` write back into the slate-app item `state`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type ReactElement } from 'react';
import {
  Body1, Caption1, Subtitle2, Badge, Button, Input, Textarea, Field, Dropdown, Option,
  Spinner, Switch, Checkbox, Tab, TabList, Tooltip, Divider,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  MessageBar, MessageBarBody, MessageBarTitle,
  Dialog, DialogSurface, DialogTitle, DialogBody, DialogContent, DialogActions,
  makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import {
  Add20Regular, Dismiss16Regular, Play20Regular, ArrowSync20Regular,
  Table20Regular, DataUsage20Regular, NumberSymbol20Regular, DocumentText20Regular,
  Apps20Regular, Globe20Regular, Flash20Regular, Database20Regular,
  Edit20Regular, ArrowMaximize20Regular, Code20Regular, Cursor20Regular,
  TextField20Regular, NumberRow20Regular, CalendarClock20Regular, ChevronCircleDown20Regular,
  CursorClick20Regular, Tab20Regular, Alert20Regular, Flow20Regular, TextBulletListTree20Regular,
  ImageMultiple20Regular, DataBarVertical20Regular, GanttChart20Regular, TableSimple20Regular,
  Timeline20Regular, DataTrending20Regular,
} from '@fluentui/react-icons';
import { MonacoTextarea } from '@/lib/components/editor/monaco-textarea';
import { LoomChart, type LoomChartType } from '@/lib/components/charts/loom-chart';
import { ResizableCanvasRegion } from '@/lib/components/canvas/resizable-canvas';
import { EmptyState } from '@/lib/components/empty-state';
import { SplitPane } from '@/lib/components/shared/split-pane';
import { interpolate, resolveVarValue } from './slate-interpolation';
import { InputWidget, isInputKind, parseOptions } from './widgets/input-widgets';
import { GraphWidget, TreeWidget, GalleryWidget } from './widgets/viz-widgets';
import { VegaWidget, GanttWidget, PivotWidget, TimelineWidget, TimeSeriesWidget, PIVOT_AGGS, type PivotAgg } from './widgets/chart-widgets';
import { DependencyPanel } from './widgets/dependency-panel';

// ───────────────────────── types ─────────────────────────

export type SlateQueryType = 'rest-dab' | 'kql' | 'sql';

export interface SlateQueryDef {
  id: string;
  name: string;
  type: SlateQueryType;
  // rest-dab
  path?: string;
  method?: 'GET' | 'POST';
  resultPath?: string;
  // kql
  kql?: string;
  database?: string;
  /** KQL database / eventhouse item id; the server resolves the database from it. */
  kqlItemId?: string;
  // sql
  sql?: string;
}

export type SlateWidgetKind =
  | 'table' | 'chart' | 'metric' | 'text' | 'container'
  // input + action widgets (#4360)
  | 'textInput' | 'numberInput' | 'dateTime' | 'dropdown' | 'button' | 'tabs' | 'toast'
  // structure widgets (#4362)
  | 'graph' | 'tree' | 'gallery'
  // chart widgets (#4929)
  | 'vega' | 'gantt' | 'pivot' | 'timeline' | 'timeseries';

export interface SlateWidgetLayout { x: number; y: number; w: number; h: number }

// ── variables + interactions (Workshop-parity reactivity model) ──
export type SlateVarType = 'string' | 'number' | 'boolean' | 'date';

export interface SlateVariable {
  id: string;
  name: string;
  type: SlateVarType;
  /** Scalar default value (string-encoded). */
  defaultValue?: string;
}

export type SlateEventTrigger = 'onClick' | 'onSelect' | 'onChange';
export type SlateEventEffect = 'setVariable' | 'runQuery' | 'navigate' | 'writeBack';

export interface SlateInteraction {
  id: string;
  trigger: SlateEventTrigger;
  effect: SlateEventEffect;
  /** setVariable target. */
  targetVariableId?: string;
  /** setVariable: literal value (supports {{var}} interpolation). */
  value?: string;
  /** setVariable on onSelect: which selected-row column supplies the value. */
  selectionColumn?: string;
  /** navigate: URL (supports {{var}} interpolation). */
  navigateUrl?: string;
  /** writeBack: REST path appended to the app's API base (POST). */
  writeBackPath?: string;
  /** writeBack: variable ids whose current values form the POST JSON body. */
  writeBackVariableIds?: string[];
}

export interface SlateWidgetDef {
  id: string;
  title: string;
  kind: SlateWidgetKind;
  queryId?: string;
  /** Legacy REST path (back-compat with the original flat editor). */
  query?: string;
  layout?: SlateWidgetLayout;
  // chart
  chartType?: LoomChartType;
  // metric
  metricField?: string;
  metricAgg?: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'first';
  // text
  text?: string;
  // interactions (event → effect wiring, executed live in Preview)
  interactions?: SlateInteraction[];
  /** Input widgets / toast: the variable this widget writes (or, for toast, watches). */
  variableId?: string;
  /** Dropdown static options / tab labels: newline or comma separated. */
  options?: string;
  /** Button caption. */
  buttonLabel?: string;
  /** Toast body (supports {{var}}). */
  toastMessage?: string;
  toastIntent?: 'info' | 'success' | 'warning' | 'error';
  /** Column roles for query-bound structure / chart widgets (role -> result column). */
  fields?: Record<string, string>;
  /** Vega widget: Vega-Lite spec (supported subset, see widgets/chart-widgets.tsx). */
  vegaSpec?: string;
  pivotAgg?: PivotAgg;
  /** Time-series widget: moving-average window in observations. */
  tsWindow?: number;
}

export interface SlateRunResult {
  loading?: boolean;
  error?: string;
  gate?: { reason: string; remediation: string };
  columns?: string[];
  rows?: unknown[][];
  rowCount?: number;
  /** Server-side execution time reported by the query route. */
  executionMs?: number;
  /** Browser round trip of the run call, measured here. */
  clientMs?: number;
}
type RunResult = SlateRunResult;

// ───────────────────────── canvas geometry (inherent px) ─────────────────────────
// Absolute-grid layout dimensions; no Fluent token expresses pixel coordinates.
const GRID = 16;             // snap step
const CANVAS_MIN_W = 720;    // logical canvas width (scrolls if narrower)
const CANVAS_MIN_H = 520;    // floor canvas height
const HEADER_H = 34;         // widget header strip height
const snap = (v: number) => Math.max(0, Math.round(v / GRID) * GRID);

const DEFAULT_SIZE: Record<SlateWidgetKind, { w: number; h: number }> = {
  table: { w: 384, h: 256 },
  chart: { w: 384, h: 256 },
  metric: { w: 208, h: 144 },
  text: { w: 320, h: 160 },
  container: { w: 480, h: 288 },
  textInput: { w: 240, h: 96 },
  numberInput: { w: 240, h: 96 },
  dateTime: { w: 272, h: 96 },
  dropdown: { w: 240, h: 112 },
  button: { w: 192, h: 96 },
  tabs: { w: 384, h: 96 },
  toast: { w: 320, h: 112 },
  graph: { w: 480, h: 288 },
  tree: { w: 320, h: 288 },
  gallery: { w: 480, h: 288 },
  vega: { w: 416, h: 272 },
  gantt: { w: 480, h: 272 },
  pivot: { w: 480, h: 272 },
  timeline: { w: 320, h: 288 },
  timeseries: { w: 480, h: 288 },
};

const KIND_META: Record<SlateWidgetKind, { label: string; icon: ReactElement; hint: string }> = {
  table: { label: 'Table', icon: <Table20Regular />, hint: 'Grid with sort + paging, bound to a query' },
  chart: { label: 'Chart', icon: <DataUsage20Regular />, hint: 'Bar / line / area / pie over query results' },
  metric: { label: 'Metric', icon: <NumberSymbol20Regular />, hint: 'A single aggregated KPI number' },
  text: { label: 'Text', icon: <DocumentText20Regular />, hint: 'Markdown-lite label / description' },
  container: { label: 'Container', icon: <Apps20Regular />, hint: 'A titled layout frame to group widgets' },
  textInput: { label: 'Text input', icon: <TextField20Regular />, hint: 'Writes typed text to a variable' },
  numberInput: { label: 'Numeric input', icon: <NumberRow20Regular />, hint: 'Writes a number to a variable' },
  dateTime: { label: 'Date-time', icon: <CalendarClock20Regular />, hint: 'Writes a date and time to a variable' },
  dropdown: { label: 'Dropdown', icon: <ChevronCircleDown20Regular />, hint: 'Pick one value from a list or a query column' },
  button: { label: 'Button', icon: <CursorClick20Regular />, hint: 'Fires its On click interactions' },
  tabs: { label: 'Tabs', icon: <Tab20Regular />, hint: 'Tab strip; the active tab is written to a variable' },
  toast: { label: 'Toast', icon: <Alert20Regular />, hint: 'Message shown while a variable is set' },
  graph: { label: 'Graph', icon: <Flow20Regular />, hint: 'Nodes and edges from source/target query columns' },
  tree: { label: 'Tree', icon: <TextBulletListTree20Regular />, hint: 'Hierarchy from id/parent query columns' },
  gallery: { label: 'Image gallery', icon: <ImageMultiple20Regular />, hint: 'Images from a URL column' },
  vega: { label: 'Vega chart', icon: <DataBarVertical20Regular />, hint: 'Vega-Lite subset over query results' },
  gantt: { label: 'Gantt', icon: <GanttChart20Regular />, hint: 'Task bars from start/end columns' },
  pivot: { label: 'Pivot table', icon: <TableSimple20Regular />, hint: 'Row x column aggregation' },
  timeline: { label: 'Timeline', icon: <Timeline20Regular />, hint: 'Events ordered by time' },
  timeseries: { label: 'Time series', icon: <DataTrending20Regular />, hint: 'Line with moving average and trend stats' },
};

/** Unknown kinds (a saved app from a newer build) get a labelled placeholder instead of throwing. */
const UNKNOWN_META = { label: 'Unknown widget', icon: <Apps20Regular />, hint: 'This widget kind is not available in this build' };
const kindMeta = (k: string) => (KIND_META as Record<string, typeof UNKNOWN_META>)[k] || UNKNOWN_META;
const sizeOf = (k: string): { w: number; h: number } => (DEFAULT_SIZE as Record<string, { w: number; h: number }>)[k] || DEFAULT_SIZE.table;

/** Kinds that render the rows of a bound query. */
const DATA_KINDS: SlateWidgetKind[] = ['table', 'chart', 'metric', 'graph', 'tree', 'gallery', 'vega', 'gantt', 'pivot', 'timeline', 'timeseries'];
const isDataKind = (k: string): boolean => (DATA_KINDS as string[]).includes(k);

/** Column roles per kind, shown as column dropdowns in the inspector. */
const FIELD_ROLES: Partial<Record<SlateWidgetKind, Array<{ key: string; label: string }>>> = {
  dropdown: [{ key: 'optionsField', label: 'Options column' }],
  graph: [{ key: 'source', label: 'Source column' }, { key: 'target', label: 'Target column' }],
  tree: [{ key: 'id', label: 'Id column' }, { key: 'parent', label: 'Parent column' }, { key: 'label', label: 'Label column' }],
  gallery: [{ key: 'url', label: 'Image URL column' }, { key: 'caption', label: 'Caption column' }],
  gantt: [{ key: 'task', label: 'Task column' }, { key: 'start', label: 'Start column' }, { key: 'end', label: 'End column' }],
  pivot: [{ key: 'row', label: 'Row column' }, { key: 'col', label: 'Column column' }, { key: 'value', label: 'Value column' }],
  timeline: [{ key: 'time', label: 'Time column' }, { key: 'label', label: 'Label column' }, { key: 'detail', label: 'Detail column' }],
  timeseries: [{ key: 'time', label: 'Time column' }, { key: 'value', label: 'Value column' }],
};

const QUERY_TYPE_META: Record<SlateQueryType, { label: string; icon: ReactElement; backend: string }> = {
  'rest-dab': { label: 'REST (HTTP-JSON)', icon: <Globe20Regular />, backend: 'Data API Builder / APIM REST' },
  kql: { label: 'KQL', icon: <Flash20Regular />, backend: 'Azure Data Explorer (ADX)' },
  sql: { label: 'SQL', icon: <Database20Regular />, backend: 'Synapse serverless SQL' },
};

const CHART_TYPES: LoomChartType[] = ['column', 'bar', 'line', 'area', 'pie', 'donut', 'scatter'];
const METRIC_AGGS: NonNullable<SlateWidgetDef['metricAgg']>[] = ['count', 'sum', 'avg', 'min', 'max', 'first'];

// ───────────────────────── data helpers ─────────────────────────

/** Runtime variable values while Preview runs (variable id → string value). */
export type SlateRuntime = Record<string, string>;

// resolveVarValue / interpolate live in ./slate-interpolation (shared with the widgets).

/**
 * Apply {{var}} substitution to a query spec — INJECTION-SAFE per query type:
 *   • rest-dab → URL-encode the value into the path;
 *   • sql      → replace tokens with BOUND @parameters (never string-concat);
 *   • kql      → replace with an escaped double-quoted string literal.
 * Returns a materialised query object + any bound SQL parameters.
 */
export function applyVarsToQuery(
  q: SlateQueryDef, variables: SlateVariable[], runtime: SlateRuntime,
): { query: Partial<SlateQueryDef>; parameters?: Array<{ name: string; value: string }> } {
  const resolve = (n: string) => resolveVarValue(n, variables, runtime);
  if (q.type === 'rest-dab') {
    const path = (q.path || '').replace(/\{\{(\w+)\}\}/g, (_, n) => encodeURIComponent(resolve(String(n))));
    return { query: { ...q, path } };
  }
  if (q.type === 'sql') {
    const parameters: Array<{ name: string; value: string }> = [];
    const sql = (q.sql || '').replace(/\{\{(\w+)\}\}/g, (_, n) => {
      const pn = `v_${String(n)}`;
      if (!parameters.some((p) => p.name === pn)) parameters.push({ name: pn, value: resolve(String(n)) });
      return `@${pn}`;
    });
    return { query: { ...q, sql }, parameters };
  }
  // kql — escaped double-quoted literal (value can't break out of the string token)
  const kql = (q.kql || '').replace(/\{\{(\w+)\}\}/g, (_, n) => {
    const raw = resolve(String(n));
    return `"${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  });
  return { query: { ...q, kql } };
}

/** Run one query against the BFF engine. `body` is { queryId } or { query } (+ parameters). */
async function runSlateQuery(
  id: string,
  body: { queryId?: string; query?: Partial<SlateQueryDef>; parameters?: Array<{ name: string; value: string }> },
): Promise<RunResult> {
  const t0 = Date.now();
  try {
    const r = await clientFetch(`/api/items/slate-app/${encodeURIComponent(id)}/query/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    const clientMs = Date.now() - t0;
    if (!j?.ok) return { error: j?.error || `HTTP ${r.status}`, gate: j?.gate, clientMs };
    return { columns: j.columns || [], rows: j.rows || [], rowCount: j.rowCount ?? (j.rows?.length || 0), executionMs: j.executionMs, clientMs };
  } catch (e: any) {
    return { error: e?.message || String(e), clientMs: Date.now() - t0 };
  }
}

/** Whether a widget has a data binding (a saved query id or a legacy REST path). */
function isBound(w: SlateWidgetDef): boolean {
  return !!(w.queryId || w.query);
}

/**
 * Resolve the run body for a widget by materializing the FULL query object
 * client-side (so Run/Preview works before the item is saved — the route accepts
 * an ad-hoc `query`) with {{var}} substitution applied. Returns null when the
 * binding can't be resolved.
 */
export function resolveQueryBody(
  w: SlateWidgetDef, queries: SlateQueryDef[], variables: SlateVariable[], runtime: SlateRuntime,
): { query: Partial<SlateQueryDef>; parameters?: Array<{ name: string; value: string }> } | null {
  if (w.queryId) {
    const q = queries.find((x) => x.id === w.queryId);
    return q ? applyVarsToQuery(q, variables, runtime) : null;
  }
  if (w.query) return applyVarsToQuery({ id: 'legacy', name: 'legacy', type: 'rest-dab', path: w.query }, variables, runtime);
  return null;
}

function toRecords(columns: string[], rows: unknown[][]): Array<Record<string, unknown>> {
  return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
}

function aggregate(columns: string[], rows: unknown[][], field: string | undefined, agg: SlateWidgetDef['metricAgg']): number {
  if (agg === 'count' || !agg || !field) return rows.length;
  const ci = columns.indexOf(field);
  if (ci < 0) return rows.length;
  const nums = rows.map((r) => Number(r[ci])).filter((n) => Number.isFinite(n));
  if (nums.length === 0) return 0;
  switch (agg) {
    case 'sum': return nums.reduce((a, b) => a + b, 0);
    case 'avg': return nums.reduce((a, b) => a + b, 0) / nums.length;
    case 'min': return Math.min(...nums);
    case 'max': return Math.max(...nums);
    case 'first': return nums[0];
    default: return rows.length;
  }
}

function fmtMetric(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1_000_000) return (v / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + 'M';
  if (Math.abs(v) >= 1_000) return (v / 1_000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + 'K';
  return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** Minimal, safe markdown → React nodes (headings / bold / list / paragraph). */
function renderMarkdownLite(text: string): ReactNode {
  const lines = (text || '').split('\n');
  const out: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) {
      out.push(<ul key={`ul${out.length}`} style={{ margin: tokens.spacingVerticalNone, paddingLeft: tokens.spacingHorizontalXL }}>{list.map((li, i) => <li key={i}>{inlineBold(li)}</li>)}</ul>);
      list = [];
    }
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^#{1,3}\s/.test(line)) { flush(); const lvl = line.match(/^#+/)![0].length; const t = line.replace(/^#+\s/, ''); out.push(lvl <= 1 ? <Subtitle2 key={out.length} block>{t}</Subtitle2> : <Body1 key={out.length} block><strong>{t}</strong></Body1>); }
    else if (/^[-*]\s/.test(line)) { list.push(line.replace(/^[-*]\s/, '')); }
    else if (line === '') { flush(); }
    else { flush(); out.push(<Body1 key={out.length} block>{inlineBold(line)}</Body1>); }
  }
  flush();
  return out;
}
function inlineBold(s: string): ReactNode {
  const parts = s.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((p, i) => /^\*\*[^*]+\*\*$/.test(p) ? <strong key={i}>{p.slice(2, -2)}</strong> : <span key={i}>{p}</span>);
}

// ───────────────────────── styles ─────────────────────────

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  modeBar: {
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM, flexWrap: 'wrap',
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalM}`,
    borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground2,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  spacer: { flex: 1 },
  section: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0,
    padding: tokens.spacingVerticalL, borderRadius: tokens.borderRadiusXLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4,
  },
  sectionHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' },
  sectionIcon: {
    display: 'flex', alignItems: 'center', justifyContent: 'center', width: '32px', height: '32px',
    borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground1, flexShrink: 0,
  },
  hint: { color: tokens.colorNeutralForeground3, minWidth: 0, overflowWrap: 'anywhere' },
  designGrid: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: tokens.spacingVerticalM, minWidth: 0 },
  designGridSel: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(280px, 320px)', gap: tokens.spacingHorizontalM, minWidth: 0,
    '@media (max-width: 1100px)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
  palette: { display: 'flex', gap: tokens.spacingHorizontalS, flexWrap: 'wrap', alignItems: 'center' },
  // Bounded canvas region; overflow auto so absolute widgets can be scrolled to.
  canvasWrap: {
    position: 'relative', overflow: 'auto', minWidth: 0,
    borderRadius: tokens.borderRadiusLarge, border: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
    backgroundImage: `radial-gradient(${tokens.colorNeutralStroke2} 1px, transparent 0)`,
    backgroundSize: `${GRID}px ${GRID}px`,
  },
  // Fills the ResizableCanvasRegion viewport (G3): the visible height is
  // user-set via the region's grip while the content-sized canvas scrolls.
  canvasWrapFill: { flex: 1, minHeight: 0 },
  canvas: { position: 'relative', minWidth: `${CANVAS_MIN_W}px` },
  widget: {
    position: 'absolute', display: 'flex', flexDirection: 'column', overflow: 'hidden',
    borderRadius: tokens.borderRadiusMedium, border: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
  },
  widgetSelected: { border: `1px solid ${tokens.colorBrandStroke1}`, boxShadow: `0 0 0 2px ${tokens.colorBrandStroke1}, ${tokens.shadow8}` },
  widgetHeader: {
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, height: `${HEADER_H}px`, flexShrink: 0,
    padding: `0 ${tokens.spacingHorizontalS}`, cursor: 'move', userSelect: 'none',
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    background: `linear-gradient(135deg, ${tokens.colorBrandBackground2}, ${tokens.colorNeutralBackground1})`,
  },
  widgetTitle: { flex: 1, minWidth: 0, fontWeight: tokens.fontWeightSemibold, fontSize: tokens.fontSizeBase200, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  widgetBody: { flex: 1, minHeight: 0, overflow: 'auto', padding: tokens.spacingHorizontalS },
  resizeHandle: {
    position: 'absolute', right: 0, bottom: 0, width: '16px', height: '16px', cursor: 'nwse-resize',
    background: `linear-gradient(135deg, transparent 50%, ${tokens.colorNeutralStroke1} 50%)`,
    borderBottomRightRadius: tokens.borderRadiusMedium,
  },
  metricBig: { fontSize: '34px', fontWeight: tokens.fontWeightBold, color: tokens.colorBrandForeground1, lineHeight: '1.1' },
  metricWrap: { display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'flex-start', gap: tokens.spacingVerticalXXS, height: '100%' },
  containerBody: { border: `1px dashed ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusMedium, height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: tokens.colorNeutralForeground3 },
  inspector: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0,
    padding: tokens.spacingVerticalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground2, height: 'fit-content',
  },
  queryRow: {
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap', minWidth: 0,
    padding: tokens.spacingVerticalS, borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
  },
  tableWrap: { overflow: 'auto', minWidth: 0, borderRadius: tokens.borderRadiusMedium, border: `1px solid ${tokens.colorNeutralStroke2}` },
  pager: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, padding: tokens.spacingVerticalXS },
  empty: {
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: tokens.spacingHorizontalS,
    padding: tokens.spacingVerticalL, color: tokens.colorNeutralForeground3, textAlign: 'center', height: '100%',
    borderRadius: tokens.borderRadiusMedium, border: `1px dashed ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground2,
  },
  dialogForm: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 'min(540px, 100%)', maxWidth: '100%' },
  sortableHead: { cursor: 'pointer', userSelect: 'none' },
  mono: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  varRow: {
    display: 'flex', alignItems: 'flex-end', gap: tokens.spacingHorizontalS, flexWrap: 'wrap', minWidth: 0,
    padding: tokens.spacingVerticalS, borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
  },
  eventRow: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: 0,
    padding: tokens.spacingVerticalS, borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
  },
  eventTop: { display: 'flex', gap: tokens.spacingHorizontalXS, alignItems: 'center', flexWrap: 'wrap' },
  runtimeBar: {
    display: 'flex', alignItems: 'flex-end', gap: tokens.spacingHorizontalM, flexWrap: 'wrap', minWidth: 0,
  },
  fVarName: { minWidth: '150px' },
  fVarType: { minWidth: '130px' },
  selRow: { cursor: 'pointer' },
  selRowActive: { backgroundColor: tokens.colorBrandBackground2 },
});

const VAR_TYPE_LABEL: Record<SlateVarType, string> = { string: 'String', number: 'Number', boolean: 'Boolean', date: 'Date' };
const TRIGGER_LABEL: Record<SlateEventTrigger, string> = { onClick: 'On click', onSelect: 'On row select', onChange: 'On load / change' };
const EFFECT_LABEL: Record<SlateEventEffect, string> = { setVariable: 'Set variable', runQuery: 'Run / refresh queries', navigate: 'Navigate', writeBack: 'Write back (POST)' };

/** Seed a runtime map from variable defaults. */
function runtimeFromDefaults(variables: SlateVariable[]): SlateRuntime {
  const rt: SlateRuntime = {};
  for (const v of variables) rt[v.id] = v.defaultValue ?? '';
  return rt;
}

// ───────────────────────── result table (sort + page) ─────────────────────────

function QueryResultTable({
  columns, rows, pageSize = 25, selectable, selectedRow, onSelectRow,
}: {
  columns: string[]; rows: unknown[][]; pageSize?: number;
  selectable?: boolean; selectedRow?: number | null; onSelectRow?: (index: number, row: unknown[]) => void;
}) {
  const s = useStyles();
  const [page, setPage] = useState(0);
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  const sorted = useMemo(() => {
    if (sortCol == null) return rows;
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = a[sortCol], bv = b[sortCol];
      const an = Number(av), bn = Number(bv);
      if (Number.isFinite(an) && Number.isFinite(bn)) return (an - bn) * dir;
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
    });
  }, [rows, sortCol, sortDir]);

  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const clampedPage = Math.min(page, pages - 1);
  const slice = sorted.slice(clampedPage * pageSize, clampedPage * pageSize + pageSize);

  const onSort = (ci: number) => {
    if (sortCol === ci) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortCol(ci); setSortDir('asc'); }
  };

  if (columns.length === 0) return <div className={s.empty}><Caption1>No columns returned.</Caption1></div>;

  return (
    <>
      <div className={s.tableWrap}>
        <Table size="small" aria-label="Query result">
          <TableHeader>
            <TableRow>
              {columns.map((c, ci) => (
                <TableHeaderCell key={c} className={s.sortableHead} onClick={() => onSort(ci)}>
                  {c}{sortCol === ci ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                </TableHeaderCell>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {slice.map((row, ri) => {
              const absIndex = clampedPage * pageSize + ri;
              return (
                <TableRow key={ri}
                  className={selectable ? mergeClasses(s.selRow, selectedRow === absIndex && s.selRowActive) : undefined}
                  onClick={selectable && onSelectRow ? () => onSelectRow(absIndex, row) : undefined}>
                  {columns.map((_, ci) => <TableCell key={ci}>{row[ci] === null || row[ci] === undefined ? '' : String(row[ci])}</TableCell>)}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {sorted.length > pageSize && (
        <div className={s.pager}>
          <Button size="small" appearance="subtle" disabled={clampedPage === 0} onClick={() => setPage(clampedPage - 1)}>Prev</Button>
          <Caption1 className={s.hint}>Page {clampedPage + 1} / {pages} · {sorted.length} rows</Caption1>
          <Button size="small" appearance="subtle" disabled={clampedPage >= pages - 1} onClick={() => setPage(clampedPage + 1)}>Next</Button>
        </div>
      )}
    </>
  );
}

// ───────────────────────── widget content renderer ─────────────────────────

export function WidgetView({
  widget, result, height, selectable, selectedRow, onSelectRow,
  variables = [], runtime = {}, interactive = false, onSetVar, onButtonClick,
}: {
  widget: SlateWidgetDef; result?: RunResult; height: number;
  selectable?: boolean; selectedRow?: number | null; onSelectRow?: (index: number, row: unknown[]) => void;
  variables?: SlateVariable[]; runtime?: SlateRuntime; interactive?: boolean;
  onSetVar?: (varId: string, value: string) => void; onButtonClick?: () => void;
}) {
  const s = useStyles();
  if (widget.kind === 'text') {
    // {{var}} is substituted BEFORE the markdown-lite pass; the result is rendered as React
    // text nodes (never innerHTML), so a variable value containing markup shows as text.
    return <div>{renderMarkdownLite(interpolate(widget.text || '_Empty text widget — set its content in the inspector._', variables, runtime))}</div>;
  }
  if (widget.kind === 'container') {
    return <div className={s.containerBody}><Caption1>Container — group related widgets inside this frame</Caption1></div>;
  }
  if (isInputKind(widget.kind)) {
    const ok = !!result?.columns && !result.error && !result.gate;
    return (
      <InputWidget widget={widget} variables={variables} runtime={runtime} interactive={interactive}
        columns={ok ? result!.columns : undefined} rows={ok ? result!.rows : undefined}
        optionsError={result?.error || (result?.gate ? result.gate.reason : undefined)}
        onSetVar={onSetVar || (() => {})} onButtonClick={onButtonClick || (() => {})} />
    );
  }
  if (!isDataKind(widget.kind)) {
    return <div className={s.empty}><Caption1>{`Unknown widget kind "${String(widget.kind)}". It is kept in the app and renders again in a build that supports it.`}</Caption1></div>;
  }
  // Data-bound widgets (table / chart / metric / graph / tree / gallery / vega / gantt / pivot / timeline / timeseries).
  if (!isBound(widget)) {
    return <div className={s.empty}><Caption1>Bind a query in the inspector to show data.</Caption1></div>;
  }
  if (result?.loading) return <div className={s.empty}><Spinner size="tiny" label="Running query…" labelPosition="after" /></div>;
  if (result?.gate) return <MessageBar intent="warning"><MessageBarBody><MessageBarTitle>Configure backend</MessageBarTitle>{result.gate.reason} {result.gate.remediation}</MessageBarBody></MessageBar>;
  if (result?.error) return <MessageBar intent="error"><MessageBarBody>{result.error}</MessageBarBody></MessageBar>;
  if (!result || !result.columns) return <div className={s.empty}><Caption1>Run preview to load data.</Caption1></div>;
  const columns = result.columns, rows = result.rows || [];
  if (widget.kind === 'metric') {
    const v = aggregate(columns, rows, widget.metricField, widget.metricAgg || 'count');
    return (
      <div className={s.metricWrap}>
        <span className={s.metricBig}>{fmtMetric(v)}</span>
        <Caption1 className={s.hint}>{(widget.metricAgg || 'count')}{widget.metricField ? ` · ${widget.metricField}` : ' of rows'}</Caption1>
      </div>
    );
  }
  if (widget.kind === 'chart') {
    if (rows.length === 0) return <div className={s.empty}><Caption1>Query returned no rows.</Caption1></div>;
    return <LoomChart type={widget.chartType || 'column'} rows={toRecords(columns, rows)} height={Math.max(120, height - HEADER_H - 24)} />;
  }
  const wh = Math.max(120, height - HEADER_H - 24);
  switch (widget.kind) {
    case 'graph': return <GraphWidget widget={widget} columns={columns} rows={rows} />;
    case 'tree': return <TreeWidget widget={widget} columns={columns} rows={rows} />;
    case 'gallery': return <GalleryWidget widget={widget} columns={columns} rows={rows} />;
    case 'vega': return <VegaWidget widget={widget} columns={columns} rows={rows} height={wh} />;
    case 'gantt': return <GanttWidget widget={widget} columns={columns} rows={rows} height={wh} />;
    case 'pivot': return <PivotWidget widget={widget} columns={columns} rows={rows} height={wh} />;
    case 'timeline': return <TimelineWidget widget={widget} columns={columns} rows={rows} height={wh} />;
    case 'timeseries': return <TimeSeriesWidget widget={widget} columns={columns} rows={rows} height={wh} />;
    default: break;
  }
  // table
  if (rows.length === 0) return <div className={s.empty}><Caption1>Query returned no rows.</Caption1></div>;
  return <QueryResultTable columns={columns} rows={rows} pageSize={10} selectable={selectable} selectedRow={selectedRow} onSelectRow={onSelectRow} />;
}

// ───────────────────────── canvas widget (drag + resize) ─────────────────────────

function CanvasWidget({
  widget, selected, readOnly, result, onSelect, onMove, onResize, onRemove,
  onWidgetClick, onRowSelect, selectedRow, hasClick,
  variables, runtime, onSetVar, onButtonClick,
}: {
  widget: SlateWidgetDef; selected: boolean; readOnly: boolean; result?: RunResult;
  onSelect: () => void; onMove: (x: number, y: number) => void; onResize: (w: number, h: number) => void; onRemove: () => void;
  onWidgetClick?: () => void; onRowSelect?: (index: number, row: unknown[]) => void; selectedRow?: number | null; hasClick?: boolean;
  variables?: SlateVariable[]; runtime?: SlateRuntime;
  onSetVar?: (varId: string, value: string) => void; onButtonClick?: () => void;
}) {
  const s = useStyles();
  const layout = widget.layout || { x: GRID, y: GRID, ...sizeOf(widget.kind) };

  const startDrag = useCallback((e: React.PointerEvent) => {
    if (readOnly) return;
    e.preventDefault(); e.stopPropagation(); onSelect();
    const sx = e.clientX, sy = e.clientY, ox = layout.x, oy = layout.y;
    const move = (ev: PointerEvent) => onMove(snap(ox + (ev.clientX - sx)), snap(oy + (ev.clientY - sy)));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  }, [readOnly, layout.x, layout.y, onMove, onSelect]);

  const startResize = useCallback((e: React.PointerEvent) => {
    if (readOnly) return;
    e.preventDefault(); e.stopPropagation(); onSelect();
    const sx = e.clientX, sy = e.clientY, ow = layout.w, oh = layout.h;
    const move = (ev: PointerEvent) => onResize(
      Math.max(GRID * 8, snap(ow + (ev.clientX - sx))),
      Math.max(GRID * 5, snap(oh + (ev.clientY - sy))),
    );
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  }, [readOnly, layout.w, layout.h, onResize, onSelect]);

  return (
    <div
      className={mergeClasses(s.widget, selected && !readOnly && s.widgetSelected)}
      style={{ left: layout.x, top: layout.y, width: layout.w, height: layout.h, ...(readOnly && hasClick ? { cursor: 'pointer' } : {}) }}
      onPointerDown={readOnly ? undefined : (e) => { e.stopPropagation(); onSelect(); }}
      onClick={readOnly && hasClick && onWidgetClick ? () => onWidgetClick() : undefined}
      aria-label={`${widget.title} (${widget.kind})`}
    >
      <div className={s.widgetHeader} onPointerDown={startDrag}>
        <span style={{ display: 'flex', color: tokens.colorBrandForeground1 }}>{kindMeta(widget.kind).icon}</span>
        <span className={s.widgetTitle} title={widget.title}>{widget.title}</span>
        {!readOnly && (widget.interactions?.length ? <Badge appearance="tint" color="brand" size="small" icon={<Cursor20Regular />}>{widget.interactions.length}</Badge> : null)}
        {!readOnly && (
          <Tooltip content="Remove widget" relationship="label">
            <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} aria-label={`Remove ${widget.title}`}
              onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); onRemove(); }} />
          </Tooltip>
        )}
      </div>
      <div className={s.widgetBody}>
        <WidgetView widget={widget} result={result} height={layout.h}
          selectable={readOnly && !!onRowSelect} selectedRow={selectedRow} onSelectRow={onRowSelect}
          variables={variables} runtime={runtime} interactive={readOnly}
          onSetVar={onSetVar} onButtonClick={onButtonClick} />
      </div>
      {!readOnly && <div className={s.resizeHandle} onPointerDown={startResize} aria-hidden />}
    </div>
  );
}

// ───────────────────────── widget palette ─────────────────────────

function WidgetPalette({ onAdd }: { onAdd: (kind: SlateWidgetKind) => void }) {
  const s = useStyles();
  return (
    <div className={s.palette}>
      <Caption1 className={s.hint}>Add widget:</Caption1>
      {(Object.keys(KIND_META) as SlateWidgetKind[]).map((k) => (
        <Tooltip key={k} content={KIND_META[k].hint} relationship="label">
          <Button size="small" appearance="outline" icon={KIND_META[k].icon} onClick={() => onAdd(k)}>{KIND_META[k].label}</Button>
        </Tooltip>
      ))}
    </div>
  );
}

// ───────────────────────── inspector ─────────────────────────

function WidgetInspector({
  widget, queries, variables, discoveredColumns, onChange, onRemove, onEditInteractions,
}: {
  widget: SlateWidgetDef; queries: SlateQueryDef[]; variables: SlateVariable[]; discoveredColumns: string[];
  onChange: (patch: Partial<SlateWidgetDef>) => void; onRemove: () => void; onEditInteractions: () => void;
}) {
  const s = useStyles();
  const dataBound = isDataKind(widget.kind) || widget.kind === 'dropdown';
  const interactionCount = widget.interactions?.length || 0;
  const roles = FIELD_ROLES[widget.kind] || [];
  const setField = (key: string, value: string | undefined) => {
    const next = { ...(widget.fields || {}) };
    if (value) next[key] = value; else delete next[key];
    onChange({ fields: next });
  };
  const boundVar = variables.find((v) => v.id === widget.variableId);
  return (
    <div className={s.inspector}>
      <div className={s.sectionHead}>
        <span className={s.sectionIcon}><Edit20Regular /></span>
        <div><Subtitle2>Properties</Subtitle2><Caption1 as="p" block className={s.hint}>{kindMeta(widget.kind).label} widget</Caption1></div>
      </div>
      <Field label="Title"><Input value={widget.title} onChange={(_, d) => onChange({ title: d.value })} /></Field>

      {dataBound && (
        <Field label="Bound query" hint="The query whose live results this widget renders.">
          <Dropdown value={queries.find((q) => q.id === widget.queryId)?.name || (widget.query ? `(legacy: ${widget.query})` : 'None')}
            selectedOptions={widget.queryId ? [widget.queryId] : []}
            onOptionSelect={(_, d) => onChange({ queryId: d.optionValue || undefined, query: undefined })}>
            <Option value="">None</Option>
            {queries.map((q) => <Option key={q.id} value={q.id} text={q.name}>{`${q.name} · ${QUERY_TYPE_META[q.type].label}`}</Option>)}
          </Dropdown>
        </Field>
      )}

      {widget.kind === 'chart' && (
        <Field label="Chart type">
          <Dropdown value={widget.chartType || 'column'} selectedOptions={[widget.chartType || 'column']}
            onOptionSelect={(_, d) => onChange({ chartType: (d.optionValue as LoomChartType) || 'column' })}>
            {CHART_TYPES.map((t) => <Option key={t} value={t}>{t}</Option>)}
          </Dropdown>
        </Field>
      )}

      {widget.kind === 'metric' && (
        <>
          <Field label="Aggregation">
            <Dropdown value={widget.metricAgg || 'count'} selectedOptions={[widget.metricAgg || 'count']}
              onOptionSelect={(_, d) => onChange({ metricAgg: (d.optionValue as SlateWidgetDef['metricAgg']) || 'count' })}>
              {METRIC_AGGS.map((a) => <Option key={a} value={a}>{a}</Option>)}
            </Dropdown>
          </Field>
          {(widget.metricAgg && widget.metricAgg !== 'count') && (
            <Field label="Value column" hint={discoveredColumns.length ? 'Columns discovered from the last preview.' : 'Run preview once to discover columns.'}>
              <Dropdown value={widget.metricField || ''} selectedOptions={widget.metricField ? [widget.metricField] : []}
                onOptionSelect={(_, d) => onChange({ metricField: d.optionValue || undefined })} placeholder="Select a column">
                {discoveredColumns.map((c) => <Option key={c} value={c}>{c}</Option>)}
              </Dropdown>
            </Field>
          )}
        </>
      )}

      {widget.kind === 'text' && (
        <Field label="Content (markdown-lite)" hint="# heading, **bold**, - list items. {{variable}} shows the variable's current value in Preview (its default in Design).">
          <Textarea value={widget.text || ''} onChange={(_, d) => onChange({ text: d.value })} rows={6} resize="vertical" placeholder={'# Section title\nSome **bold** copy.\n- point one\n- point two'} />
        </Field>
      )}

      {(isInputKind(widget.kind) && widget.kind !== 'button') && (
        <Field label={widget.kind === 'toast' ? 'Shown while variable is set' : 'Writes to variable'} hint={variables.length === 0 ? 'Add a variable in the Variables panel first.' : 'Queries that reference {{name}} re-run when it changes.'}>
          <Dropdown value={boundVar?.name || ''} selectedOptions={widget.variableId ? [widget.variableId] : []} placeholder="Select a variable"
            onOptionSelect={(_, d) => onChange({ variableId: d.optionValue || undefined })}>
            {variables.map((v) => <Option key={v.id} value={v.id} text={v.name}>{`${v.name} · ${VAR_TYPE_LABEL[v.type]}`}</Option>)}
          </Dropdown>
        </Field>
      )}
      {(widget.kind === 'dropdown' || widget.kind === 'tabs') && !(widget.kind === 'dropdown' && (widget.queryId || widget.query)) && (
        <Field label={widget.kind === 'tabs' ? 'Tab labels' : 'Options'} hint="One per line, or comma separated.">
          <Textarea value={widget.options || ''} rows={4} resize="vertical" onChange={(_, d) => onChange({ options: d.value })} />
        </Field>
      )}
      {widget.kind === 'button' && (
        <Field label="Button label" hint="Add the effect in Interactions (On click).">
          <Input value={widget.buttonLabel || ''} onChange={(_, d) => onChange({ buttonLabel: d.value })} placeholder={widget.title} />
        </Field>
      )}
      {widget.kind === 'toast' && (
        <>
          <Field label="Message" hint="Supports {{variable}}.">
            <Textarea value={widget.toastMessage || ''} rows={3} resize="vertical" onChange={(_, d) => onChange({ toastMessage: d.value })} />
          </Field>
          <Field label="Intent">
            <Dropdown value={widget.toastIntent || 'info'} selectedOptions={[widget.toastIntent || 'info']}
              onOptionSelect={(_, d) => onChange({ toastIntent: (d.optionValue as SlateWidgetDef['toastIntent']) || 'info' })}>
              {(['info', 'success', 'warning', 'error'] as const).map((i) => <Option key={i} value={i}>{i}</Option>)}
            </Dropdown>
          </Field>
        </>
      )}

      {dataBound && roles.map((r) => (
        <Field key={r.key} label={r.label} hint={discoveredColumns.length ? 'Columns discovered from the last query run.' : 'Run the bound query once to discover columns.'}>
          <Dropdown value={widget.fields?.[r.key] || ''} selectedOptions={widget.fields?.[r.key] ? [widget.fields[r.key]] : []} placeholder="Select a column"
            onOptionSelect={(_, d) => setField(r.key, d.optionValue || undefined)}>
            <Option value="">None</Option>
            {discoveredColumns.map((c) => <Option key={c} value={c}>{c}</Option>)}
          </Dropdown>
        </Field>
      ))}
      {widget.kind === 'pivot' && (
        <Field label="Aggregation">
          <Dropdown value={widget.pivotAgg || 'count'} selectedOptions={[widget.pivotAgg || 'count']}
            onOptionSelect={(_, d) => onChange({ pivotAgg: (d.optionValue as PivotAgg) || 'count' })}>
            {PIVOT_AGGS.map((a) => <Option key={a} value={a}>{a}</Option>)}
          </Dropdown>
        </Field>
      )}
      {widget.kind === 'timeseries' && (
        <Field label="Moving-average window" hint="Observations averaged per point (1 to 60).">
          <Input type="number" value={String(widget.tsWindow ?? 3)} onChange={(_, d) => onChange({ tsWindow: Math.max(1, Math.min(60, Math.floor(Number(d.value)) || 3)) })} />
        </Field>
      )}
      {widget.kind === 'vega' && (
        <Field label="Vega-Lite spec" hint="Supported subset: mark (bar, line, area, point, arc) + encoding.x / encoding.y fields, optional y.aggregate. Data comes from the bound query.">
          <Textarea value={widget.vegaSpec || ''} rows={8} resize="vertical" onChange={(_, d) => onChange({ vegaSpec: d.value })}
            placeholder={'{"mark":"bar","encoding":{"x":{"field":"region"},"y":{"field":"sales","aggregate":"sum"}}}'} />
        </Field>
      )}

      <Divider />
      <Field label="Interactions" hint="Wire events (click / row-select / load) to effects: set a variable, refresh queries, navigate, or write back.">
        <Button appearance="outline" icon={<Cursor20Regular />} onClick={onEditInteractions}>
          {interactionCount ? `Edit interactions (${interactionCount})` : 'Add interactions'}
        </Button>
      </Field>
      <Button appearance="subtle" icon={<Dismiss16Regular />} onClick={onRemove}>Remove widget</Button>
    </div>
  );
}

// ───────────────────────── interactions dialog ─────────────────────────

function InteractionsDialog({
  open, widget, variables, columns, onClose, onChange,
}: {
  open: boolean; widget: SlateWidgetDef | null; variables: SlateVariable[]; columns: string[];
  onClose: () => void; onChange: (interactions: SlateInteraction[]) => void;
}) {
  const s = useStyles();
  if (!widget) return null;
  const interactions = widget.interactions || [];
  const triggers: SlateEventTrigger[] = widget.kind === 'table' ? ['onClick', 'onSelect', 'onChange'] : ['onClick', 'onChange'];
  const add = () => onChange([...interactions, { id: `ix_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, trigger: triggers[0], effect: 'setVariable' }]);
  const patch = (iid: string, p: Partial<SlateInteraction>) => onChange(interactions.map((i) => (i.id === iid ? { ...i, ...p } : i)));
  const remove = (iid: string) => onChange(interactions.filter((i) => i.id !== iid));

  return (
    <Dialog open={open} onOpenChange={(_, d) => { if (!d.open) onClose(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Interactions — {widget.title}</DialogTitle>
          <DialogContent>
            <div className={s.dialogForm}>
              <Caption1 className={s.hint}>Each interaction fires an effect when its trigger occurs in Preview. Values support {'{{variable}}'} interpolation.</Caption1>
              {interactions.length === 0 && <div className={s.empty}><Caption1>No interactions yet.</Caption1></div>}
              {interactions.map((ix) => {
                const target = variables.find((v) => v.id === ix.targetVariableId);
                return (
                  <div key={ix.id} className={s.eventRow}>
                    <div className={s.eventTop}>
                      <Dropdown size="small" value={TRIGGER_LABEL[ix.trigger]} selectedOptions={[ix.trigger]}
                        onOptionSelect={(_, d) => patch(ix.id, { trigger: (d.optionValue as SlateEventTrigger) || 'onClick' })}>
                        {triggers.map((t) => <Option key={t} value={t} text={TRIGGER_LABEL[t]}>{TRIGGER_LABEL[t]}</Option>)}
                      </Dropdown>
                      <Dropdown size="small" value={EFFECT_LABEL[ix.effect]} selectedOptions={[ix.effect]}
                        onOptionSelect={(_, d) => patch(ix.id, { effect: (d.optionValue as SlateEventEffect) || 'setVariable' })}>
                        {(Object.keys(EFFECT_LABEL) as SlateEventEffect[]).map((ef) => <Option key={ef} value={ef} text={EFFECT_LABEL[ef]}>{EFFECT_LABEL[ef]}</Option>)}
                      </Dropdown>
                      <span className={s.spacer} />
                      <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} aria-label="Remove interaction" onClick={() => remove(ix.id)} />
                    </div>

                    {ix.effect === 'setVariable' && (
                      <>
                        <Dropdown size="small" placeholder="Target variable" value={target?.name || ''} selectedOptions={ix.targetVariableId ? [ix.targetVariableId] : []}
                          onOptionSelect={(_, d) => patch(ix.id, { targetVariableId: d.optionValue || undefined })}>
                          {variables.map((v) => <Option key={v.id} value={v.id} text={v.name}>{v.name} · {VAR_TYPE_LABEL[v.type]}</Option>)}
                        </Dropdown>
                        {ix.trigger === 'onSelect'
                          ? (
                            <Dropdown size="small" placeholder="Value from selected-row column" value={ix.selectionColumn || ''} selectedOptions={ix.selectionColumn ? [ix.selectionColumn] : []}
                              onOptionSelect={(_, d) => patch(ix.id, { selectionColumn: d.optionValue || undefined })}>
                              {columns.length === 0 ? <Option value="" disabled>Run preview to discover columns</Option>
                                : columns.map((c) => <Option key={c} value={c}>{c}</Option>)}
                            </Dropdown>
                          )
                          : <Input size="small" placeholder="Literal value (supports {{var}})" value={ix.value || ''} onChange={(_, d) => patch(ix.id, { value: d.value })} />}
                      </>
                    )}

                    {ix.effect === 'navigate' && (
                      <Input size="small" placeholder="/items/... or https://… (supports {{var}})" value={ix.navigateUrl || ''} onChange={(_, d) => patch(ix.id, { navigateUrl: d.value })} />
                    )}

                    {ix.effect === 'writeBack' && (
                      <>
                        <Input size="small" placeholder="POST path (appended to API base), e.g. orders" value={ix.writeBackPath || ''} onChange={(_, d) => patch(ix.id, { writeBackPath: d.value })} />
                        <Caption1 className={s.hint}>Body — variables to POST as JSON:</Caption1>
                        <div className={s.eventTop}>
                          {variables.length === 0 ? <Caption1 className={s.hint}>No variables to send — add some in the Variables panel.</Caption1>
                            : variables.map((v) => (
                              <Checkbox key={v.id} label={v.name} checked={(ix.writeBackVariableIds || []).includes(v.id)}
                                onChange={() => {
                                  const cur = ix.writeBackVariableIds || [];
                                  patch(ix.id, { writeBackVariableIds: cur.includes(v.id) ? cur.filter((x) => x !== v.id) : [...cur, v.id] });
                                }} />
                            ))}
                        </div>
                      </>
                    )}

                    {ix.effect === 'runQuery' && <Caption1 className={s.hint}>Re-runs every data-bound widget with the current variable values.</Caption1>}
                  </div>
                );
              })}
              <Button appearance="outline" icon={<Add20Regular />} onClick={add}>Add interaction</Button>
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" onClick={onClose}>Done</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

// ───────────────────────── variables panel ─────────────────────────

function VariablesPanel({
  variables, runtime, runMode, onChange, onRuntimeChange,
}: {
  variables: SlateVariable[]; runtime: SlateRuntime; runMode: boolean;
  onChange: (next: SlateVariable[]) => void; onRuntimeChange: (varId: string, value: string) => void;
}) {
  const s = useStyles();
  const add = () => onChange([...variables, { id: `var_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, name: `var${variables.length + 1}`, type: 'string' }]);
  const patch = (vid: string, p: Partial<SlateVariable>) => onChange(variables.map((v) => (v.id === vid ? { ...v, ...p } : v)));
  const remove = (vid: string) => onChange(variables.filter((v) => v.id !== vid));

  return (
    <div className={s.section}>
      <div className={s.sectionHead}>
        <span className={s.sectionIcon}><Code20Regular /></span>
        <div><Subtitle2>Variables</Subtitle2><Caption1 as="p" block className={s.hint}>App-level typed state. Reference a variable as <span className={s.mono}>{'{{name}}'}</span> in any query — it is substituted injection-safely (bound SQL params / encoded REST / escaped KQL) when the query runs.</Caption1></div>
        <span className={s.spacer} />
        {!runMode && <Button appearance="primary" icon={<Add20Regular />} onClick={add}>Add variable</Button>}
      </div>
      {variables.length === 0
        ? <div className={s.empty}><Caption1>No variables yet — add one to parameterize queries or hold app state.</Caption1></div>
        : variables.map((v) => (
          <div key={v.id} className={s.varRow}>
            {runMode ? (
              <>
                <Field label={`${v.name} (${VAR_TYPE_LABEL[v.type]})`} className={s.fVarName}>
                  {v.type === 'boolean'
                    ? <Switch checked={(runtime[v.id] ?? v.defaultValue ?? 'false') === 'true'} onChange={(_, d) => onRuntimeChange(v.id, d.checked ? 'true' : 'false')} />
                    : <Input type={v.type === 'number' ? 'number' : v.type === 'date' ? 'date' : 'text'} value={runtime[v.id] ?? v.defaultValue ?? ''} onChange={(_, d) => onRuntimeChange(v.id, d.value)} />}
                </Field>
                <span className={s.spacer} />
                <Badge appearance="tint" color="brand" title="Live value">{runtime[v.id] ?? v.defaultValue ?? '(empty)'}</Badge>
              </>
            ) : (
              <>
                <Field label="Name" className={s.fVarName}><Input value={v.name} onChange={(_, d) => patch(v.id, { name: d.value.replace(/[^\w]/g, '') })} /></Field>
                <Field label="Type" className={s.fVarType}>
                  <Dropdown value={VAR_TYPE_LABEL[v.type]} selectedOptions={[v.type]} onOptionSelect={(_, d) => patch(v.id, { type: (d.optionValue as SlateVarType) || 'string' })}>
                    {(Object.keys(VAR_TYPE_LABEL) as SlateVarType[]).map((t) => <Option key={t} value={t} text={VAR_TYPE_LABEL[t]}>{VAR_TYPE_LABEL[t]}</Option>)}
                  </Dropdown>
                </Field>
                {v.type === 'boolean'
                  ? <Field label="Default"><Switch checked={(v.defaultValue ?? 'false') === 'true'} onChange={(_, d) => patch(v.id, { defaultValue: d.checked ? 'true' : 'false' })} /></Field>
                  : <Field label="Default" className={s.fVarName}><Input type={v.type === 'number' ? 'number' : v.type === 'date' ? 'date' : 'text'} value={v.defaultValue ?? ''} onChange={(_, d) => patch(v.id, { defaultValue: d.value })} /></Field>}
                <span className={s.spacer} />
                <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} aria-label={`Remove ${v.name}`} onClick={() => remove(v.id)} />
              </>
            )}
          </div>
        ))}
    </div>
  );
}

// ───────────────────────── queries panel ─────────────────────────

const emptyQuery = (): SlateQueryDef => ({ id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, name: '', type: 'rest-dab', method: 'GET' });

function QueriesPanel({
  id, queries, variables, onChange, onColumns,
}: {
  id: string; queries: SlateQueryDef[]; variables: SlateVariable[];
  onChange: (next: SlateQueryDef[]) => void; onColumns: (queryId: string, columns: string[]) => void;
}) {
  const s = useStyles();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<SlateQueryDef>(emptyQuery());
  const [editing, setEditing] = useState(false);
  const [results, setResults] = useState<Record<string, RunResult>>({});

  const beginAdd = () => { setDraft(emptyQuery()); setEditing(false); setOpen(true); };
  const beginEdit = (q: SlateQueryDef) => { setDraft({ ...q }); setEditing(true); setOpen(true); };
  const commit = () => {
    const name = draft.name.trim() || `Query ${queries.length + 1}`;
    const next = { ...draft, name };
    onChange(editing ? queries.map((q) => (q.id === next.id ? next : q)) : [...queries, next]);
    setOpen(false);
  };
  const remove = (qid: string) => onChange(queries.filter((q) => q.id !== qid));

  const run = useCallback(async (q: SlateQueryDef) => {
    setResults((p) => ({ ...p, [q.id]: { loading: true } }));
    // Design-mode run resolves {{var}} using each variable's default value.
    const body = applyVarsToQuery(q, variables, runtimeFromDefaults(variables));
    const res = await runSlateQuery(id, body);
    setResults((p) => ({ ...p, [q.id]: res }));
    if (res.columns) onColumns(q.id, res.columns);
  }, [id, onColumns, variables]);

  return (
    <div className={s.section}>
      <div className={s.sectionHead}>
        <span className={s.sectionIcon}><Database20Regular /></span>
        <div><Subtitle2>Queries</Subtitle2><Caption1 as="p" block className={s.hint}>Named datasources — REST (DAB/APIM), KQL (ADX), or SQL (Synapse serverless). Run to preview real results; bind widgets to them.</Caption1></div>
        <span className={s.spacer} />
        <Button appearance="primary" icon={<Add20Regular />} onClick={beginAdd}>Add query</Button>
      </div>

      {queries.length === 0 ? (
        <div className={s.empty}><Caption1>No queries yet — add one to bind widgets to live data.</Caption1></div>
      ) : queries.map((q) => {
        const r = results[q.id];
        return (
          <div key={q.id} style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS }}>
            <div className={s.queryRow}>
              <Badge appearance="tint" icon={QUERY_TYPE_META[q.type].icon}>{QUERY_TYPE_META[q.type].label}</Badge>
              <Body1><strong>{q.name}</strong></Body1>
              <Caption1 className={mergeClasses(s.hint, s.mono)}>{q.type === 'rest-dab' ? `${q.method || 'GET'} ${q.path || ''}` : q.type === 'kql' ? (q.kql || '').slice(0, 64) : (q.sql || '').slice(0, 64)}</Caption1>
              <span className={s.spacer} />
              <Button size="small" appearance="primary" icon={r?.loading ? <Spinner size="tiny" /> : <Play20Regular />} disabled={r?.loading} onClick={() => run(q)}>Run</Button>
              <Button size="small" appearance="subtle" icon={<Edit20Regular />} onClick={() => beginEdit(q)}>Edit</Button>
              <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} aria-label={`Remove ${q.name}`} onClick={() => remove(q.id)} />
            </div>
            {r?.gate && <MessageBar intent="warning"><MessageBarBody><MessageBarTitle>Configure backend</MessageBarTitle>{r.gate.reason} {r.gate.remediation}</MessageBarBody></MessageBar>}
            {r?.error && !r.gate && <MessageBar intent="error"><MessageBarBody>{r.error}</MessageBarBody></MessageBar>}
            {r?.columns && (
              <div style={{ paddingLeft: tokens.spacingHorizontalM }}>
                <Caption1 className={s.hint}>{r.rowCount} row(s){typeof r.executionMs === 'number' ? ` · ${r.executionMs} ms` : ''}</Caption1>
                <QueryResultTable columns={r.columns} rows={r.rows || []} pageSize={10} />
              </div>
            )}
          </div>
        );
      })}

      <QueryDialog open={open} draft={draft} editing={editing} onDraft={setDraft} onCancel={() => setOpen(false)} onCommit={commit} />
    </div>
  );
}

function QueryDialog({
  open, draft, editing, onDraft, onCancel, onCommit,
}: {
  open: boolean; draft: SlateQueryDef; editing: boolean;
  onDraft: (q: SlateQueryDef) => void; onCancel: () => void; onCommit: () => void;
}) {
  const s = useStyles();
  const set = (patch: Partial<SlateQueryDef>) => onDraft({ ...draft, ...patch });
  const valid = draft.type === 'rest-dab' ? !!(draft.path || '').trim() : draft.type === 'kql' ? !!(draft.kql || '').trim() : !!(draft.sql || '').trim();
  return (
    <Dialog open={open} onOpenChange={(_, d) => { if (!d.open) onCancel(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{editing ? 'Edit query' : 'New query'}</DialogTitle>
          <DialogContent>
            <div className={s.dialogForm}>
              <Field label="Name"><Input value={draft.name} onChange={(_, d) => set({ name: d.value })} placeholder="Open orders" /></Field>
              <Field label="Type" hint={QUERY_TYPE_META[draft.type].backend}>
                <Dropdown value={QUERY_TYPE_META[draft.type].label} selectedOptions={[draft.type]}
                  onOptionSelect={(_, d) => set({ type: (d.optionValue as SlateQueryType) || 'rest-dab' })}>
                  {(Object.keys(QUERY_TYPE_META) as SlateQueryType[]).map((t) => <Option key={t} value={t} text={QUERY_TYPE_META[t].label}>{`${QUERY_TYPE_META[t].label} — ${QUERY_TYPE_META[t].backend}`}</Option>)}
                </Dropdown>
              </Field>

              {draft.type === 'rest-dab' && (
                <>
                  <Field label="Method">
                    <Dropdown value={draft.method || 'GET'} selectedOptions={[draft.method || 'GET']} onOptionSelect={(_, d) => set({ method: (d.optionValue as 'GET' | 'POST') || 'GET' })}>
                      <Option value="GET">GET</Option><Option value="POST">POST</Option>
                    </Dropdown>
                  </Field>
                  <Field label="Path" hint="Appended to the app's Data API base (e.g. `customer` → /api/customer). An absolute https URL is used verbatim.">
                    <Input value={draft.path || ''} onChange={(_, d) => set({ path: d.value })} placeholder="customer" />
                  </Field>
                  <Field label="Result path (optional)" hint="Dot path to the array in the JSON response (e.g. `value` or `data.items`). DAB `value` is auto-detected.">
                    <Input value={draft.resultPath || ''} onChange={(_, d) => set({ resultPath: d.value })} placeholder="value" />
                  </Field>
                </>
              )}

              {draft.type === 'kql' && (
                <>
                  <Field label="KQL database item (optional)" hint="Id of a KQL database or eventhouse item you can open; the database is resolved from it. Blank uses this app's default database.">
                    <Input value={draft.kqlItemId || ''} onChange={(_, d) => set({ kqlItemId: d.value })} placeholder="item id" />
                  </Field>
                  <Field label="KQL">
                    <MonacoTextarea language="kql" value={draft.kql || ''} onChange={(v) => set({ kql: v })} height={180} ariaLabel="KQL query" />
                  </Field>
                </>
              )}

              {draft.type === 'sql' && (
                <>
                  <Field label="Database (optional)" hint="Synapse serverless database; defaults to `master`.">
                    <Input value={draft.database || ''} onChange={(_, d) => set({ database: d.value })} placeholder="master" />
                  </Field>
                  <Field label="SQL">
                    <MonacoTextarea language="sql" value={draft.sql || ''} onChange={(v) => set({ sql: v })} height={180} ariaLabel="SQL query" />
                  </Field>
                </>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onCancel}>Cancel</Button>
            <Button appearance="primary" disabled={!valid} onClick={onCommit}>{editing ? 'Save query' : 'Add query'}</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

// ───────────────────────── the builder ─────────────────────────

export interface SlateAppBuilderProps {
  id: string;
  apiBaseUrl: string;
  queries: SlateQueryDef[];
  widgets: SlateWidgetDef[];
  variables: SlateVariable[];
  onQueriesChange: (next: SlateQueryDef[]) => void;
  onWidgetsChange: (next: SlateWidgetDef[]) => void;
  onVariablesChange: (next: SlateVariable[]) => void;
  /** Item-state history shown in the Dependencies panel (ISO timestamps). */
  lastGeneratedAt?: string;
  lastPublishedAt?: string;
}

export function SlateAppBuilder({ id, apiBaseUrl, queries, widgets, variables, onQueriesChange, onWidgetsChange, onVariablesChange, lastGeneratedAt, lastPublishedAt }: SlateAppBuilderProps) {
  const s = useStyles();
  const [mode, setMode] = useState<'design' | 'preview'>('design');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, RunResult>>({});
  const [colsByQuery, setColsByQuery] = useState<Record<string, string[]>>({});
  const [previewBusy, setPreviewBusy] = useState(false);
  const [runtime, setRuntime] = useState<SlateRuntime>({});
  const [selectedRows, setSelectedRows] = useState<Record<string, number | null>>({});
  const [ixWidgetId, setIxWidgetId] = useState<string | null>(null);
  const [ixMsg, setIxMsg] = useState<{ intent: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const savedRef = useRef(id);
  savedRef.current = id;
  const runtimeRef = useRef<SlateRuntime>(runtime);
  runtimeRef.current = runtime;

  const selected = widgets.find((w) => w.id === selectedId) || null;
  const ixWidget = widgets.find((w) => w.id === ixWidgetId) || null;

  // Normalize: every widget gets a layout (auto-place legacy widgets in a column).
  const normalized = useMemo(() => {
    let y = GRID;
    return widgets.map((w) => {
      if (w.layout) return w;
      const size = sizeOf(w.kind);
      const placed = { ...w, layout: { x: GRID, y, w: size.w, h: size.h } };
      y += size.h + GRID;
      return placed;
    });
  }, [widgets]);

  // Canvas height grows to fit the lowest widget.
  const canvasHeight = useMemo(() => {
    const maxBottom = normalized.reduce((m, w) => Math.max(m, (w.layout?.y || 0) + (w.layout?.h || 0)), 0);
    return Math.max(CANVAS_MIN_H, maxBottom + GRID * 3);
  }, [normalized]);

  const addWidget = useCallback((kind: SlateWidgetKind) => {
    const size = sizeOf(kind);
    const maxBottom = normalized.reduce((m, w) => Math.max(m, (w.layout?.y || 0) + (w.layout?.h || 0)), 0);
    const wid = `w_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const widget: SlateWidgetDef = {
      id: wid, kind, title: `${kindMeta(kind).label} ${widgets.filter((w) => w.kind === kind).length + 1}`,
      layout: { x: GRID, y: maxBottom ? maxBottom + GRID : GRID, w: size.w, h: size.h },
      ...(kind === 'chart' ? { chartType: 'column' as LoomChartType } : {}),
      ...(kind === 'metric' ? { metricAgg: 'count' as const } : {}),
      ...(kind === 'text' ? { text: '# New text widget\nEdit me in the inspector.' } : {}),
      ...(kind === 'pivot' ? { pivotAgg: 'count' as const } : {}),
      ...(kind === 'timeseries' ? { tsWindow: 3 } : {}),
      ...(kind === 'toast' ? { toastIntent: 'info' as const } : {}),
      ...(kind === 'tabs' ? { options: 'Tab 1\nTab 2' } : {}),
    };
    onWidgetsChange([...widgets, widget]);
    setSelectedId(wid);
  }, [normalized, widgets, onWidgetsChange]);

  const patchWidget = useCallback((wid: string, patch: Partial<SlateWidgetDef>) => {
    onWidgetsChange(widgets.map((w) => {
      if (w.id !== wid) return w;
      const base = w.layout ? w : { ...w, layout: { x: GRID, y: GRID, ...sizeOf(w.kind) } };
      return { ...base, ...patch };
    }));
  }, [widgets, onWidgetsChange]);

  const moveWidget = useCallback((wid: string, x: number, y: number) => {
    onWidgetsChange(widgets.map((w) => (w.id === wid ? { ...w, layout: { ...(w.layout || { w: sizeOf(w.kind).w, h: sizeOf(w.kind).h, x, y }), x, y } } : w)));
  }, [widgets, onWidgetsChange]);

  const resizeWidget = useCallback((wid: string, w: number, h: number) => {
    onWidgetsChange(widgets.map((it) => (it.id === wid ? { ...it, layout: { ...(it.layout || { x: GRID, y: GRID, w, h }), w, h } } : it)));
  }, [widgets, onWidgetsChange]);

  const removeWidget = useCallback((wid: string) => {
    onWidgetsChange(widgets.filter((w) => w.id !== wid));
    if (selectedId === wid) setSelectedId(null);
  }, [widgets, onWidgetsChange, selectedId]);

  // Run every data-bound widget's query (real backend) for the live Preview,
  // resolving {{var}} against the supplied runtime.
  const runPreview = useCallback(async (rt?: SlateRuntime) => {
    const useRt = rt || runtimeRef.current;
    setPreviewBusy(true);
    const bound = normalized.filter((w) => resolveQueryBody(w, queries, variables, useRt));
    setResults((p) => { const next = { ...p }; for (const w of bound) next[w.id] = { loading: true }; return next; });
    await Promise.all(bound.map(async (w) => {
      const body = resolveQueryBody(w, queries, variables, useRt)!;
      const res = await runSlateQuery(savedRef.current, body);
      setResults((p) => ({ ...p, [w.id]: res }));
      if (res.columns && w.queryId) setColsByQuery((p) => ({ ...p, [w.queryId!]: res.columns! }));
    }));
    setPreviewBusy(false);
  }, [normalized, queries, variables]);

  // Execute a widget's interactions for a given trigger (live, in Preview).
  const runInteractions = useCallback(async (widget: SlateWidgetDef, trigger: SlateEventTrigger, selection?: { columns: string[]; row: unknown[] }) => {
    const list = (widget.interactions || []).filter((i) => i.trigger === trigger);
    if (list.length === 0) return;
    const next: SlateRuntime = { ...runtimeRef.current };
    let needsRun = false;
    for (const ix of list) {
      if (ix.effect === 'setVariable' && ix.targetVariableId) {
        let value = interpolate(ix.value || '', variables, next);
        if (trigger === 'onSelect' && selection && ix.selectionColumn) {
          const ci = selection.columns.indexOf(ix.selectionColumn);
          value = ci >= 0 ? String(selection.row[ci] ?? '') : '';
        }
        next[ix.targetVariableId] = value;
        needsRun = true;
      } else if (ix.effect === 'runQuery') {
        needsRun = true;
      } else if (ix.effect === 'navigate' && ix.navigateUrl) {
        const url = interpolate(ix.navigateUrl, variables, next);
        if (url) { try { window.location.assign(url); } catch { /* ignore */ } }
      } else if (ix.effect === 'writeBack' && ix.writeBackPath) {
        const body: Record<string, string> = {};
        for (const vid of ix.writeBackVariableIds || []) {
          const v = variables.find((x) => x.id === vid);
          if (v) body[v.name] = next[vid] ?? v.defaultValue ?? '';
        }
        const base = (apiBaseUrl || '/api').replace(/\/$/, '');
        const path = ix.writeBackPath.replace(/^\//, '');
        try {
          const r = await fetch(`${base}/${path}`, {
            method: 'POST', credentials: 'include',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          });
          if (r.ok) { setIxMsg({ intent: 'success', text: `Write-back POST ${base}/${path} → HTTP ${r.status}.` }); needsRun = true; }
          else { const t = await r.text().catch(() => ''); setIxMsg({ intent: 'error', text: `Write-back failed: HTTP ${r.status} ${t.slice(0, 160)}` }); }
        } catch (e: any) { setIxMsg({ intent: 'error', text: `Write-back failed: ${e?.message || String(e)}` }); }
      }
    }
    if (needsRun) { setRuntime(next); await runPreview(next); }
  }, [variables, apiBaseUrl, runPreview]);

  // Auto-run the preview the first time the user switches into Run mode; seed the
  // runtime from variable defaults and run any onChange (load) interactions.
  const didPreview = useRef(false);
  useEffect(() => {
    if (mode !== 'preview') { didPreview.current = false; return; }
    if (didPreview.current) return;
    didPreview.current = true;
    const rt = runtimeFromDefaults(variables);
    setRuntime(rt); runtimeRef.current = rt;
    setSelectedRows({}); setIxMsg(null);
    void (async () => {
      await runPreview(rt);
      for (const w of widgets) await runInteractions(w, 'onChange');
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const setRuntimeScalar = useCallback((varId: string, value: string) => {
    setRuntime((p) => { const next = { ...p, [varId]: value }; runtimeRef.current = next; void runPreview(next); return next; });
  }, [runPreview]);

  const discoveredForSelected = (selected?.queryId && colsByQuery[selected.queryId]) || [];
  const columnsForWidget = (w: SlateWidgetDef | null): string[] => (w?.queryId && colsByQuery[w.queryId]) || [];

  // The visible viewport height is user-resizable (G3) via ResizableCanvasRegion
  // (persisted under loom.canvasHeight.slate-app-canvas); the content-sized
  // canvas still scrolls inside it.
  const canvasBlock = (
    <ResizableCanvasRegion storageKey="slate-app-canvas" defaultPx={CANVAS_MIN_H} ariaLabel="Resize app canvas height">
      <div className={mergeClasses(s.canvasWrap, s.canvasWrapFill)} onPointerDown={() => setSelectedId(null)}>
        <div className={s.canvas} style={{ height: canvasHeight }}>
          {normalized.length === 0 ? (
            <div style={{ position: 'absolute', inset: 0 }}>
              <EmptyState icon={<Apps20Regular />} title="Empty canvas" body="Add a widget from the palette above, then bind it to a query to show live data." />
            </div>
          ) : normalized.map((w) => (
            <CanvasWidget key={w.id} widget={w} selected={selectedId === w.id} readOnly={false} result={results[w.id]}
              variables={variables} runtime={runtime}
              onSelect={() => setSelectedId(w.id)} onMove={(x, y) => moveWidget(w.id, x, y)} onResize={(cw, ch) => resizeWidget(w.id, cw, ch)} onRemove={() => removeWidget(w.id)} />
          ))}
        </div>
      </div>
    </ResizableCanvasRegion>
  );

  return (
    <div className={s.root}>
      <div className={s.modeBar}>
        <TabList selectedValue={mode} onTabSelect={(_, d) => setMode(d.value as 'design' | 'preview')}>
          <Tab value="design" icon={<Edit20Regular />}>Design</Tab>
          <Tab value="preview" icon={<Play20Regular />}>Preview</Tab>
        </TabList>
        <span className={s.spacer} />
        {mode === 'preview' && (
          <Button appearance="primary" icon={previewBusy ? <Spinner size="tiny" /> : <ArrowSync20Regular />} disabled={previewBusy} onClick={() => runPreview()}>
            {previewBusy ? 'Running…' : 'Run all'}
          </Button>
        )}
        <Badge appearance="outline" icon={<ArrowMaximize20Regular />}>{normalized.length} widget{normalized.length === 1 ? '' : 's'}</Badge>
        <Badge appearance="outline" icon={<Database20Regular />}>{queries.length} quer{queries.length === 1 ? 'y' : 'ies'}</Badge>
        <Badge appearance="outline" icon={<Code20Regular />}>{variables.length} var{variables.length === 1 ? '' : 's'}</Badge>
      </div>

      {ixMsg && <MessageBar intent={ixMsg.intent}><MessageBarBody>{ixMsg.text}</MessageBarBody></MessageBar>}

      {/* Variables — design (edit) + preview (live runtime) */}
      {mode === 'design' && (
        <VariablesPanel variables={variables} runtime={runtime} runMode={false} onChange={onVariablesChange} onRuntimeChange={setRuntimeScalar} />
      )}
      {mode === 'preview' && variables.length > 0 && (
        <VariablesPanel variables={variables} runtime={runtime} runMode onChange={onVariablesChange} onRuntimeChange={setRuntimeScalar} />
      )}

      {mode === 'design' && (
        <QueriesPanel id={id} queries={queries} variables={variables} onChange={onQueriesChange} onColumns={(qid, cols) => setColsByQuery((p) => ({ ...p, [qid]: cols }))} />
      )}

      {mode === 'design' ? (
        <div className={s.section}>
          <div className={s.sectionHead}>
            <span className={s.sectionIcon}><Apps20Regular /></span>
            <div><Subtitle2>Canvas</Subtitle2><Caption1 as="p" block className={s.hint}>Drag widget headers to move, drag the corner to resize. Click a widget to edit it — including its interactions — in the inspector.</Caption1></div>
          </div>
          <WidgetPalette onAdd={addWidget} />
          {selected ? (
            <SplitPane
              direction="horizontal"
              primary="second"
              storageKey="slate-app.inspector"
              defaultSize={320}
              minSize={260}
              maxSize={520}
              dividerLabel="Resize inspector"
            >
              {canvasBlock}
              <WidgetInspector widget={selected} queries={queries} variables={variables} discoveredColumns={discoveredForSelected}
                onChange={(patch) => patchWidget(selected.id, patch)} onRemove={() => removeWidget(selected.id)}
                onEditInteractions={() => setIxWidgetId(selected.id)} />
            </SplitPane>
          ) : (
            <div className={s.designGrid}>
              {canvasBlock}
            </div>
          )}
        </div>
      ) : (
        <div className={s.section}>
          <div className={s.sectionHead}>
            <span className={s.sectionIcon}><Play20Regular /></span>
            <div><Subtitle2>Live preview (Run mode)</Subtitle2><Caption1 as="p" block className={s.hint}>Every data-bound widget runs against its real Azure backend (ADX / Synapse / DAB REST). Change a variable, click a widget, or select a row to fire its interactions live.</Caption1></div>
          </div>
          <ResizableCanvasRegion storageKey="slate-app-canvas" defaultPx={CANVAS_MIN_H} ariaLabel="Resize app canvas height">
          <div className={mergeClasses(s.canvasWrap, s.canvasWrapFill)}>
            <div className={s.canvas} style={{ height: canvasHeight }}>
              {normalized.length === 0 ? (
                <div style={{ position: 'absolute', inset: 0 }}>
                  <EmptyState icon={<Play20Regular />} title="Nothing to preview yet" body="Switch to Design and add widgets bound to queries, then come back to Run mode." />
                </div>
              ) : normalized.map((w) => {
                // A Button widget fires its onClick from the button itself, not the whole tile.
                const hasClick = w.kind !== 'button' && (w.interactions || []).some((i) => i.trigger === 'onClick');
                const hasSelect = (w.interactions || []).some((i) => i.trigger === 'onSelect');
                return (
                  <CanvasWidget key={w.id} widget={w} selected={false} readOnly result={results[w.id]}
                    onSelect={() => {}} onMove={() => {}} onResize={() => {}} onRemove={() => {}}
                    hasClick={hasClick}
                    variables={variables} runtime={runtime}
                    onSetVar={setRuntimeScalar}
                    onButtonClick={() => void runInteractions(w, 'onClick')}
                    onWidgetClick={hasClick ? () => void runInteractions(w, 'onClick') : undefined}
                    selectedRow={selectedRows[w.id] ?? null}
                    onRowSelect={hasSelect ? (index, row) => {
                      setSelectedRows((p) => ({ ...p, [w.id]: index }));
                      void runInteractions(w, 'onSelect', { columns: results[w.id]?.columns || [], row });
                    } : undefined} />
                );
              })}
            </div>
          </div>
          </ResizableCanvasRegion>
        </div>
      )}

      <DependencyPanel widgets={normalized} queries={queries} variables={variables} results={results}
        lastGeneratedAt={lastGeneratedAt} lastPublishedAt={lastPublishedAt} />

      <InteractionsDialog open={!!ixWidget} widget={ixWidget} variables={variables} columns={columnsForWidget(ixWidget)}
        onClose={() => setIxWidgetId(null)} onChange={(interactions) => ixWidget && patchWidget(ixWidget.id, { interactions })} />
    </div>
  );
}
