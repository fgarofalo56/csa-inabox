/** Shared Slate types. No runtime imports, so widgets and the builder never form an import cycle. */
import type { LoomChartType } from '@/lib/components/charts/loom-chart';

export type PivotAgg = 'count' | 'sum' | 'avg' | 'min' | 'max';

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

/** Runtime variable values while Preview runs (variable id -> string value). */
export type SlateRuntime = Record<string, string>;
