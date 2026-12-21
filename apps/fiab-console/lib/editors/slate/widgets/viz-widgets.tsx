'use client';

/**
 * Slate structure widgets (#4362): Graph (nodes drawn with the shared
 * `canvas-node-kit` CanvasNode), Tree (Fluent Tree) and Image Gallery. All three
 * render the rows of the widget's bound query; there is no literal data here.
 * The model functions are pure so the specs can assert them without a DOM.
 */

import { Caption1, Tree, TreeItem, TreeItemLayout, makeStyles, tokens } from '@fluentui/react-components';
import { Flow20Regular } from '@fluentui/react-icons';
import { CanvasNode, CATEGORY_ACCENT } from '@/lib/components/canvas/canvas-node-kit';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import type { SlateWidgetDef } from '../slate-types';

export const VIZ_KINDS = ['graph', 'tree', 'gallery'] as const;

export const MAX_GRAPH_NODES = 60;
export const MAX_TREE_NODES = 500;
export const MAX_GALLERY_ITEMS = 60;

const colIndex = (columns: string[], name?: string): number => (name ? columns.indexOf(name) : -1);
const cell = (row: unknown[], i: number): string => (i < 0 || row[i] === null || row[i] === undefined ? '' : String(row[i]));

// ───────────────────────── graph ─────────────────────────

export interface GraphNodeModel { id: string; level: number; row: number; x: number; y: number }
export interface GraphModel {
  nodes: GraphNodeModel[];
  edges: Array<{ source: string; target: string }>;
  /** Distinct node ids dropped because the cap was hit. */
  truncated: number;
  /** Rows skipped for a blank source or target. */
  skipped: number;
  width: number;
  height: number;
}

export const GRAPH_NODE_W = 160;
export const GRAPH_NODE_H = 56;
const GRAPH_GAP_X = 56;
const GRAPH_GAP_Y = 24;

/** Layered layout of a source/target edge list. Cycle-safe: a node's level is its longest path from a root, capped by node count. */
export function buildGraph(columns: string[], rows: unknown[][], f: { source?: string; target?: string }): GraphModel {
  const si = colIndex(columns, f.source), ti = colIndex(columns, f.target);
  const empty: GraphModel = { nodes: [], edges: [], truncated: 0, skipped: 0, width: 0, height: 0 };
  if (si < 0 || ti < 0) return empty;
  const ids: string[] = [];
  const edges: Array<{ source: string; target: string }> = [];
  let skipped = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    const a = cell(r, si), b = cell(r, ti);
    if (!a || !b) { skipped++; continue; }
    for (const id of [a, b]) if (!ids.includes(id)) ids.push(id);
    const k = `${a}\u0000${b}`;
    if (!seen.has(k)) { seen.add(k); edges.push({ source: a, target: b }); }
  }
  const kept = ids.slice(0, MAX_GRAPH_NODES);
  const keep = new Set(kept);
  const keptEdges = edges.filter((e) => keep.has(e.source) && keep.has(e.target));
  const level = new Map<string, number>(kept.map((id) => [id, 0]));
  // Relax edges at most |V| times so a cycle terminates.
  for (let pass = 0; pass < kept.length; pass++) {
    let changed = false;
    for (const e of keptEdges) {
      const next = (level.get(e.source) ?? 0) + 1;
      if (next > (level.get(e.target) ?? 0) && next < kept.length) { level.set(e.target, next); changed = true; }
    }
    if (!changed) break;
  }
  const perLevel = new Map<number, number>();
  const nodes: GraphNodeModel[] = kept.map((id) => {
    const lv = level.get(id) ?? 0;
    const row = perLevel.get(lv) ?? 0;
    perLevel.set(lv, row + 1);
    return { id, level: lv, row, x: lv * (GRAPH_NODE_W + GRAPH_GAP_X), y: row * (GRAPH_NODE_H + GRAPH_GAP_Y) };
  });
  const maxLevel = Math.max(0, ...nodes.map((n) => n.level));
  const maxRow = Math.max(0, ...Array.from(perLevel.values()));
  return {
    nodes, edges: keptEdges, truncated: ids.length - kept.length, skipped,
    width: (maxLevel + 1) * GRAPH_NODE_W + maxLevel * GRAPH_GAP_X,
    height: maxRow * (GRAPH_NODE_H + GRAPH_GAP_Y),
  };
}

// ───────────────────────── tree ─────────────────────────

export interface TreeNodeModel { id: string; label: string; children: TreeNodeModel[] }
export interface TreeModel { roots: TreeNodeModel[]; total: number; truncated: number; unreachable: number }

/** Parent/child rows to a forest. A row whose parent is blank or absent from the result is a root; rows only reachable through a cycle are counted as unreachable, not rendered. */
export function buildTree(columns: string[], rows: unknown[][], f: { id?: string; parent?: string; label?: string }): TreeModel {
  const ii = colIndex(columns, f.id), pi = colIndex(columns, f.parent), li = colIndex(columns, f.label);
  if (ii < 0 || pi < 0) return { roots: [], total: 0, truncated: 0, unreachable: 0 };
  const byId = new Map<string, TreeNodeModel>();
  const parentOf = new Map<string, string>();
  let truncated = 0;
  for (const r of rows) {
    const id = cell(r, ii);
    if (!id || byId.has(id)) continue;
    if (byId.size >= MAX_TREE_NODES) { truncated++; continue; }
    byId.set(id, { id, label: (li >= 0 ? cell(r, li) : '') || id, children: [] });
    parentOf.set(id, cell(r, pi));
  }
  const roots: TreeNodeModel[] = [];
  for (const [id, node] of byId) {
    const p = parentOf.get(id) || '';
    const parent = p && p !== id ? byId.get(p) : undefined;
    if (parent) parent.children.push(node); else roots.push(node);
  }
  let reachable = 0;
  const walk = (n: TreeNodeModel, depth: number) => { reachable++; if (depth < MAX_TREE_NODES) n.children.forEach((c) => walk(c, depth + 1)); };
  roots.forEach((r) => walk(r, 0));
  return { roots, total: byId.size, truncated, unreachable: byId.size - reachable };
}

// ───────────────────────── gallery ─────────────────────────

/** Only http(s), same-origin absolute paths and raster data: URIs are allowed as an <img> source. javascript:, file:, svg data and protocol-relative URLs are refused. */
export function safeImageUrl(raw: string): string | null {
  const u = raw.trim();
  if (!u) return null;
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(u)) return u;
  if (u.startsWith('/') && !u.startsWith('//')) return u;
  try {
    const p = new URL(u);
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.toString() : null;
  } catch { return null; }
}

export interface GalleryModel { items: Array<{ url: string; caption: string }>; rejected: number; truncated: number }

export function buildGallery(columns: string[], rows: unknown[][], f: { url?: string; caption?: string }): GalleryModel {
  const ui = colIndex(columns, f.url), ci = colIndex(columns, f.caption);
  const out: GalleryModel = { items: [], rejected: 0, truncated: 0 };
  if (ui < 0) return out;
  for (const r of rows) {
    const url = safeImageUrl(cell(r, ui));
    if (!url) { out.rejected++; continue; }
    if (out.items.length >= MAX_GALLERY_ITEMS) { out.truncated++; continue; }
    out.items.push({ url, caption: ci >= 0 ? cell(r, ci) : '' });
  }
  return out;
}

// ───────────────────────── renderers ─────────────────────────

const useStyles = makeStyles({
  hint: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere' },
  graphScroll: { overflow: 'auto', minWidth: 0, maxHeight: '100%' },
  graphCanvas: { position: 'relative' },
  graphNode: { position: 'absolute' },
  tile: {
    margin: tokens.spacingVerticalNone,
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, minWidth: 0,
    padding: tokens.spacingHorizontalXS, borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4,
  },
  img: { width: '100%', aspectRatio: '4 / 3', objectFit: 'cover', borderRadius: tokens.borderRadiusSmall, backgroundColor: tokens.colorNeutralBackground3 },
  caption: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  notes: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, paddingTop: tokens.spacingVerticalXS },
});

const MISSING = (what: string) => <Caption1>{what}</Caption1>;

export function GraphWidget({ widget, columns, rows }: { widget: SlateWidgetDef; columns: string[]; rows: unknown[][] }) {
  const s = useStyles();
  const f = widget.fields || {};
  if (!f.source || !f.target) return MISSING('Pick the Source and Target columns in the inspector.');
  const g = buildGraph(columns, rows, { source: f.source, target: f.target });
  if (g.nodes.length === 0) return MISSING('No edges in the query result.');
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const visual = { icon: <Flow20Regular />, category: 'transform' as const, accent: CATEGORY_ACCENT.transform };
  return (
    <div className={s.graphScroll}>
      <div className={s.graphCanvas} style={{ width: g.width, height: g.height + GRAPH_NODE_H }}>
        <svg width={g.width} height={g.height + GRAPH_NODE_H} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} aria-hidden>
          {g.edges.map((e, i) => {
            const a = byId.get(e.source)!, b = byId.get(e.target)!;
            const x1 = a.x + GRAPH_NODE_W, y1 = a.y + GRAPH_NODE_H / 2, x2 = b.x, y2 = b.y + GRAPH_NODE_H / 2;
            const mx = (x1 + x2) / 2;
            return <path key={i} d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} fill="none" stroke={tokens.colorNeutralStroke1} strokeWidth={1.5} data-edge={`${e.source}->${e.target}`} />;
          })}
        </svg>
        {g.nodes.map((n) => (
          <div key={n.id} className={s.graphNode} style={{ left: n.x, top: n.y }}>
            <CanvasNode width={GRAPH_NODE_W} title={n.id} visual={visual} typeLabel={f.label ? 'Node' : 'Graph node'} />
          </div>
        ))}
      </div>
      {(g.truncated > 0 || g.skipped > 0) && (
        <div className={s.notes}>
          {g.truncated > 0 && <Caption1 className={s.hint}>Showing the first {MAX_GRAPH_NODES} nodes; {g.truncated} more not drawn.</Caption1>}
          {g.skipped > 0 && <Caption1 className={s.hint}>{g.skipped} row(s) skipped: blank source or target.</Caption1>}
        </div>
      )}
    </div>
  );
}

function renderTreeNodes(nodes: TreeNodeModel[]) {
  return nodes.map((n) => (
    <TreeItem key={n.id} itemType={n.children.length ? 'branch' : 'leaf'} value={n.id}>
      <TreeItemLayout>{n.label}</TreeItemLayout>
      {n.children.length > 0 && <Tree>{renderTreeNodes(n.children)}</Tree>}
    </TreeItem>
  ));
}

export function TreeWidget({ widget, columns, rows }: { widget: SlateWidgetDef; columns: string[]; rows: unknown[][] }) {
  const s = useStyles();
  const f = widget.fields || {};
  if (!f.id || !f.parent) return MISSING('Pick the Id and Parent columns in the inspector.');
  const t = buildTree(columns, rows, { id: f.id, parent: f.parent, label: f.label });
  if (t.roots.length === 0) return MISSING('No rows in the query result.');
  return (
    <div>
      <Tree aria-label={widget.title} defaultOpenItems={t.roots.map((r) => r.id)}>{renderTreeNodes(t.roots)}</Tree>
      {(t.truncated > 0 || t.unreachable > 0) && (
        <div className={s.notes}>
          {t.truncated > 0 && <Caption1 className={s.hint}>Showing the first {MAX_TREE_NODES} nodes; {t.truncated} more not loaded.</Caption1>}
          {t.unreachable > 0 && <Caption1 className={s.hint}>{t.unreachable} row(s) only reachable through a parent cycle are not shown.</Caption1>}
        </div>
      )}
    </div>
  );
}

export function GalleryWidget({ widget, columns, rows }: { widget: SlateWidgetDef; columns: string[]; rows: unknown[][] }) {
  const s = useStyles();
  const f = widget.fields || {};
  if (!f.url) return MISSING('Pick the Image URL column in the inspector.');
  const g = buildGallery(columns, rows, { url: f.url, caption: f.caption });
  if (g.items.length === 0) return MISSING(g.rejected > 0 ? `No renderable images: ${g.rejected} row(s) had a missing or unsafe URL.` : 'No rows in the query result.');
  return (
    <div>
      <TileGrid minTileWidth={120}>
        {g.items.map((it, i) => (
          <figure key={i} className={s.tile}>
            <img className={s.img} src={it.url} alt={it.caption || `Image ${i + 1}`} loading="lazy" referrerPolicy="no-referrer" />
            {it.caption && <Caption1 className={s.caption} title={it.caption}>{it.caption}</Caption1>}
          </figure>
        ))}
      </TileGrid>
      {(g.rejected > 0 || g.truncated > 0) && (
        <div className={s.notes}>
          {g.rejected > 0 && <Caption1 className={s.hint}>{g.rejected} row(s) skipped: missing or unsafe image URL.</Caption1>}
          {g.truncated > 0 && <Caption1 className={s.hint}>Showing the first {MAX_GALLERY_ITEMS} images; {g.truncated} more not loaded.</Caption1>}
        </div>
      )}
    </div>
  );
}
