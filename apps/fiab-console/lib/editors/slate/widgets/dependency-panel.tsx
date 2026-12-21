'use client';

/**
 * Slate dependency / debug inspector (#4368). Two parts:
 *
 *  1. DEPENDENCIES: widget -> query -> variables, computed statically from the
 *     app definition (`buildDependencies`), including what each widget WRITES
 *     (an input's bound variable, a setVariable / writeBack interaction) and
 *     references that do not resolve (a deleted query, an undefined {{var}}).
 *  2. PER-WIDGET LOAD: status, rows, server time, round-trip time and the full
 *     error text, read from the same results `runPreview` fills in.
 *
 * Plus the generate / publish history the parent item state already carries.
 */

import { Badge, Body1, Caption1, Subtitle2, Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, makeStyles, tokens } from '@fluentui/react-components';
import { Bug20Regular } from '@fluentui/react-icons';
import type { SlateQueryDef, SlateRunResult, SlateVariable, SlateWidgetDef } from '../slate-app-builder';
import { varRefs } from '../slate-interpolation';

export interface DependencyRow {
  widgetId: string;
  widgetTitle: string;
  kind: string;
  queryId?: string;
  queryName?: string;
  /** The widget names a queryId that no longer exists. */
  queryMissing: boolean;
  /** Variable names the bound query reads ({{name}} in its path / SQL / KQL). */
  reads: string[];
  /** Variable names the widget itself reads (text content, toast message). */
  widgetReads: string[];
  /** Variable names the widget writes (bound input, setVariable / writeBack interactions). */
  writes: string[];
  /** Names referenced above that no Variables-panel entry defines. */
  undefinedVars: string[];
}

function queryText(q: SlateQueryDef): string {
  return q.type === 'rest-dab' ? (q.path || '') : q.type === 'kql' ? (q.kql || '') : (q.sql || '');
}

export function buildDependencies(widgets: SlateWidgetDef[], queries: SlateQueryDef[], variables: SlateVariable[]): DependencyRow[] {
  const nameOf = (id?: string) => variables.find((v) => v.id === id)?.name;
  return widgets.map((w) => {
    const q = w.queryId ? queries.find((x) => x.id === w.queryId) : undefined;
    const legacy = !w.queryId && w.query ? w.query : '';
    const reads = q ? varRefs(queryText(q)) : varRefs(legacy);
    const widgetReads = [...varRefs(w.text), ...varRefs(w.toastMessage)].filter((n, i, a) => a.indexOf(n) === i);
    const writes: string[] = [];
    const add = (n?: string) => { if (n && !writes.includes(n)) writes.push(n); };
    add(nameOf(w.variableId));
    for (const ix of w.interactions || []) {
      if (ix.effect === 'setVariable') add(nameOf(ix.targetVariableId));
    }
    const defined = new Set(variables.map((v) => v.name));
    const undefinedVars = [...reads, ...widgetReads].filter((n, i, a) => !defined.has(n) && a.indexOf(n) === i);
    return {
      widgetId: w.id, widgetTitle: w.title, kind: w.kind,
      queryId: w.queryId, queryName: q?.name,
      queryMissing: !!(w.queryId && !q),
      reads, widgetReads, writes, undefinedVars,
    };
  });
}

export type LoadStatus = 'unbound' | 'not-run' | 'loading' | 'ok' | 'error' | 'gate';

export function loadStatus(w: SlateWidgetDef, r?: SlateRunResult): LoadStatus {
  if (!w.queryId && !w.query) return 'unbound';
  if (!r) return 'not-run';
  if (r.loading) return 'loading';
  if (r.gate) return 'gate';
  if (r.error) return 'error';
  return r.columns ? 'ok' : 'not-run';
}

const STATUS_LABEL: Record<LoadStatus, string> = { unbound: 'No query', 'not-run': 'Not run', loading: 'Running', ok: 'OK', error: 'Error', gate: 'Needs config' };

const useStyles = makeStyles({
  section: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0,
    padding: tokens.spacingVerticalL, borderRadius: tokens.borderRadiusXLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
  },
  head: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' },
  icon: {
    display: 'flex', alignItems: 'center', justifyContent: 'center', width: '32px', height: '32px',
    borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground1, flexShrink: 0,
  },
  hint: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere' },
  wrap: { overflow: 'auto', minWidth: 0, borderRadius: tokens.borderRadiusMedium, border: `1px solid ${tokens.colorNeutralStroke2}` },
  chips: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXXS, minWidth: 0 },
  err: { color: tokens.colorPaletteRedForeground1, overflowWrap: 'anywhere' },
  history: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalL },
});

function Chips({ names, color }: { names: string[]; color?: 'brand' | 'danger' | 'informative' }) {
  const s = useStyles();
  if (names.length === 0) return <Caption1 className={s.hint}>none</Caption1>;
  return <div className={s.chips}>{names.map((n) => <Badge key={n} size="small" appearance="tint" color={color || 'informative'}>{n}</Badge>)}</div>;
}

const fmtWhen = (iso?: string): string => {
  if (!iso) return 'never';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : iso;
};

export interface DependencyPanelProps {
  widgets: SlateWidgetDef[];
  queries: SlateQueryDef[];
  variables: SlateVariable[];
  results: Record<string, SlateRunResult>;
  lastGeneratedAt?: string;
  lastPublishedAt?: string;
}

export function DependencyPanel({ widgets, queries, variables, results, lastGeneratedAt, lastPublishedAt }: DependencyPanelProps) {
  const s = useStyles();
  const deps = buildDependencies(widgets, queries, variables);
  return (
    <div className={s.section} aria-label="Dependencies and debug">
      <div className={s.head}>
        <span className={s.icon}><Bug20Regular /></span>
        <div>
          <Subtitle2>Dependencies and debug</Subtitle2>
          <Caption1 as="p" block className={s.hint}>What each widget reads and writes, and how its last Preview run went. Run Preview to fill in timings.</Caption1>
        </div>
      </div>

      <div className={s.history}>
        <Body1>Last generated: <strong>{fmtWhen(lastGeneratedAt)}</strong></Body1>
        <Body1>Last published: <strong>{fmtWhen(lastPublishedAt)}</strong></Body1>
      </div>

      {widgets.length === 0 ? (
        <Caption1 className={s.hint}>No widgets yet.</Caption1>
      ) : (
        <div className={s.wrap}>
          <Table size="small" aria-label="Widget dependencies and load">
            <TableHeader>
              <TableRow>
                <TableHeaderCell>Widget</TableHeaderCell>
                <TableHeaderCell>Query</TableHeaderCell>
                <TableHeaderCell>Reads</TableHeaderCell>
                <TableHeaderCell>Writes</TableHeaderCell>
                <TableHeaderCell>Status</TableHeaderCell>
                <TableHeaderCell>Rows</TableHeaderCell>
                <TableHeaderCell>Server ms</TableHeaderCell>
                <TableHeaderCell>Round trip ms</TableHeaderCell>
                <TableHeaderCell>Error</TableHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {widgets.map((w, i) => {
                const d = deps[i];
                const r = results[w.id];
                const st = loadStatus(w, r);
                const err = r?.error || (r?.gate ? `${r.gate.reason} ${r.gate.remediation}` : '');
                return (
                  <TableRow key={w.id} data-widget-row={w.id}>
                    <TableCell>{w.title} <Caption1 className={s.hint}>({w.kind})</Caption1></TableCell>
                    <TableCell>
                      {d.queryMissing ? <Badge size="small" color="danger" appearance="tint">missing: {d.queryId}</Badge>
                        : d.queryName ? d.queryName : (w.query ? <Caption1 className={s.hint}>legacy {w.query}</Caption1> : <Caption1 className={s.hint}>none</Caption1>)}
                    </TableCell>
                    <TableCell>
                      <Chips names={[...d.reads, ...d.widgetReads.filter((n) => !d.reads.includes(n))].filter((n) => !d.undefinedVars.includes(n))} />
                      {d.undefinedVars.length > 0 && <Chips names={d.undefinedVars.map((n) => `${n} (undefined)`)} color="danger" />}
                    </TableCell>
                    <TableCell><Chips names={d.writes} color="brand" /></TableCell>
                    <TableCell><Badge size="small" appearance="tint" color={st === 'error' ? 'danger' : st === 'gate' ? 'warning' : st === 'ok' ? 'success' : 'informative'}>{STATUS_LABEL[st]}</Badge></TableCell>
                    <TableCell>{r?.rowCount ?? ''}</TableCell>
                    <TableCell>{typeof r?.executionMs === 'number' ? r.executionMs : ''}</TableCell>
                    <TableCell>{typeof r?.clientMs === 'number' ? r.clientMs : ''}</TableCell>
                    <TableCell>{err ? <Caption1 className={s.err}>{err}</Caption1> : ''}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
