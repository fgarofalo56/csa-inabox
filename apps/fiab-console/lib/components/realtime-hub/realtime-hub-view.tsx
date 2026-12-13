'use client';

import { clientFetch, CROSS_SUB_FETCH_TIMEOUT_MS } from '@/lib/client-fetch';
/**
 * RealTimeHubView — Fabric Real-Time Hub parity surface.
 *
 * One-for-one with the Fabric Real-Time hub page
 * (https://learn.microsoft.com/fabric/real-time-hub/get-started-real-time-hub):
 *
 *  - "Connect a source" gallery: every supported streaming source as a rich,
 *    colour-coded tile (Microsoft sources, Database CDC, External streams,
 *    Fabric events, Azure events, Sample). Clicking a tile opens the real
 *    ConnectSourceDialog pre-selected on that connector.
 *  - "All data streams" table: every eventstream (stream) + KQL database
 *    (table) across all Fabric workspaces, with the documented columns
 *    (Data, Type, Source item, Workspace) and per-row actions (Preview data,
 *    Endpoints, Open eventstream/KQL DB). Built on the shared LoomDataTable
 *    (sortable / resizable / per-column filter) with colour-coded type icons.
 *  - Preview drawer: recent events for a KQL table via the real Kusto query
 *    path (/api/realtime-hub/preview) — shared StreamPreviewDrawer.
 *  - Endpoints drawer: live connection endpoints from the eventstream
 *    definition (/api/realtime-hub/endpoints) — shared StreamEndpointsDrawer.
 *
 * This page is the DEPLOYED-streams catalog (your eventstreams + KQL tables).
 * To DISCOVER and connect raw Azure sources across every subscription, use the
 * RTI catalog (/rti-hub) — cross-linked below.
 *
 * Every control calls a real BFF route backed by real Fabric/Kusto REST.
 * When the Console UAMI isn't authorized in the Fabric tenant, an honest
 * MessageBar infra-gate is shown AND the full UI still renders.
 */

import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Spinner, Badge, Button, Link as FluentLink, MessageBar, MessageBarBody, MessageBarTitle,
  MessageBarActions,
  Menu, MenuTrigger, MenuPopover, MenuList, MenuItem,
  Caption1, Input, makeStyles, tokens,
} from '@fluentui/react-components';
import {
  Search20Regular, MoreHorizontal20Regular, Eye20Regular,
  PlugConnected20Regular, Flow20Regular, ArrowSync20Regular,
  Delete20Regular, Open16Regular, Eye16Regular, PlugConnected16Regular, Delete16Regular,
  Pulse24Regular, Flash24Regular, PlugConnected24Regular, Flow24Regular,
  DataTrending32Regular, DataUsage24Regular,
} from '@fluentui/react-icons';
import { SignInRequired } from '@/lib/components/sign-in-required';
import { Section } from '@/lib/components/ui/section';
import { GuidedEmptyState } from '@/lib/components/shared/guided-empty-state';
import {
  LoomDataTable, type LoomColumn, type LoomRowAction, type LoomRowMenuItem,
} from '@/lib/components/ui/loom-data-table';
import { itemVisual, readableAccent } from '@/lib/components/ui/item-type-visual';
import { useTheme } from '@/lib/theme/theme-context';
import { ViewToggle, type LoomView } from '@/lib/components/ui/view-toggle';
import { ItemTile } from '@/lib/components/ui/item-tile';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import { ConnectSourceDialog } from './connect-source-dialog';
import { SourceGallery } from './source-gallery';
import { SOURCE_CONNECTORS, type SourceConnector } from './source-catalog';
import { StreamPreviewDrawer } from './stream-preview-drawer';
import { StreamEndpointsDrawer } from './stream-endpoints-drawer';

interface DataStreamRow {
  id: string; name: string; dataType: 'stream' | 'table';
  sourceItem: string; workspaceId: string; workspace: string; description?: string;
}
interface StreamsResponse {
  ok: boolean; workspaceCount?: number; streams?: DataStreamRow[];
  warnings?: Array<{ workspace: string; error: string }>;
  error?: string; hint?: string;
}

const LS_REALTIME_STREAMS_VIEW = 'loom.realtime-hub.streams.viewMode.v1';

const useStyles = makeStyles({
  stats: {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
    gap: tokens.spacingHorizontalM, marginBottom: tokens.spacingVerticalL,
  },
  stat: {
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM,
    padding: tokens.spacingVerticalM, borderRadius: tokens.borderRadiusXLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    // Explicit themed foreground so no descendant text falls back to the UA
    // default (black) and stays readable in DARK theme (web3-ui.md).
    color: tokens.colorNeutralForeground1,
    backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow2,
    transitionProperty: 'box-shadow, transform',
    transitionDuration: tokens.durationNormal,
    transitionTimingFunction: tokens.curveEasyEase,
    ':hover': {
      boxShadow: tokens.shadow8,
      transform: 'translateY(-1px)',
    },
  },
  statChip: {
    flexShrink: 0, width: '40px', height: '40px',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    borderRadius: tokens.borderRadiusLarge,
  },
  statBody: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  statNum: {
    fontSize: tokens.fontSizeHero700, fontWeight: tokens.fontWeightBold,
    lineHeight: tokens.lineHeightHero700,
    color: tokens.colorNeutralForeground1,
  },
  statLabel: {
    color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightRegular,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  msgBar: { marginBottom: tokens.spacingVerticalL },
  toolbar: {
    display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center',
    marginBottom: tokens.spacingVerticalM, flexWrap: 'wrap',
  },
  search: { flex: 1, minWidth: '220px', maxWidth: '320px' },
  dataCell: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  dataChip: {
    flexShrink: 0, width: '28px', height: '28px',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    borderRadius: tokens.borderRadiusMedium,
  },
  dataName: {
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    fontWeight: tokens.fontWeightSemibold,
    // Themed foreground (never UA-default black) so the stream name is readable
    // in DARK theme regardless of the surrounding cell (web3-ui.md).
    color: tokens.colorNeutralForeground1,
  },
  loadingWrap: {
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    padding: tokens.spacingVerticalXXXL,
  },
  emptyState: {
    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: tokens.spacingVerticalS,
    padding: tokens.spacingVerticalXXL,
    borderRadius: tokens.borderRadiusXLarge,
    border: `1px dashed ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase300,
    textAlign: 'center', lineHeight: tokens.lineHeightBase300,
  },
  emptyIcon: {
    color: tokens.colorNeutralForeground3,
    marginBottom: tokens.spacingVerticalXS,
  },
});

type Styles = ReturnType<typeof useStyles>;

/** A single summary KPI card — colour-coded chip + count + label. */
function Stat({
  styles, icon, color, value, label, loading, chipBg,
}: {
  styles: Styles;
  icon: React.ReactNode;
  color: string;
  value: number;
  label: string;
  loading: boolean;
  /** Optional explicit chip background (else derived from color at 12% alpha). */
  chipBg?: string;
}) {
  return (
    <div className={styles.stat} role="group" aria-label={`${loading ? 'Loading' : value} ${label}`}>
      <span
        className={styles.statChip}
        style={{ backgroundColor: chipBg ?? `${color}1f`, color }}
        aria-hidden
      >
        {icon}
      </span>
      <div className={styles.statBody}>
        <div className={styles.statNum}>{loading ? '—' : value.toLocaleString()}</div>
        <div className={styles.statLabel} title={label}>{label}</div>
      </div>
    </div>
  );
}

export function RealTimeHubView() {
  const styles = useStyles();
  const { mode } = useTheme();
  const router = useRouter();
  const [data, setData] = useState<StreamsResponse | null>(null);
  const [loomWorkspaces, setLoomWorkspaces] = useState<Array<{ id: string; name: string }>>([]);
  const [unauth, setUnauth] = useState(false);
  const [loadErr, setLoadErr] = useState<{ error: string; hint?: string } | null>(null);

  const [q, setQ] = useState('');

  // Tile | List view for the "All data streams" collection (persisted).
  const [view, setView] = useState<LoomView>('list');

  // Connect-source dialog (controlled by the on-page gallery / quick action)
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectInitial, setConnectInitial] = useState<SourceConnector | null>(null);

  // Shared drawers — preview (KQL table) + endpoints (eventstream definition).
  const [previewTarget, setPreviewTarget] = useState<{ title: string; db?: string; table?: string; itemId?: string } | null>(null);
  const [endpointsTarget, setEndpointsTarget] = useState<{ name: string; workspaceId: string; id: string } | null>(null);

  function load() {
    setData(null); setLoadErr(null);
    // The Azure-native default backend aggregates the caller's Loom items +
    // workspaces from Cosmos (a full-container read + per-workspace access
    // resolution). On a large tenant that can legitimately exceed the 6s
    // default clientFetch ceiling, which previously surfaced the misleading
    // "took longer than 6s and timed out … heavier across multiple
    // subscriptions" error. Give this catalog read a generous budget so it
    // completes on a cold Cosmos call instead of failing fast. (This surface
    // is not a bare spinner-gated hop — it shows a skeleton table meanwhile.)
    clientFetch('/api/realtime-hub/streams', undefined, CROSS_SUB_FETCH_TIMEOUT_MS).then(async (r) => {
      if (r.status === 401 || r.status === 403) {
        const j = await r.json().catch(() => ({}));
        if (r.status === 401 && !j?.hint) { setUnauth(true); setData({ ok: false, streams: [] }); return; }
        setLoadErr({ error: j.error || 'Could not load data streams.', hint: j.hint });
        setData({ ok: false, streams: [] });
        return;
      }
      const j: StreamsResponse = await r.json().catch(() => ({ ok: false, error: 'Bad response' }));
      if (!j.ok) { setLoadErr({ error: j.error || 'Failed to load streams.', hint: j.hint }); }
      setData(j);
    }).catch((e) => { setLoadErr({ error: String(e?.message || e) }); setData({ ok: false, streams: [] }); });
  }

  useEffect(load, []);

  // Hydrate + persist the streams view mode (SSR-safe; ignore quota / private mode).
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(LS_REALTIME_STREAMS_VIEW);
      if (raw === 'tile' || raw === 'list') setView(raw);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    try { window.localStorage.setItem(LS_REALTIME_STREAMS_VIEW, view); } catch { /* ignore */ }
  }, [view]);

  // Loom workspaces for the Connect-source dialog (Azure-native default) — so a
  // source can be connected even before any eventstream exists.
  useEffect(() => {
    clientFetch('/api/loom/workspaces').then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (j?.ok) setLoomWorkspaces((j.workspaces || []).map((w: any) => ({ id: w.id, name: w.name })));
    }).catch(() => { /* dialog falls back to stream-derived workspaces */ });
  }, []);

  const workspaceOptions = useMemo(() => {
    if (loomWorkspaces.length) return loomWorkspaces;
    const set = new Map<string, string>();
    (data?.streams || []).forEach((s) => set.set(s.workspaceId, s.workspace));
    return Array.from(set.entries()).map(([id, name]) => ({ id, name }));
  }, [data, loomWorkspaces]);

  const filtered = useMemo(() => {
    const f = q.toLowerCase().trim();
    return (data?.streams || []).filter((s) =>
      !f || s.name.toLowerCase().includes(f) || s.workspace.toLowerCase().includes(f) ||
      s.sourceItem.toLowerCase().includes(f));
  }, [data, q]);

  function openConnect(c: SourceConnector | null) {
    setConnectInitial(c);
    setConnectOpen(true);
  }

  // Delete an eventstream (audit B1). The Azure-native eventstream is the Cosmos
  // item — DELETE /api/items/eventstream/[id] now has its own handler (was 405).
  // KQL tables are not deletable from here (they live in ADX), so the menu only
  // offers Delete for streams.
  const [deleting, setDeleting] = useState<string | null>(null);
  async function deleteStream(s: DataStreamRow) {
    if (deleting) return;
    if (typeof window !== 'undefined' &&
      !window.confirm(`Delete eventstream "${s.name}"? This removes the Loom eventstream item.`)) return;
    setDeleting(s.id);
    try {
      const r = await clientFetch(`/api/items/eventstream/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        if (typeof window !== 'undefined') window.alert(`Delete failed: ${j?.error || r.status}`);
        return;
      }
      load();
    } catch (e: any) {
      if (typeof window !== 'undefined') window.alert(`Delete failed: ${String(e?.message || e)}`);
    } finally {
      setDeleting(null);
    }
  }

  const loading = data === null;
  const streams = data?.streams || [];
  const streamCount = streams.filter((s) => s.dataType === 'stream').length;
  const tableCount = streams.filter((s) => s.dataType === 'table').length;

  const streamVisual = (t: 'stream' | 'table') => itemVisual(t === 'stream' ? 'eventstream' : 'kql-database');

  // Per-row action menu — reused by the list-view Actions column and the
  // tile-view overflow kebab so both stay in lockstep (DRY).
  const rowMenu = (s: DataStreamRow) => (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Button appearance="subtle" size="small" icon={<MoreHorizontal20Regular />} aria-label={`Actions for ${s.name}`} />
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItem icon={<Eye20Regular />}
            onClick={() => setPreviewTarget({ title: s.name, db: s.dataType === 'table' ? s.name : '', table: '', itemId: s.dataType === 'table' ? s.id : undefined })}>
            Preview data
          </MenuItem>
          {s.dataType === 'stream' && (
            <MenuItem icon={<PlugConnected20Regular />}
              onClick={() => setEndpointsTarget({ name: s.name, workspaceId: s.workspaceId, id: s.id })}>
              Endpoints
            </MenuItem>
          )}
          <Link href={`/items/${s.dataType === 'stream' ? 'eventstream' : 'kql-database'}/${s.id}`} style={{ textDecoration: 'none' }}>
            <MenuItem icon={<Flow20Regular />}>
              Open {s.dataType === 'stream' ? 'eventstream' : 'KQL database'}
            </MenuItem>
          </Link>
          {s.dataType === 'stream' && (
            <MenuItem icon={<Delete20Regular />} disabled={deleting === s.id}
              onClick={() => deleteStream(s)}>
              {deleting === s.id ? 'Deleting…' : 'Delete eventstream'}
            </MenuItem>
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  );

  const columns: LoomColumn<DataStreamRow>[] = [
    {
      key: 'name', label: 'Data', sortable: true, filterable: true, width: 300,
      render: (s) => {
        const v = streamVisual(s.dataType);
        const Icon = v.icon;
        const fg = readableAccent(v.color, mode === 'dark');
        return (
          <span className={styles.dataCell}>
            <span className={styles.dataChip} style={{ backgroundColor: `${fg}1f`, color: fg }} aria-hidden>
              <Icon style={{ width: 18, height: 18, color: fg }} />
            </span>
            <span className={styles.dataName} title={s.name}>{s.name}</span>
          </span>
        );
      },
    },
    {
      key: 'dataType', label: 'Type', sortable: true, filterable: true, width: 120,
      render: (s) => {
        const v = streamVisual(s.dataType);
        const fg = readableAccent(v.color, mode === 'dark');
        return (
          <Badge appearance="tint" size="small" style={{ backgroundColor: `${fg}24`, color: fg }}>
            {s.dataType === 'stream' ? 'Stream' : 'Table'}
          </Badge>
        );
      },
    },
    { key: 'sourceItem', label: 'Source item', sortable: true, filterable: true, width: 200 },
    { key: 'workspace', label: 'Workspace', sortable: true, filterable: true, width: 200 },
  ];

  // Fabric dense-list parity: secondary actions are hover-only (a trailing
  // inline toolbar) + a right-click context menu — same real actions as the
  // tile kebab, no permanently-visible Actions column.
  const listRowActions = (s: DataStreamRow): LoomRowAction<DataStreamRow>[] => [
    {
      key: 'preview', label: 'Preview data', icon: <Eye16Regular />,
      onClick: (r) => setPreviewTarget({ title: r.name, db: r.dataType === 'table' ? r.name : '', table: '', itemId: r.dataType === 'table' ? r.id : undefined }),
    },
    ...(s.dataType === 'stream' ? [{
      key: 'endpoints', label: 'Endpoints', icon: <PlugConnected16Regular />,
      onClick: (r: DataStreamRow) => setEndpointsTarget({ name: r.name, workspaceId: r.workspaceId, id: r.id }),
    }] : []),
    {
      key: 'open', label: `Open ${s.dataType === 'stream' ? 'eventstream' : 'KQL database'}`, icon: <Open16Regular />,
      onClick: (r) => router.push(`/items/${r.dataType === 'stream' ? 'eventstream' : 'kql-database'}/${r.id}`),
    },
  ];
  const listRowMenu = (s: DataStreamRow): LoomRowMenuItem<DataStreamRow>[] => [
    {
      key: 'preview', label: 'Preview data', icon: <Eye16Regular />,
      onClick: (r) => setPreviewTarget({ title: r.name, db: r.dataType === 'table' ? r.name : '', table: '', itemId: r.dataType === 'table' ? r.id : undefined }),
    },
    ...(s.dataType === 'stream' ? [{
      key: 'endpoints', label: 'Endpoints', icon: <PlugConnected16Regular />,
      onClick: (r: DataStreamRow) => setEndpointsTarget({ name: r.name, workspaceId: r.workspaceId, id: r.id }),
    }] : []),
    {
      key: 'open', label: `Open ${s.dataType === 'stream' ? 'eventstream' : 'KQL database'}`, icon: <Open16Regular />,
      onClick: (r) => router.push(`/items/${r.dataType === 'stream' ? 'eventstream' : 'kql-database'}/${r.id}`),
    },
    ...(s.dataType === 'stream' ? [{
      key: 'delete', label: deleting === s.id ? 'Deleting…' : 'Delete eventstream',
      icon: <Delete16Regular />, divider: true, disabled: deleting === s.id,
      onClick: (r: DataStreamRow) => { void deleteStream(r); },
    }] : []),
  ];

  return (
    <>
      {unauth && <SignInRequired subject="Real-Time hub" />}

      {/* Summary stats */}
      <div className={styles.stats}>
        <Stat
          styles={styles} icon={<Pulse24Regular />} loading={loading}
          color={readableAccent(itemVisual('eventstream').color, mode === 'dark')} value={streamCount} label="Eventstreams"
        />
        <Stat
          styles={styles} icon={<Flash24Regular />} loading={loading}
          color={readableAccent(itemVisual('kql-database').color, mode === 'dark')} value={tableCount} label="KQL tables"
        />
        <Stat
          styles={styles} icon={<PlugConnected24Regular />} loading={false}
          color="var(--loom-accent-blue)" chipBg="#0078d41f"
          value={SOURCE_CONNECTORS.length} label="Source connectors"
        />
        <Stat
          styles={styles} icon={<Flow24Regular />} loading={loading}
          color="var(--loom-accent-purple)" chipBg="#4b1d8f1f"
          value={data?.workspaceCount ?? workspaceOptions.length} label="Workspaces"
        />
      </div>

      {/* Honest scope disclosure — mirrors /rti-hub's analytics-vs-OLTP
          MessageBar so both real-time surfaces are explicit that Loom's
          real-time path is an Azure-native ANALYTICS pipeline, and that this
          surface is the deployed-streams catalog (vs /rti-hub's raw-source
          discovery). Rendered unconditionally (by-design, not an infra-gate).
          See docs/fiab/parity/real-time-hub.md. */}
      <MessageBar intent="info" className={styles.msgBar}>
        <MessageBarBody>
          <MessageBarTitle>Real-time scope</MessageBarTitle>
          This is the <b>deployed streams</b> view — your Loom eventstreams plus the connector gallery to add new
          sources. To discover the raw Azure sources (Event Hubs, IoT Hub, ADX) across every subscription, use the{' '}
          <FluentLink href="/realtime-hub?tab=sources">Discover sources</FluentLink>. Loom&apos;s real-time path is an Azure-native{' '}
          <b>analytics</b> pipeline (Event Hubs → Stream Analytics / ADX), typically sub-second to low-second — not a
          sub-100&nbsp;ms transactional object store.
        </MessageBarBody>
      </MessageBar>

      {/* Backend-agnostic error surface. The DEFAULT backend is Azure-native
          (Loom eventstream + KQL items from Cosmos) — it NEVER calls Fabric and
          NEVER requires Fabric authorization, so this must NOT claim "Not
          authorized for Fabric" (no-fabric-dependency.md). We show the honest
          server error + any server-supplied hint (the Fabric OPT-IN backend,
          LOOM_EVENTSTREAM_BACKEND=fabric, still returns its own Fabric
          remediation as `hint`, which renders here when that path is active)
          and a Retry — the hub UI still renders below regardless. */}
      {loadErr && (
        <MessageBar intent="error" className={styles.msgBar}>
          <MessageBarBody>
            <MessageBarTitle>Couldn&apos;t load data streams</MessageBarTitle>
            {loadErr.error}
            {loadErr.hint ? <><br />{loadErr.hint}</> : null}
          </MessageBarBody>
          <MessageBarActions>
            <Button appearance="transparent" size="small" icon={<ArrowSync20Regular />} onClick={load}>Retry</Button>
          </MessageBarActions>
        </MessageBar>
      )}

      {(data?.warnings && data.warnings.length > 0) && (
        <MessageBar intent="info" className={styles.msgBar}>
          <MessageBarBody>
            Some workspaces could not be enumerated: {data.warnings.slice(0, 3).map((w) => w.workspace).join(', ')}
            {data.warnings.length > 3 ? ` (+${data.warnings.length - 3} more)` : ''}.
          </MessageBarBody>
        </MessageBar>
      )}

      {/* Connect a source — the colour-coded connector gallery */}
      <Section
        title="Connect a source"
        actions={
          <Button appearance="primary" icon={<PlugConnected20Regular />} onClick={() => openConnect(null)}>
            Browse all sources
          </Button>
        }
      >
        <Caption1 style={{ display: 'block', marginBottom: tokens.spacingVerticalM, color: tokens.colorNeutralForeground3 }}>
          Connect Microsoft, Azure, database CDC, and external streaming sources. Each tile creates a real CSA Loom
          Eventstream item carrying the chosen source.
          {' '}Want to discover the raw Azure sources (Event Hubs, IoT Hub, ADX) across every subscription?{' '}
          <FluentLink href="/realtime-hub?tab=sources">Open Discover sources</FluentLink>.
        </Caption1>
        <SourceGallery onPick={openConnect} />
      </Section>

      {/* All data streams */}
      <Section
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: tokens.spacingHorizontalS }}>
            All data streams
            {data?.workspaceCount != null && (
              <Badge appearance="tint">{streams.length} across {data.workspaceCount} workspaces</Badge>
            )}
          </span>
        }
        actions={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: tokens.spacingHorizontalS }}>
            <ViewToggle value={view} onChange={setView} ariaLabel="Stream view" />
            <Button appearance="subtle" icon={<ArrowSync20Regular />} onClick={load}>Refresh</Button>
          </span>
        }
      >
        <div className={styles.toolbar}>
          <Input className={styles.search} contentBefore={<Search20Regular />}
            placeholder="Search streams by name, source, or workspace…" value={q} onChange={(_, d) => setQ(d.value)} />
        </div>

        {loading && view === 'list' ? (
          // List view shows a stable skeleton (matching the column layout)
          // rather than a centered spinner, so the grid doesn't jump in.
          <LoomDataTable
            ariaLabel="All data streams"
            columns={columns}
            rows={[]}
            getRowId={(s) => `${s.dataType}-${s.workspaceId}-${s.id}`}
            loading
            skeleton
          />
        ) : loading ? (
          <div className={styles.loadingWrap}>
            <Spinner label="Loading data streams…" />
          </div>
        ) : streams.length === 0 ? (
          <GuidedEmptyState
            title="Bring your first stream in"
            intro="No data streams visible yet. Connect a source to create a real CSA Loom Eventstream item — it lands in this catalog the moment it exists."
            heroIcon={DataTrending32Regular}
            paths={[
              {
                key: 'connect',
                title: 'Connect a source',
                body: 'Pick from Microsoft, Azure, database CDC, and external streaming connectors.',
                icon: PlugConnected24Regular,
                onClick: () => openConnect(null),
              },
              {
                key: 'discover',
                title: 'Discover raw sources',
                body: 'Scan every subscription for Event Hubs, IoT Hubs, and ADX clusters you can stream from.',
                icon: DataUsage24Regular,
                href: '/realtime-hub?tab=sources',
              },
            ]}
            learnMoreHref="https://learn.microsoft.com/fabric/real-time-hub/get-started-real-time-hub"
            ariaLabel="Get started with data streams"
          />
        ) : view === 'tile' ? (
          filtered.length === 0 ? (
            <div className={styles.emptyState} role="status">
              <Search20Regular className={styles.emptyIcon} aria-hidden />
              <span>No streams match the current search.</span>
            </div>
          ) : (
            <TileGrid minTileWidth={280}>
              {filtered.map((s) => (
                <ItemTile
                  key={`${s.dataType}-${s.workspaceId}-${s.id}`}
                  type={s.dataType === 'stream' ? 'eventstream' : 'kql-database'}
                  title={s.name}
                  subtitle={s.sourceItem}
                  meta={s.workspace}
                  badge={
                    <Badge appearance="tint" size="small">
                      {s.dataType === 'stream' ? 'Stream' : 'Table'}
                    </Badge>
                  }
                  overflowMenu={rowMenu(s)}
                />
              ))}
            </TileGrid>
          )
        ) : (
          <LoomDataTable
            ariaLabel="All data streams"
            columns={columns}
            rows={filtered}
            getRowId={(s) => `${s.dataType}-${s.workspaceId}-${s.id}`}
            density="compact"
            rowActions={listRowActions}
            rowMenu={listRowMenu}
            empty="No streams match the current search."
          />
        )}
      </Section>

      {/* Controlled connect-source dialog (opened from the gallery / quick action) */}
      <ConnectSourceDialog
        workspaces={workspaceOptions}
        defaultWorkspaceId={workspaceOptions[0]?.id}
        onConnected={load}
        open={connectOpen}
        onOpenChange={setConnectOpen}
        initialConnector={connectInitial}
      />

      {/* Preview data (KQL table) — shared drawer */}
      <StreamPreviewDrawer
        open={!!previewTarget}
        onClose={() => setPreviewTarget(null)}
        title={previewTarget?.title || ''}
        defaultDb={previewTarget?.db}
        itemId={previewTarget?.itemId}
        defaultTable={previewTarget?.table}
      />

      {/* Endpoints (eventstream definition) — shared drawer */}
      <StreamEndpointsDrawer
        open={!!endpointsTarget}
        onClose={() => setEndpointsTarget(null)}
        name={endpointsTarget?.name || ''}
        workspaceId={endpointsTarget?.workspaceId || ''}
        eventstreamId={endpointsTarget?.id || ''}
      />
    </>
  );
}
