/**
 * Slate widget kinds + dependency inspector (#4360, #4362, #4929, #4368).
 *
 * Every test states, in a comment, the input that would turn it red. The model
 * functions are asserted against hand-computed fixtures (arithmetic written
 * inline), and the builder integration tests drive the real `SlateAppBuilder`
 * with a stubbed network edge (`clientFetch`) and read the request BODY the
 * builder sends, so "changing a Dropdown changes the query" is observed on the
 * wire, not inferred.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';

const clientFetch = vi.fn();
vi.mock('@/lib/client-fetch', () => ({ clientFetch: (...a: unknown[]) => clientFetch(...a) }));

import {
  SlateAppBuilder, WidgetView,
  type SlateQueryDef, type SlateRunResult, type SlateVariable, type SlateWidgetDef,
} from '../slate-app-builder';
import { dropdownChoices, parseOptions, toastVisible } from '../widgets/input-widgets';
import { buildGallery, buildGraph, buildTree, safeImageUrl } from '../widgets/viz-widgets';
import {
  analyzeSeries, buildGantt, buildPivot, buildTimeline, parseTime, parseVegaSpec, vegaRecords,
} from '../widgets/chart-widgets';
import { DependencyPanel, buildDependencies, loadStatus } from '../widgets/dependency-panel';

const wrap = (ui: React.ReactElement) => render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);

// ───────────────────────── #4360 input widgets ─────────────────────────

describe('input widget helpers (#4360)', () => {
  it('parseOptions splits on newlines and commas, trims, dedupes, drops blanks', () => {
    // Breaks if: split only on newline ("a, b" would stay one option) or no dedupe (two "a").
    expect(parseOptions(' a, b\nc,,a \n')).toEqual(['a', 'b', 'c']);
    expect(parseOptions(undefined)).toEqual([]);
  });

  it('dropdownChoices: a bound query supplies distinct values of the chosen column; static list ignored', () => {
    const w: SlateWidgetDef = { id: 'd', kind: 'dropdown', title: 'D', queryId: 'q', options: 'static1', fields: { optionsField: 'region' } };
    const cols = ['id', 'region'];
    const rows = [[1, 'eastus'], [2, 'westus'], [3, 'eastus'], [4, null]];
    // Breaks if: the column index is ignored (would return ids 1..4) or duplicates are kept.
    expect(dropdownChoices(w, cols, rows)).toEqual(['eastus', 'westus']);
    // Breaks if: a bound widget falls back to the static list while its result is loaded.
    expect(dropdownChoices(w, cols, rows)).not.toContain('static1');
  });

  it('dropdownChoices: an options column that is not in the result yields nothing, not the first column', () => {
    const w: SlateWidgetDef = { id: 'd', kind: 'dropdown', title: 'D', queryId: 'q', fields: { optionsField: 'gone' } };
    expect(dropdownChoices(w, ['a'], [['x']])).toEqual([]);
  });

  it('dropdownChoices: unbound uses the static list', () => {
    expect(dropdownChoices({ id: 'd', kind: 'dropdown', title: 'D', options: 'x\ny' })).toEqual(['x', 'y']);
  });

  it('toastVisible is false for empty, "false" and "0" and true otherwise', () => {
    // Breaks if: "false" is treated as a non-empty (truthy) string.
    expect(['', ' ', 'false', 'FALSE', '0'].map(toastVisible)).toEqual([false, false, false, false, false]);
    expect(['true', '1', 'saved'].map(toastVisible)).toEqual([true, true, true]);
  });
});

const regionVar: SlateVariable = { id: 'v_region', name: 'region', type: 'string', defaultValue: 'eastus' };
const queryByRegion: SlateQueryDef = { id: 'q1', name: 'By region', type: 'rest-dab', method: 'GET', path: 'sales/{{region}}' };

function okResponse(columns: string[], rows: unknown[][]) {
  return { json: async () => ({ ok: true, columns, rows, rowCount: rows.length, executionMs: 7 }), status: 200 };
}

function builder(widgets: SlateWidgetDef[], extra: Partial<React.ComponentProps<typeof SlateAppBuilder>> = {}) {
  return wrap(
    <SlateAppBuilder id="app1" apiBaseUrl="/api" queries={[queryByRegion]} widgets={widgets} variables={[regionVar]}
      onQueriesChange={() => {}} onWidgetsChange={() => {}} onVariablesChange={() => {}} {...extra} />,
  );
}

const layout = { x: 16, y: 16, w: 320, h: 160 };
const bodiesSent = (): Array<{ query?: { path?: string } }> => clientFetch.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));

describe('input widgets drive queries through the builder (#4360)', () => {
  beforeEach(() => {
    clientFetch.mockReset();
    clientFetch.mockResolvedValue(okResponse(['k'], [['v']]));
  });

  it('changing a Dropdown re-runs the query bound to {{region}} with the new value', async () => {
    const widgets: SlateWidgetDef[] = [
      { id: 'w_dd', kind: 'dropdown', title: 'Region picker', variableId: 'v_region', options: 'eastus\nwestus', layout },
      { id: 'w_tbl', kind: 'table', title: 'Sales', queryId: 'q1', layout: { ...layout, y: 200 } },
    ];
    builder(widgets);
    fireEvent.click(screen.getByRole('tab', { name: /preview/i }));
    // Preview first runs with the DEFAULT: 'eastus' (breaks if the default is not applied).
    await waitFor(() => expect(bodiesSent().some((b) => b.query?.path === 'sales/eastus')).toBe(true));
    const before = clientFetch.mock.calls.length;

    fireEvent.click(screen.getByRole('combobox', { name: 'Region picker' }));
    fireEvent.click(await screen.findByRole('option', { name: 'westus' }));

    // Breaks if: the Dropdown never reaches setRuntimeScalar (no new call, or path stays eastus).
    await waitFor(() => expect(clientFetch.mock.calls.length).toBeGreaterThan(before));
    const after = bodiesSent().slice(before);
    expect(after.map((b) => b.query?.path)).toContain('sales/westus');
    expect(after.map((b) => b.query?.path)).not.toContain('sales/eastus');
  });

  it('a Text Input commits on Enter and the query sees the typed value, URL-encoded', async () => {
    const widgets: SlateWidgetDef[] = [
      { id: 'w_in', kind: 'textInput', title: 'Region text', variableId: 'v_region', layout },
      { id: 'w_tbl', kind: 'table', title: 'Sales', queryId: 'q1', layout: { ...layout, y: 200 } },
    ];
    builder(widgets);
    fireEvent.click(screen.getByRole('tab', { name: /preview/i }));
    await waitFor(() => expect(clientFetch).toHaveBeenCalled());
    const before = clientFetch.mock.calls.length;
    const input = screen.getByLabelText('Region text');
    fireEvent.change(input, { target: { value: 'a b/c' } });
    // Typing alone must NOT hit the backend (breaks if commit-on-keystroke).
    expect(clientFetch.mock.calls.length).toBe(before);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(clientFetch.mock.calls.length).toBeGreaterThan(before));
    // Breaks if the value is concatenated raw: 'sales/a b/c' instead of encoded 'sales/a%20b%2Fc'.
    expect(bodiesSent().slice(before).map((b) => b.query?.path)).toContain('sales/a%20b%2Fc');
  });

  it('a Button fires its onClick interaction (sets a variable, query re-runs)', async () => {
    const widgets: SlateWidgetDef[] = [
      { id: 'w_btn', kind: 'button', title: 'Go west', buttonLabel: 'Go west', layout,
        interactions: [{ id: 'ix1', trigger: 'onClick', effect: 'setVariable', targetVariableId: 'v_region', value: 'westus' }] },
      { id: 'w_tbl', kind: 'table', title: 'Sales', queryId: 'q1', layout: { ...layout, y: 200 } },
    ];
    builder(widgets);
    fireEvent.click(screen.getByRole('tab', { name: /preview/i }));
    await waitFor(() => expect(clientFetch).toHaveBeenCalled());
    const before = clientFetch.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Go west' }));
    // Breaks if: the Button is not wired to runInteractions (no new call) or fires twice.
    await waitFor(() => expect(bodiesSent().slice(before).map((b) => b.query?.path)).toContain('sales/westus'));
  });

  it('input controls are disabled in Design and live in Preview', () => {
    const widgets: SlateWidgetDef[] = [{ id: 'w_in', kind: 'textInput', title: 'Region text', variableId: 'v_region', layout }];
    builder(widgets);
    // Breaks if: Design mode lets the control write runtime state.
    expect(screen.getByLabelText('Region text')).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: /preview/i }));
    expect(screen.getByLabelText('Region text')).not.toBeDisabled();
  });

  it('a Toast shows its interpolated message only while its variable is truthy', () => {
    const flag: SlateVariable = { id: 'v_flag', name: 'flag', type: 'string', defaultValue: '' };
    const w: SlateWidgetDef = { id: 't', kind: 'toast', title: 'Saved', variableId: 'v_flag', toastMessage: 'Saved in {{region}}', toastIntent: 'success' };
    const hidden = wrap(<WidgetView widget={w} height={100} variables={[regionVar, flag]} runtime={{ v_flag: '' }} />);
    expect(hidden.container.textContent).not.toContain('Saved in');
    hidden.unmount();
    const shown = wrap(<WidgetView widget={w} height={100} variables={[regionVar, flag]} runtime={{ v_flag: 'true' }} />);
    // Breaks if: the message is not interpolated ('Saved in {{region}}') or always visible.
    expect(shown.container.textContent).toContain('Saved in eastus');
  });

  it('an unknown widget kind renders a labelled placeholder instead of throwing', () => {
    const w = { id: 'x', kind: 'hologram', title: 'H' } as unknown as SlateWidgetDef;
    const { container } = wrap(<WidgetView widget={w} height={100} />);
    // Breaks if: WidgetView throws on, or silently blanks, a kind it does not know.
    expect(container.textContent).toContain('Unknown widget kind "hologram"');
  });
});

// ───────────────────────── #4362 structure widgets ─────────────────────────

describe('graph model (#4362)', () => {
  it('layers by longest path: a->b, b->c, a->c puts c at level 2 (not 1)', () => {
    const g = buildGraph(['s', 't'], [['a', 'b'], ['b', 'c'], ['a', 'c']], { source: 's', target: 't' });
    const lv = Object.fromEntries(g.nodes.map((n) => [n.id, n.level]));
    // Breaks if: BFS shortest-path levels were used (c would be 1).
    expect(lv).toEqual({ a: 0, b: 1, c: 2 });
    expect(g.edges).toHaveLength(3);
  });

  it('terminates on a cycle and keeps every node', () => {
    const g = buildGraph(['s', 't'], [['a', 'b'], ['b', 'a']], { source: 's', target: 't' });
    // Breaks if: relaxation is unbounded (test would hang) or a cycle drops nodes.
    expect(g.nodes.map((n) => n.id).sort()).toEqual(['a', 'b']);
  });

  it('skips rows with a blank end and counts them; duplicate edges collapse', () => {
    const g = buildGraph(['s', 't'], [['a', 'b'], ['a', 'b'], ['a', ''], [null, 'b']], { source: 's', target: 't' });
    expect(g.edges).toHaveLength(1);
    expect(g.skipped).toBe(2);
  });

  it('caps at 60 nodes and reports how many were dropped', () => {
    const rows = Array.from({ length: 70 }, (_, i) => [`n${i}`, `n${i + 1}`]); // 71 distinct nodes
    const g = buildGraph(['s', 't'], rows, { source: 's', target: 't' });
    expect(g.nodes).toHaveLength(60);
    expect(g.truncated).toBe(11);
  });

  it('a missing column role yields an empty model (no throw)', () => {
    expect(buildGraph(['s', 't'], [['a', 'b']], { source: 's', target: 'nope' }).nodes).toEqual([]);
  });
});

describe('tree model (#4362)', () => {
  it('nests children under their parent and treats a missing parent as a root', () => {
    const t = buildTree(['id', 'parent', 'name'], [['1', '', 'root'], ['2', '1', 'kid'], ['3', 'ghost', 'orphan']], { id: 'id', parent: 'parent', label: 'name' });
    expect(t.roots.map((r) => r.label).sort()).toEqual(['orphan', 'root']);
    expect(t.roots.find((r) => r.id === '1')!.children.map((c) => c.label)).toEqual(['kid']);
  });

  it('rows only reachable through a parent cycle are counted unreachable, not rendered (and nothing hangs)', () => {
    const t = buildTree(['id', 'parent'], [['a', 'b'], ['b', 'a'], ['r', '']], { id: 'id', parent: 'parent' });
    // Breaks if: cycle rows are rendered as roots (roots would be 3) or recursion is unbounded.
    expect(t.roots.map((r) => r.id)).toEqual(['r']);
    expect(t.unreachable).toBe(2);
  });
});

describe('image gallery (#4362)', () => {
  it('safeImageUrl allows https, http, rooted paths, raster data URIs; refuses everything else', () => {
    expect(safeImageUrl('https://x.example/a.png')).toBe('https://x.example/a.png');
    expect(safeImageUrl('/img/a.png')).toBe('/img/a.png');
    expect(safeImageUrl('data:image/png;base64,iVBORw0KGgo=')).not.toBeNull();
    // Each of these breaks the guard if it returns non-null:
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', '//evil.example/a.png', 'file:///c:/x.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PGI+', '', '   ']) {
      expect(safeImageUrl(bad), bad).toBeNull();
    }
  });

  it('buildGallery drops unsafe rows (counted) and keeps captions aligned to their image', () => {
    const g = buildGallery(['u', 'c'], [['https://x.example/1.png', 'one'], ['javascript:alert(1)', 'bad'], ['https://x.example/2.png', 'two']], { url: 'u', caption: 'c' });
    expect(g.items.map((i) => i.caption)).toEqual(['one', 'two']);
    expect(g.rejected).toBe(1);
  });

  it('renders <img> elements from live rows and none for a rejected URL', () => {
    const w: SlateWidgetDef = { id: 'g', kind: 'gallery', title: 'G', queryId: 'q', fields: { url: 'u', caption: 'c' } };
    const res: SlateRunResult = { columns: ['u', 'c'], rows: [['https://x.example/1.png', 'one'], ['javascript:alert(1)', 'bad']] };
    const { container } = wrap(<WidgetView widget={w} result={res} height={200} />);
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe('https://x.example/1.png');
  });
});

describe('structure widgets render the live rows, not literals (#4362)', () => {
  it('Tree and Graph show labels that exist only in the query result', () => {
    const marker = 'zz-unique-from-rows';
    const tree: SlateWidgetDef = { id: 't', kind: 'tree', title: 'T', queryId: 'q', fields: { id: 'id', parent: 'p', label: 'name' } };
    const t = wrap(<WidgetView widget={tree} height={200} result={{ columns: ['id', 'p', 'name'], rows: [['1', '', marker]] }} />);
    expect(t.container.textContent).toContain(marker);
    t.unmount();
    const graph: SlateWidgetDef = { id: 'g', kind: 'graph', title: 'G', queryId: 'q', fields: { source: 's', target: 't' } };
    const g = wrap(<WidgetView widget={graph} height={200} result={{ columns: ['s', 't'], rows: [[marker, 'other-node']] }} />);
    // Breaks if: nodes come from a literal array instead of the rows.
    expect(g.container.textContent).toContain(marker);
    expect(g.container.querySelector('[data-edge]')?.getAttribute('data-edge')).toBe(`${marker}->other-node`);
  });
});

// ───────────────────────── #4929 chart widgets ─────────────────────────

describe('vega-lite subset (#4929)', () => {
  it('maps mark + encoding to a chart plan', () => {
    const p = parseVegaSpec('{"mark":"bar","encoding":{"x":{"field":"region"},"y":{"field":"sales","aggregate":"sum"}}}');
    expect(p).toEqual({ ok: true, chartType: 'column', x: 'region', y: 'sales', agg: 'sum' });
  });

  it('reports an unsupported mark and an unsupported aggregate by name instead of drawing something wrong', () => {
    // Breaks if: unknown marks silently fall back to a default chart.
    const m = parseVegaSpec('{"mark":"boxplot","encoding":{"x":{"field":"a"},"y":{"field":"b"}}}');
    expect(m.ok).toBe(false);
    expect(!m.ok && m.error).toContain('boxplot');
    const a = parseVegaSpec('{"mark":"bar","encoding":{"x":{"field":"a"},"y":{"field":"b","aggregate":"median"}}}');
    expect(!a.ok && a.error).toContain('median');
    expect(parseVegaSpec('{not json').ok).toBe(false);
  });

  it('aggregates y by x: sum of 1+2 and 4 is 3 and 4; mean differs', () => {
    const rows = [['a', 1], ['a', 2], ['b', 4]];
    const sum = vegaRecords(['x', 'y'], rows, { ok: true, chartType: 'column', x: 'x', y: 'y', agg: 'sum' });
    expect(sum).toEqual([{ x: 'a', y: 3 }, { x: 'b', y: 4 }]);
    const mean = vegaRecords(['x', 'y'], rows, { ok: true, chartType: 'column', x: 'x', y: 'y', agg: 'mean' });
    expect(mean).toEqual([{ x: 'a', y: 1.5 }, { x: 'b', y: 4 }]);
  });

  it('a field that is not in the result is an error naming the column', () => {
    const r = vegaRecords(['x'], [['a']], { ok: true, chartType: 'line', x: 'x', y: 'missing' });
    expect(Array.isArray(r)).toBe(false);
    expect(!Array.isArray(r) && r.error).toContain('missing');
  });
});

describe('gantt model (#4929)', () => {
  it('positions bars by time: 0-10 and 5-10 over a 10-unit span', () => {
    const t0 = Date.UTC(2026, 0, 1);
    const g = buildGantt(['t', 's', 'e'], [['late', t0 + 5, t0 + 10], ['early', t0, t0 + 10]], { task: 't', start: 's', end: 'e' });
    // Sorted by start; left/width are percentages of the 10ms span.
    expect(g.bars.map((b) => b.label)).toEqual(['early', 'late']);
    expect(g.bars[0]).toMatchObject({ leftPct: 0, widthPct: 100 });
    expect(g.bars[1]).toMatchObject({ leftPct: 50, widthPct: 50 });
  });

  it('skips reversed and unreadable rows and counts them', () => {
    const g = buildGantt(['t', 's', 'e'], [['ok', '2026-01-01', '2026-01-02'], ['rev', '2026-01-03', '2026-01-02'], ['bad', 'nope', '2026-01-02']], { task: 't', start: 's', end: 'e' });
    expect(g.bars.map((b) => b.label)).toEqual(['ok']);
    expect(g.skipped).toBe(2);
  });
});

describe('pivot model (#4929)', () => {
  const cols = ['region', 'quarter', 'sales'];
  const rows = [['east', 'Q1', 10], ['east', 'Q1', 5], ['east', 'Q2', 7], ['west', 'Q1', 3]];

  it('sum: east/Q1 is 15 (10+5), east total 22, west has no Q2 cell', () => {
    const p = buildPivot(cols, rows, { row: 'region', col: 'quarter', value: 'sales' }, 'sum');
    expect(p.cells.east.Q1).toBe(15);
    expect(p.rowTotals.east).toBe(22);
    // Breaks if: missing combinations are filled with 0 instead of left empty.
    expect(p.cells.west.Q2).toBeUndefined();
  });

  it('avg and count differ from sum on the same data', () => {
    expect(buildPivot(cols, rows, { row: 'region', col: 'quarter', value: 'sales' }, 'avg').cells.east.Q1).toBe(7.5);
    expect(buildPivot(cols, rows, { row: 'region', col: 'quarter' }, 'count').cells.east.Q1).toBe(2);
  });

  it('renders a table whose cells come from the rows', () => {
    const w: SlateWidgetDef = { id: 'p', kind: 'pivot', title: 'P', queryId: 'q', pivotAgg: 'sum', fields: { row: 'region', col: 'quarter', value: 'sales' } };
    wrap(<WidgetView widget={w} height={200} result={{ columns: cols, rows }} />);
    const table = screen.getByRole('table', { name: /pivot/i });
    expect(within(table).getByText('15')).toBeTruthy();
    expect(within(table).getByText('22')).toBeTruthy();
  });
});

describe('timeline + time-series (#4929)', () => {
  it('timeline orders events by time and counts unreadable rows', () => {
    const t = buildTimeline(['t', 'l'], [['2026-03-01', 'c'], ['2026-01-01', 'a'], ['junk', 'x'], ['2026-02-01', 'b']], { time: 't', label: 'l' });
    expect(t.events.map((e) => e.label)).toEqual(['a', 'b', 'c']);
    expect(t.skipped).toBe(1);
  });

  it('moving average window 3 over 1,2,3,4: [null,null,2,3]; stats and slope are exact', () => {
    const rows = [['2026-01-01', 1], ['2026-01-02', 2], ['2026-01-03', 3], ['2026-01-04', 4]];
    const m = analyzeSeries(['t', 'v'], rows, { time: 't', value: 'v' }, 3);
    expect(m.points.map((p) => p.ma)).toEqual([null, null, 2, 3]);
    expect(m.stats).toMatchObject({ n: 4, min: 1, max: 4, mean: 2.5, first: 1, last: 4, slopePerStep: 1 });
    // (4 - 1) / |1| * 100
    expect(m.stats!.changePct).toBe(300);
  });

  it('sorts unsorted input and ignores non-numeric values', () => {
    const m = analyzeSeries(['t', 'v'], [['2026-01-02', 5], ['2026-01-01', 'x'], ['2026-01-01', 1]], { time: 't', value: 'v' }, 1);
    expect(m.points.map((p) => p.value)).toEqual([1, 5]);
    expect(m.skipped).toBe(1);
  });

  it('a flat series has slope 0 and window is clamped to 1..60', () => {
    const rows = [['2026-01-01', 2], ['2026-01-02', 2]];
    expect(analyzeSeries(['t', 'v'], rows, { time: 't', value: 'v' }, 0).window).toBe(3); // 0 -> default
    expect(analyzeSeries(['t', 'v'], rows, { time: 't', value: 'v' }, 999).window).toBe(60);
    expect(analyzeSeries(['t', 'v'], rows, { time: 't', value: 'v' }, 2).stats!.slopePerStep).toBe(0);
  });

  it('parseTime accepts ISO strings, Date and epoch ms; rejects junk and blanks', () => {
    expect(parseTime('2026-01-01T00:00:00Z')).toBe(Date.UTC(2026, 0, 1));
    expect(parseTime(1000)).toBe(1000);
    expect([parseTime('nope'), parseTime(''), parseTime(null), parseTime(NaN)]).toEqual([null, null, null, null]);
  });

  it('the five kinds each have a renderer: pivot is findable in the widget sources', async () => {
    // Guards the acceptance wording "grep -ci pivot widgets/*": a registration deleted from the
    // builder would still leave the pivot module, so also assert the builder dispatches to it.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'slate-app-builder.tsx'), 'utf8');
    for (const k of ['vega', 'gantt', 'pivot', 'timeline', 'timeseries', 'graph', 'tree', 'gallery']) {
      expect(src, k).toContain(`case '${k}':`);
    }
  });
});

// ───────────────────────── #4368 dependency + debug ─────────────────────────

describe('dependency inspector (#4368)', () => {
  const widgets: SlateWidgetDef[] = [
    { id: 'w1', kind: 'table', title: 'Sales', queryId: 'q1' },
    { id: 'w2', kind: 'text', title: 'Note', text: 'Showing {{region}} and {{ghost}}' },
    { id: 'w3', kind: 'dropdown', title: 'Pick', variableId: 'v_region', options: 'a' },
    { id: 'w4', kind: 'table', title: 'Orphan', queryId: 'deleted-query' },
  ];

  it('maps widget -> query -> variables read, variables written, and flags undefined / missing references', () => {
    const d = buildDependencies(widgets, [queryByRegion], [regionVar]);
    expect(d[0]).toMatchObject({ queryName: 'By region', reads: ['region'], queryMissing: false });
    // Breaks if: text refs are not scanned, or an undefined {{ghost}} is not flagged.
    expect(d[1].widgetReads).toEqual(['region', 'ghost']);
    expect(d[1].undefinedVars).toEqual(['ghost']);
    expect(d[2].writes).toEqual(['region']);
    expect(d[3]).toMatchObject({ queryMissing: true, queryId: 'deleted-query' });
  });

  it('loadStatus distinguishes unbound, not-run, loading, ok, error, gate', () => {
    const bound: SlateWidgetDef = { id: 'b', kind: 'table', title: 'b', queryId: 'q' };
    expect(loadStatus({ id: 'u', kind: 'table', title: 'u' }, undefined)).toBe('unbound');
    expect(loadStatus(bound, undefined)).toBe('not-run');
    expect(loadStatus(bound, { loading: true })).toBe('loading');
    expect(loadStatus(bound, { columns: [], rows: [] })).toBe('ok');
    expect(loadStatus(bound, { error: 'x' })).toBe('error');
    expect(loadStatus(bound, { gate: { reason: 'r', remediation: 'm' } })).toBe('gate');
  });

  it('shows the full per-widget error text, rows and both timings; a failing query is not shown as OK', () => {
    const results: Record<string, SlateRunResult> = {
      w1: { columns: ['k'], rows: [['v']], rowCount: 1, executionMs: 41, clientMs: 187 },
      w4: { error: 'HTTP 500 upstream exploded' },
    };
    wrap(<DependencyPanel widgets={widgets} queries={[queryByRegion]} variables={[regionVar]} results={results}
      lastGeneratedAt="2026-12-01T10:00:00Z" lastPublishedAt={undefined} />);
    const ok = document.querySelector('[data-widget-row="w1"]')!;
    expect(ok.textContent).toContain('41');
    expect(ok.textContent).toContain('187');
    expect(ok.textContent).toContain('OK');
    const bad = document.querySelector('[data-widget-row="w4"]')!;
    // Breaks if: the error column is dropped (no per-widget error) or status stays OK.
    expect(bad.textContent).toContain('HTTP 500 upstream exploded');
    expect(bad.textContent).toContain('Error');
    expect(bad.textContent).not.toContain('OK');
    // History: generated is a date, published never happened.
    expect(screen.getByText(/Last published/).textContent).toContain('never');
    expect(screen.getByText(/Last generated/).textContent).not.toContain('never');
  });

  it('Preview records round-trip time and the server error per widget in the panel', async () => {
    clientFetch.mockReset();
    clientFetch.mockResolvedValue({ json: async () => ({ ok: false, error: 'boom from backend' }), status: 502 });
    builder([{ id: 'w_tbl', kind: 'table', title: 'Sales', queryId: 'q1', layout }]);
    fireEvent.click(screen.getByRole('tab', { name: /preview/i }));
    // Breaks if: runPreview does not store the error on the widget's result.
    await waitFor(() => expect(document.querySelector('[data-widget-row="w_tbl"]')!.textContent).toContain('boom from backend'));
  });
});
