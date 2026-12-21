'use client';

/**
 * Slate chart widgets (#4929): Vega, Gantt, Pivot Table, Timeline and
 * Time-Series Analysis. Each renders the rows of the widget's bound query.
 *
 * Vega: the console has no Vega runtime dependency, so this widget renders a
 * declared SUBSET of Vega-Lite (mark + x/y encoding + optional y aggregate)
 * onto the shared LoomChart. A spec outside the subset is reported by name, not
 * silently drawn wrong. See docs/fiab/parity/slate-app.md row 5.
 */

import { Badge, Caption1, MessageBar, MessageBarBody, Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, makeStyles, tokens } from '@fluentui/react-components';
import { LoomChart, type LoomChartType } from '@/lib/components/charts/loom-chart';
import type { SlateWidgetDef } from '../slate-types';

export const CHART_KINDS = ['vega', 'gantt', 'pivot', 'timeline', 'timeseries'] as const;

const colIndex = (columns: string[], name?: string): number => (name ? columns.indexOf(name) : -1);
const cellStr = (row: unknown[], i: number): string => (i < 0 || row[i] === null || row[i] === undefined ? '' : String(row[i]));

/** Instant for a cell: Date, ISO / RFC-2822 string, or epoch milliseconds. Null when it is none of those. */
export function parseTime(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) { const t = v.getTime(); return Number.isFinite(t) ? t : null; }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

// ───────────────────────── vega (Vega-Lite subset) ─────────────────────────

const VEGA_MARKS: Record<string, LoomChartType> = {
  bar: 'column', line: 'line', area: 'area', point: 'scatter', circle: 'scatter', square: 'scatter', arc: 'pie',
};
const VEGA_AGGS = ['sum', 'mean', 'average', 'count', 'min', 'max'] as const;
type VegaAgg = (typeof VEGA_AGGS)[number];

export type VegaPlan =
  | { ok: true; chartType: LoomChartType; x: string; y: string; agg?: VegaAgg }
  | { ok: false; error: string };

export function parseVegaSpec(text: string | undefined): VegaPlan {
  if (!text || !text.trim()) return { ok: false, error: 'Paste a Vega-Lite spec in the inspector.' };
  let spec: any;
  try { spec = JSON.parse(text); } catch (e: any) { return { ok: false, error: `Spec is not valid JSON: ${e?.message || String(e)}` }; }
  if (!spec || typeof spec !== 'object') return { ok: false, error: 'Spec must be a JSON object.' };
  const markName = typeof spec.mark === 'string' ? spec.mark : spec.mark?.type;
  if (typeof markName !== 'string') return { ok: false, error: 'Spec has no "mark".' };
  const chartType = VEGA_MARKS[markName];
  if (!chartType) return { ok: false, error: `Mark "${markName}" is outside the supported subset (${Object.keys(VEGA_MARKS).join(', ')}).` };
  const x = spec.encoding?.x?.field, y = spec.encoding?.y?.field;
  const theta = spec.encoding?.theta?.field, color = spec.encoding?.color?.field;
  // Pie ("arc") encodes the slice by theta and the label by color.
  const xf = markName === 'arc' ? color : x;
  const yf = markName === 'arc' ? theta : y;
  if (typeof xf !== 'string' || typeof yf !== 'string') return { ok: false, error: markName === 'arc' ? 'An arc mark needs encoding.color.field and encoding.theta.field.' : 'The spec needs encoding.x.field and encoding.y.field.' };
  const aggRaw = (markName === 'arc' ? spec.encoding?.theta : spec.encoding?.y)?.aggregate;
  if (aggRaw !== undefined && !VEGA_AGGS.includes(aggRaw)) return { ok: false, error: `Aggregate "${String(aggRaw)}" is outside the supported subset (${VEGA_AGGS.join(', ')}).` };
  return { ok: true, chartType, x: xf, y: yf, agg: aggRaw };
}

/** Records for LoomChart: x then y, grouped and aggregated by x when the spec asks for it. */
export function vegaRecords(columns: string[], rows: unknown[][], plan: Extract<VegaPlan, { ok: true }>): Array<Record<string, unknown>> | { error: string } {
  const xi = columns.indexOf(plan.x), yi = columns.indexOf(plan.y);
  if (xi < 0) return { error: `Column "${plan.x}" is not in the query result (${columns.join(', ') || 'no columns'}).` };
  if (yi < 0 && plan.agg !== 'count') return { error: `Column "${plan.y}" is not in the query result (${columns.join(', ') || 'no columns'}).` };
  if (!plan.agg) return rows.map((r) => ({ [plan.x]: r[xi], [plan.y]: r[yi] }));
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const k = String(r[xi] ?? '');
    const n = yi >= 0 ? Number(r[yi]) : 1;
    const arr = groups.get(k) || [];
    if (plan.agg === 'count' || Number.isFinite(n)) arr.push(n);
    groups.set(k, arr);
  }
  return Array.from(groups, ([k, nums]) => {
    let v = 0;
    if (plan.agg === 'count') v = nums.length;
    else if (nums.length) {
      if (plan.agg === 'sum') v = nums.reduce((a, b) => a + b, 0);
      else if (plan.agg === 'min') v = Math.min(...nums);
      else if (plan.agg === 'max') v = Math.max(...nums);
      else v = nums.reduce((a, b) => a + b, 0) / nums.length;
    }
    return { [plan.x]: k, [plan.y]: v };
  });
}

// ───────────────────────── gantt ─────────────────────────

export interface GanttBar { label: string; start: number; end: number; leftPct: number; widthPct: number }
export interface GanttModel { bars: GanttBar[]; min: number; max: number; skipped: number }

export function buildGantt(columns: string[], rows: unknown[][], f: { task?: string; start?: string; end?: string }): GanttModel {
  const ti = colIndex(columns, f.task), si = colIndex(columns, f.start), ei = colIndex(columns, f.end);
  const out: GanttModel = { bars: [], min: 0, max: 0, skipped: 0 };
  if (ti < 0 || si < 0 || ei < 0) return out;
  const raw: Array<{ label: string; start: number; end: number }> = [];
  for (const r of rows) {
    const start = parseTime(r[si]), end = parseTime(r[ei]);
    if (start === null || end === null || end < start) { out.skipped++; continue; }
    raw.push({ label: cellStr(r, ti) || '(unnamed)', start, end });
  }
  if (raw.length === 0) return out;
  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  out.min = Math.min(...raw.map((b) => b.start));
  out.max = Math.max(...raw.map((b) => b.end));
  const span = Math.max(1, out.max - out.min);
  out.bars = raw.map((b) => ({ ...b, leftPct: ((b.start - out.min) / span) * 100, widthPct: Math.max(0.5, ((b.end - b.start) / span) * 100) }));
  return out;
}

// ───────────────────────── pivot ─────────────────────────

import type { PivotAgg } from '../slate-types';
export type { PivotAgg };
export const PIVOT_AGGS: PivotAgg[] = ['count', 'sum', 'avg', 'min', 'max'];
export const MAX_PIVOT_ROWS = 200;
export const MAX_PIVOT_COLS = 30;

export interface PivotModel {
  rowKeys: string[]; colKeys: string[];
  cells: Record<string, Record<string, number>>;
  rowTotals: Record<string, number>;
  truncatedRows: number; truncatedCols: number;
}

function reduceAgg(nums: number[], agg: PivotAgg): number {
  if (agg === 'count') return nums.length;
  if (nums.length === 0) return 0;
  if (agg === 'sum') return nums.reduce((a, b) => a + b, 0);
  if (agg === 'min') return Math.min(...nums);
  if (agg === 'max') return Math.max(...nums);
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

export function buildPivot(columns: string[], rows: unknown[][], f: { row?: string; col?: string; value?: string }, agg: PivotAgg): PivotModel {
  const ri = colIndex(columns, f.row), ci = colIndex(columns, f.col), vi = colIndex(columns, f.value);
  const out: PivotModel = { rowKeys: [], colKeys: [], cells: {}, rowTotals: {}, truncatedRows: 0, truncatedCols: 0 };
  if (ri < 0 || ci < 0 || (agg !== 'count' && vi < 0)) return out;
  const bucket = new Map<string, number[]>();
  const rowSet: string[] = [], colSet: string[] = [];
  for (const r of rows) {
    const rk = cellStr(r, ri), ck = cellStr(r, ci);
    if (!rowSet.includes(rk)) rowSet.push(rk);
    if (!colSet.includes(ck)) colSet.push(ck);
    const n = vi >= 0 ? Number(r[vi]) : 1;
    if (agg !== 'count' && !Number.isFinite(n)) continue;
    const k = `${rk}\u0000${ck}`;
    const arr = bucket.get(k) || [];
    arr.push(agg === 'count' ? 1 : n);
    bucket.set(k, arr);
  }
  out.rowKeys = rowSet.sort().slice(0, MAX_PIVOT_ROWS);
  out.colKeys = colSet.sort().slice(0, MAX_PIVOT_COLS);
  out.truncatedRows = rowSet.length - out.rowKeys.length;
  out.truncatedCols = colSet.length - out.colKeys.length;
  for (const rk of out.rowKeys) {
    out.cells[rk] = {};
    const all: number[] = [];
    for (const ck of out.colKeys) {
      const nums = bucket.get(`${rk}\u0000${ck}`);
      if (nums) { out.cells[rk][ck] = reduceAgg(nums, agg); all.push(...nums); }
    }
    out.rowTotals[rk] = reduceAgg(all, agg);
  }
  return out;
}

// ───────────────────────── timeline ─────────────────────────

export interface TimelineEvent { time: number; label: string; detail: string }
export function buildTimeline(columns: string[], rows: unknown[][], f: { time?: string; label?: string; detail?: string }): { events: TimelineEvent[]; skipped: number } {
  const ti = colIndex(columns, f.time), li = colIndex(columns, f.label), di = colIndex(columns, f.detail);
  const events: TimelineEvent[] = [];
  let skipped = 0;
  if (ti < 0) return { events, skipped };
  for (const r of rows) {
    const time = parseTime(r[ti]);
    if (time === null) { skipped++; continue; }
    events.push({ time, label: (li >= 0 ? cellStr(r, li) : '') || '(event)', detail: di >= 0 ? cellStr(r, di) : '' });
  }
  events.sort((a, b) => a.time - b.time);
  return { events, skipped };
}

// ───────────────────────── time-series analysis ─────────────────────────

export interface SeriesPoint { time: number; value: number; ma: number | null }
export interface SeriesStats { n: number; min: number; max: number; mean: number; first: number; last: number; changePct: number | null; slopePerStep: number }
export interface SeriesModel { points: SeriesPoint[]; stats: SeriesStats | null; skipped: number; window: number }

export function analyzeSeries(columns: string[], rows: unknown[][], f: { time?: string; value?: string }, windowSize: number): SeriesModel {
  const ti = colIndex(columns, f.time), vi = colIndex(columns, f.value);
  const window = Math.max(1, Math.min(60, Math.floor(windowSize) || 3));
  const out: SeriesModel = { points: [], stats: null, skipped: 0, window };
  if (ti < 0 || vi < 0) return out;
  const raw: Array<{ time: number; value: number }> = [];
  for (const r of rows) {
    const time = parseTime(r[ti]), value = Number(r[vi]);
    if (time === null || !Number.isFinite(value) || r[vi] === null || r[vi] === '') { out.skipped++; continue; }
    raw.push({ time, value });
  }
  raw.sort((a, b) => a.time - b.time);
  out.points = raw.map((p, i) => {
    if (i + 1 < window) return { ...p, ma: null };
    let sum = 0;
    for (let k = i - window + 1; k <= i; k++) sum += raw[k].value;
    return { ...p, ma: sum / window };
  });
  const n = raw.length;
  if (n === 0) return out;
  const vals = raw.map((p) => p.value);
  const mean = vals.reduce((a, b) => a + b, 0) / n;
  // Least-squares slope over the point index (value change per observation).
  const xm = (n - 1) / 2;
  let num = 0, den = 0;
  vals.forEach((v, i) => { num += (i - xm) * (v - mean); den += (i - xm) ** 2; });
  out.stats = {
    n, min: Math.min(...vals), max: Math.max(...vals), mean, first: vals[0], last: vals[n - 1],
    changePct: vals[0] !== 0 ? ((vals[n - 1] - vals[0]) / Math.abs(vals[0])) * 100 : null,
    slopePerStep: den === 0 ? 0 : num / den,
  };
  return out;
}

// ───────────────────────── renderers ─────────────────────────

const useStyles = makeStyles({
  hint: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere' },
  ganttRow: { display: 'grid', gridTemplateColumns: 'minmax(80px, 28%) minmax(0, 1fr)', alignItems: 'center', gap: tokens.spacingHorizontalS, paddingBottom: tokens.spacingVerticalXXS },
  ganttLabel: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  ganttTrack: { position: 'relative', height: tokens.spacingVerticalL, backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusSmall },
  ganttBar: { position: 'absolute', top: 0, bottom: 0, backgroundColor: tokens.colorBrandBackground, borderRadius: tokens.borderRadiusSmall },
  axis: { display: 'flex', justifyContent: 'space-between', color: tokens.colorNeutralForeground3, paddingTop: tokens.spacingVerticalXS },
  tableWrap: { overflow: 'auto', minWidth: 0 },
  num: { textAlign: 'right' },
  timelineList: { listStyle: 'none', margin: 0, padding: 0, borderLeft: `2px solid ${tokens.colorNeutralStroke2}` },
  timelineItem: { position: 'relative', paddingLeft: tokens.spacingHorizontalM, paddingBottom: tokens.spacingVerticalS },
  timelineDot: { position: 'absolute', left: '-6px', top: tokens.spacingVerticalXXS, width: '10px', height: '10px', borderRadius: tokens.borderRadiusCircular, backgroundColor: tokens.colorBrandBackground },
  stats: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS, paddingBottom: tokens.spacingVerticalXS },
});

const MISSING = (what: string) => <Caption1>{what}</Caption1>;
const fmtNum = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const fmtTime = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');

interface RenderProps { widget: SlateWidgetDef; columns: string[]; rows: unknown[][]; height: number }

export function VegaWidget({ widget, columns, rows, height }: RenderProps) {
  const plan = parseVegaSpec(widget.vegaSpec);
  if (!plan.ok) return <MessageBar intent="warning"><MessageBarBody>{plan.error}</MessageBarBody></MessageBar>;
  const recs = vegaRecords(columns, rows, plan);
  if (!Array.isArray(recs)) return <MessageBar intent="warning"><MessageBarBody>{recs.error}</MessageBarBody></MessageBar>;
  if (recs.length === 0) return MISSING('Query returned no rows.');
  return <LoomChart type={plan.chartType} rows={recs} height={height} />;
}

export function GanttWidget({ widget, columns, rows }: RenderProps) {
  const s = useStyles();
  const f = widget.fields || {};
  if (!f.task || !f.start || !f.end) return MISSING('Pick the Task, Start and End columns in the inspector.');
  const g = buildGantt(columns, rows, { task: f.task, start: f.start, end: f.end });
  if (g.bars.length === 0) return MISSING(g.skipped > 0 ? `No drawable tasks: ${g.skipped} row(s) had an unreadable or reversed start/end.` : 'Query returned no rows.');
  return (
    <div>
      {g.bars.map((b, i) => (
        <div key={i} className={s.ganttRow} title={`${b.label}: ${fmtTime(b.start)} to ${fmtTime(b.end)}`}>
          <Caption1 className={s.ganttLabel}>{b.label}</Caption1>
          <div className={s.ganttTrack}><div className={s.ganttBar} style={{ left: `${b.leftPct}%`, width: `${b.widthPct}%` }} data-gantt-bar={b.label} /></div>
        </div>
      ))}
      <div className={s.axis}><Caption1>{fmtTime(g.min)}</Caption1><Caption1>{fmtTime(g.max)}</Caption1></div>
      {g.skipped > 0 && <Caption1 className={s.hint}>{g.skipped} row(s) skipped: unreadable or reversed start/end.</Caption1>}
    </div>
  );
}

export function PivotWidget({ widget, columns, rows }: RenderProps) {
  const s = useStyles();
  const f = widget.fields || {};
  const agg = widget.pivotAgg || 'count';
  if (!f.row || !f.col || (agg !== 'count' && !f.value)) return MISSING(agg === 'count' ? 'Pick the Row and Column fields in the inspector.' : 'Pick the Row, Column and Value fields in the inspector.');
  const p = buildPivot(columns, rows, { row: f.row, col: f.col, value: f.value }, agg);
  if (p.rowKeys.length === 0) return MISSING('Query returned no rows, or a chosen column is not in the result.');
  return (
    <div>
      <div className={s.tableWrap}>
        <Table size="small" aria-label={`${widget.title} pivot`}>
          <TableHeader>
            <TableRow>
              <TableHeaderCell>{f.row} \ {f.col}</TableHeaderCell>
              {p.colKeys.map((c) => <TableHeaderCell key={c} className={s.num}>{c || '(blank)'}</TableHeaderCell>)}
              <TableHeaderCell className={s.num}>Total</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {p.rowKeys.map((rk) => (
              <TableRow key={rk}>
                <TableCell>{rk || '(blank)'}</TableCell>
                {p.colKeys.map((ck) => <TableCell key={ck} className={s.num}>{p.cells[rk][ck] === undefined ? '' : fmtNum(p.cells[rk][ck])}</TableCell>)}
                <TableCell className={s.num}><strong>{fmtNum(p.rowTotals[rk])}</strong></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {(p.truncatedRows > 0 || p.truncatedCols > 0) && <Caption1 className={s.hint}>Showing the first {MAX_PIVOT_ROWS} rows / {MAX_PIVOT_COLS} columns; {p.truncatedRows} row(s) and {p.truncatedCols} column(s) not shown.</Caption1>}
    </div>
  );
}

export function TimelineWidget({ widget, columns, rows }: RenderProps) {
  const s = useStyles();
  const f = widget.fields || {};
  if (!f.time) return MISSING('Pick the Time column in the inspector.');
  const t = buildTimeline(columns, rows, { time: f.time, label: f.label, detail: f.detail });
  if (t.events.length === 0) return MISSING(t.skipped > 0 ? `No events: ${t.skipped} row(s) had an unreadable time.` : 'Query returned no rows.');
  return (
    <div>
      <ul className={s.timelineList} aria-label={widget.title}>
        {t.events.map((e, i) => (
          <li key={i} className={s.timelineItem}>
            <span className={s.timelineDot} aria-hidden />
            <Caption1 className={s.hint}>{fmtTime(e.time)}</Caption1>
            <div><strong>{e.label}</strong></div>
            {e.detail && <Caption1 className={s.hint}>{e.detail}</Caption1>}
          </li>
        ))}
      </ul>
      {t.skipped > 0 && <Caption1 className={s.hint}>{t.skipped} row(s) skipped: unreadable time.</Caption1>}
    </div>
  );
}

export function TimeSeriesWidget({ widget, columns, rows, height }: RenderProps) {
  const s = useStyles();
  const f = widget.fields || {};
  if (!f.time || !f.value) return MISSING('Pick the Time and Value columns in the inspector.');
  const m = analyzeSeries(columns, rows, { time: f.time, value: f.value }, widget.tsWindow ?? 3);
  if (!m.stats) return MISSING(m.skipped > 0 ? `No usable points: ${m.skipped} row(s) had an unreadable time or non-numeric value.` : 'Query returned no rows.');
  const maKey = `Moving avg (${m.window})`;
  const recs = m.points.map((p) => ({ [f.time!]: fmtTime(p.time), [f.value!]: p.value, ...(p.ma !== null ? { [maKey]: p.ma } : {}) }));
  const st = m.stats;
  return (
    <div>
      <div className={s.stats}>
        <Badge appearance="tint">n {st.n}</Badge>
        <Badge appearance="tint">min {fmtNum(st.min)}</Badge>
        <Badge appearance="tint">max {fmtNum(st.max)}</Badge>
        <Badge appearance="tint">mean {fmtNum(st.mean)}</Badge>
        <Badge appearance="tint" color={st.slopePerStep > 0 ? 'success' : st.slopePerStep < 0 ? 'danger' : 'informative'}>trend {st.slopePerStep > 0 ? '+' : ''}{fmtNum(st.slopePerStep)}/step</Badge>
        {st.changePct !== null && <Badge appearance="tint">change {fmtNum(st.changePct)}%</Badge>}
      </div>
      <LoomChart type="line" rows={recs} height={Math.max(100, height - 40)} />
      {m.skipped > 0 && <Caption1 className={s.hint}>{m.skipped} row(s) skipped: unreadable time or non-numeric value.</Caption1>}
    </div>
  );
}
