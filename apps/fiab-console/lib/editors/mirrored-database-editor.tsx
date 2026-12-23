'use client';

import { clientFetch } from '@/lib/client-fetch';
import { CopilotBuilderPane } from '@/lib/components/shared/copilot-builder-pane';
/**
 * MirroredDatabaseEditor — Azure-native Mirrored Database editor (no Microsoft
 * Fabric). Lists existing mirrored databases in a workspace, shows mirroring
 * status + per-table replication metrics, and supports New / Edit / Start /
 * Stop / Delete / Test connection.
 *
 * The New/Edit flow is the standalone {@link MirrorSourceWizard}: source picker
 * (Azure SQL DB/MI, SQL Server, Snowflake, Cosmos DB, PostgreSQL) → connection
 * (Key Vault-backed creds, never plaintext) → connectivity test → table
 * include/exclude picker → review/create. Start runs the real Azure-native
 * mirror engine (TDS/PG/Cosmos snapshot → ADLS Bronze CSV) or, when ADF CDC is
 * configured (LOOM_ADF_NAME + linked services), an ADF ChangeDataCapture →
 * ADLS Bronze **Delta**.
 *
 * Backed by /api/loom/workspaces + /api/items/mirrored-database/**.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Subtitle2, Caption1, Badge, Button, Spinner, Skeleton, SkeletonItem, Select, Tab, TabList,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  MessageBar, MessageBarBody, MessageBarTitle, MessageBarActions,
  Dialog, DialogSurface, DialogBody, DialogTitle, DialogContent, DialogActions,
  Tree, TreeItem, TreeItemLayout,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  Add20Regular, ArrowSync20Regular, Delete20Regular, Play20Regular, Pause20Regular, Database20Regular,
  PlugConnected20Regular, CheckmarkCircle16Filled, ShieldTask20Regular, DatabasePlugConnected20Regular,
  Eye20Regular, Stop20Regular, ArrowCounterclockwise20Regular, Table20Regular, PulseSquare20Regular, Sparkle20Regular,
} from '@fluentui/react-icons';
import { ItemEditorChrome } from './item-editor-chrome';
import { EmptyState } from '@/lib/components/empty-state';
import { SqlConnectNotice } from '@/lib/components/sqldb/sql-connect-notice';
import { OneLakeSecurityTab } from './components/onelake-security-tab';
import { OpenMirrorConfig } from './components/open-mirror-config';
import { MirrorSourceWizard, type MirrorTableSpec } from './components/mirror-source-wizard';
import { DetailsPanel, type DetailsSection } from '@/lib/components/shared/details-panel';
import { useQuery } from '@tanstack/react-query';
import { getItem, type WorkspaceItem } from '@/lib/api/workspaces';
import { QueryErrorBar } from '@/lib/components/ui/query-error-bar';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import type { RibbonTab } from '@/lib/components/ribbon';
import { useSharedEditorStyles } from './shared-styles';

const useLocalStyles = makeStyles({
  pad: { padding: tokens.spacingVerticalL, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, flex: 1, minHeight: 0 },
  toolbar: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', flexWrap: 'wrap' },
  tableWrap: { overflow: 'auto', maxHeight: '320px', border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusLarge, boxShadow: tokens.shadow4 },
  sectionHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS },
  sectionIcon: { color: tokens.colorBrandForeground1, flexShrink: 0 },
  wsField: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: '280px', maxWidth: '100%' },
});

function useStyles() {
  const shared = useSharedEditorStyles();
  const local = useLocalStyles();
  return useMemo(() => ({ ...shared, ...local }), [shared, local]);
}

interface WorkspaceLite { id: string; name: string; isOnDedicatedCapacity?: boolean; }
interface MirroredLite { id: string; displayName: string; description?: string; }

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
      if (!j.ok) { setError(j.error || 'failed'); setHint(j.hint || null); setWorkspaces([]); }
      else setWorkspaces(j.workspaces || []);
    } catch (e: any) { setError(e?.message || String(e)); setWorkspaces([]); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  return { workspaces, error, hint, loading };
}

function statusColor(status?: string): 'success' | 'warning' | 'severe' | 'informative' {
  if (!status) return 'severe';
  if (status === 'Running') return 'success';
  if (status === 'Initializing' || status === 'Stopping' || status === 'Initialized') return 'warning';
  if (status === 'Stopped') return 'informative';
  return 'severe';
}

interface Props { item: FabricItemType; id: string; }

export function MirroredDatabaseEditor({ item, id }: Props) {
  const s = useStyles();
  const ws = useWorkspaces();
  const router = useRouter();
  const isNew = id === 'new';
  // #4081 — WHOSE WORKSPACE THE PICKER OPENS ON.
  //
  // Every action in the Mirroring ribbon is keyed to a mirror SELECTED IN THE
  // TREE, and the tree is filled from the workspace picker. The picker used to
  // initialise to `ws.workspaces[0]`, so opening a mirror by its own URL
  // (`/items/mirrored-database/<id>`) landed on an unrelated workspace: the tree
  // rendered "No mirrored databases", nothing was selectable, and Edit / Delete /
  // Test connection / Start / Stop / Restart / Monitor / SQL analytics endpoint
  // were ALL disabled — with no error, no gate and no message saying the fix was
  // to change a dropdown. Measured live on Commercial (sha 178376fb5) against
  // `fgarofalo_demo_snowflake_mirror`: correct breadcrumb, wrong picker,
  // `GET /api/items/mirrored-database?workspaceId=<the-first-workspace>`; after
  // switching the picker by hand all seven buttons enabled. That is the
  // `auto-bind-by-default.md` §4 "editor opens on a state the user must repair"
  // shape and `ux-baseline.md` §6's dirty first-open.
  //
  // The item's OWN workspace is authoritative and already in the React Query
  // cache: `app/items/[type]/[id]/page.tsx` primes `['item', type, id]` from
  // `getItem`, whose `WorkspaceItem` carries `workspaceId`. Reading the same key
  // is a cache HIT on the normal navigation, so this costs no extra round-trip.
  const itemQ = useQuery<WorkspaceItem>({
    queryKey: ['item', 'mirrored-database', id],
    queryFn: () => getItem('mirrored-database', id),
    enabled: !isNew,
  });
  const itemWorkspaceId = itemQ.data?.workspaceId;
  const [workspaceId, setWorkspaceId] = useState('');
  const [mirrors, setMirrors] = useState<MirroredLite[] | null>(null);
  // Opened by its own URL ⇒ THAT mirror is the selection, not "whatever the
  // list returns first". Without this the detail pane and the ribbon would key
  // to a sibling mirror even once the workspace was right.
  const [mirrorId, setMirrorId] = useState(isNew ? '' : id);
  const [detail, setDetail] = useState<any | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [listHint, setListHint] = useState<string | null>(null);
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  // Top-level view: the mirroring surface, the Monitor (status/rows/last-sync)
  // tab, or the OneLake Security (F7) tab.
  const [view, setView] = useState<'mirror' | 'monitor' | 'security' | 'copilot'>('mirror');
  // Monitor tab — auto-refreshing per-table replication status (real backend).
  const [monitorData, setMonitorData] = useState<any | null>(null);
  const [monitorErr, setMonitorErr] = useState<string | null>(null);
  const [monitorLoading, setMonitorLoading] = useState(false);
  // Lifecycle (Stop/Start/Restart) — confirm dialog + before/after receipt.
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [lifecycleMsg, setLifecycleMsg] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<'stop' | 'restart' | null>(null);
  // Test-connection state.
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ intent: 'success' | 'error' | 'info'; text: string } | null>(null);
  // Paired Synapse Serverless SQL analytics endpoint (auto-created at install by
  // the mirror→synapse-serverless-sql-pool pairing rule, Azure-native default).
  const [sqlPaired, setSqlPaired] = useState<{ itemId: string; endpoint: string | null; database: string | null } | null>(null);
  const [sqlPairedLoading, setSqlPairedLoading] = useState(false);

  // Wizard state — the create/edit flow lives in MirrorSourceWizard.
  const [wizardOpen, setWizardOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [wizardInitial, setWizardInitial] = useState<
    {
      sourceType?: string; server?: string; database?: string; connectionId?: string;
      tables?: MirrorTableSpec[]; displayName?: string; includeIcebergTables?: boolean;
      projectId?: string; serviceName?: string; gateway?: string; syncUser?: string;
      syncMode?: 'snapshot' | 'incremental' | 'continuous';
    } | undefined
  >(undefined);

  const loadList = useCallback(async (wsId: string) => {
    setListErr(null); setListHint(null);
    try {
      const r = await clientFetch(`/api/items/mirrored-database?workspaceId=${encodeURIComponent(wsId)}`);
      const j = await r.json();
      if (!j.ok) { setMirrors([]); setListErr(j.error); setListHint(j.hint); return; }
      const list: MirroredLite[] = j.mirroredDatabases || [];
      setMirrors(list);
      // #4081 — the pre-selected mirror is the one in the URL. Fall back to the
      // first row only when there is no selection, or when the selected id is
      // genuinely not in this workspace's list (it was deleted, or the picker
      // was moved to another workspace by hand). Silently keeping a selection
      // the list does not contain would leave the ribbon enabled over a mirror
      // that is not on screen.
      if (list.length && (!mirrorId || !list.some((m) => m.id === mirrorId))) {
        setMirrorId(list[0].id);
      }
    } catch (e: any) { setMirrors([]); setListErr(e?.message || String(e)); }
  }, [mirrorId]);

  const loadDetail = useCallback(async (wsId: string, mId: string) => {
    setDetailErr(null); setActionMsg(null);
    try {
      const r = await clientFetch(`/api/items/mirrored-database/${encodeURIComponent(mId)}?workspaceId=${encodeURIComponent(wsId)}`);
      const j = await r.json();
      if (!j.ok) { setDetailErr(j.error); return; }
      setDetail(j);
    } catch (e: any) { setDetailErr(e?.message || String(e)); }
  }, []);

  // #4081 — initialise the picker to the workspace of the item being edited.
  //
  // The first-workspace fallback is KEPT, because it is right for the two cases
  // that have no item of their own: `/new`, and a lookup that genuinely could
  // not answer. It is only allowed to run once the item's own workspace is known
  // to be unavailable — otherwise it would win the race against the query and
  // reintroduce the defect, just intermittently.
  useEffect(() => {
    if (workspaceId) return;
    if (itemWorkspaceId) { setWorkspaceId(itemWorkspaceId); return; }
    if (!isNew && (itemQ.isPending || itemQ.isFetching)) return;
    if (ws.workspaces && ws.workspaces.length > 0) setWorkspaceId(ws.workspaces[0].id);
  }, [workspaceId, itemWorkspaceId, isNew, itemQ.isPending, itemQ.isFetching, ws.workspaces]);
  useEffect(() => { if (workspaceId) loadList(workspaceId); }, [workspaceId, loadList]);
  useEffect(() => { if (workspaceId && mirrorId) loadDetail(workspaceId, mirrorId); }, [workspaceId, mirrorId, loadDetail]);

  // Resolve the paired Serverless SQL analytics endpoint for the selected mirror.
  const reloadSqlPaired = useCallback(async () => {
    if (!workspaceId || !mirrorId) { setSqlPaired(null); return; }
    setSqlPairedLoading(true);
    try {
      const r = await clientFetch(`/api/items/mirrored-database/${encodeURIComponent(mirrorId)}/sql-endpoint?workspaceId=${encodeURIComponent(workspaceId)}`);
      const j = await r.json();
      if (j.ok && j.provisioned && j.sqlItemId) setSqlPaired({ itemId: j.sqlItemId, endpoint: j.endpoint, database: j.database });
      else setSqlPaired(null);
    } catch {
      setSqlPaired(null);
    } finally {
      setSqlPairedLoading(false);
    }
  }, [workspaceId, mirrorId]);

  useEffect(() => { void reloadSqlPaired(); }, [reloadSqlPaired]);

  const act = useCallback(async (action: 'start' | 'stop') => {
    if (!workspaceId || !mirrorId) return;
    setActing(true); setActionMsg(null);
    try {
      const r = await clientFetch(`/api/items/mirrored-database/${encodeURIComponent(mirrorId)}/state?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const j = await r.json();
      if (!j.ok && !j.status) setActionMsg(`${action} failed: ${j.error || j.gate?.message || 'unknown error'}`);
      else {
        const receipt = j.cdcName ? ` ADF CDC: ${j.cdcName}.` : '';
        setActionMsg(`${action} accepted. Status: ${j.status?.mirroringStatus || 'unknown'}.${receipt}${j.gate ? ` ${j.gate.message}` : ''}`);
        loadDetail(workspaceId, mirrorId);
        // Start provisions the Azure-native ADF-CDC pairing → re-check so the
        // SQL analytics endpoint link/badge appears without a manual refresh.
        if (action === 'start') void reloadSqlPaired();
      }
    } finally { setActing(false); }
  }, [workspaceId, mirrorId, loadDetail, reloadSqlPaired]);

  // Open the wizard to CREATE a new mirror.
  const openNew = useCallback(() => {
    setEditing(false); setWizardInitial(undefined); setWizardOpen(true);
  }, []);

  // Monitor tab — pull the real per-table replication snapshot (status, true row
  // counts, last-sync, ADLS landing probe, ADF run telemetry). GET, no side effects.
  const loadMonitor = useCallback(async () => {
    if (!workspaceId || !mirrorId) return;
    setMonitorLoading(true); setMonitorErr(null);
    try {
      const r = await clientFetch(`/api/items/mirrored-database/${encodeURIComponent(mirrorId)}/monitor?workspaceId=${encodeURIComponent(workspaceId)}`);
      const j = await r.json();
      if (!j.ok) { setMonitorErr(j.error || 'monitor failed'); return; }
      setMonitorData(j);
    } catch (e: any) { setMonitorErr(e?.message || String(e)); }
    finally { setMonitorLoading(false); }
  }, [workspaceId, mirrorId]);

  // Auto-refresh the Monitor grid every 30 s while the Monitor tab is open.
  useEffect(() => {
    if (view !== 'monitor' || !workspaceId || !mirrorId) return;
    void loadMonitor();
    const t = setInterval(() => void loadMonitor(), 30_000);
    return () => clearInterval(t);
  }, [view, workspaceId, mirrorId, loadMonitor]);

  // Lifecycle control — stop / start / restart with a before/after receipt.
  const lifecycle = useCallback(async (action: 'stop' | 'start' | 'restart') => {
    if (!workspaceId || !mirrorId) return;
    setLifecycleBusy(true); setLifecycleMsg(null);
    try {
      const r = await clientFetch(
        `/api/items/mirrored-database/${encodeURIComponent(mirrorId)}/lifecycle?workspaceId=${encodeURIComponent(workspaceId)}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) },
      );
      const j = await r.json();
      if (!j.ok) { setLifecycleMsg(`${action} ${j.gate ? 'gated' : 'failed'}: ${j.gate?.message || j.error}`); await loadMonitor(); return; }
      setLifecycleMsg(`${action} accepted. Status: before=${j.before?.mirroringStatus} → after=${j.after?.mirroringStatus}${j.adfLastRun ? ` · ADF run ${j.adfLastRun.status}` : ''}`);
      await loadMonitor();
      void loadDetail(workspaceId, mirrorId);
    } catch (e: any) { setLifecycleMsg(e?.message || String(e)); }
    finally { setLifecycleBusy(false); }
  }, [workspaceId, mirrorId, loadMonitor, loadDetail]);

  // Open the wizard pre-filled to EDIT the selected mirror's config.
  const openEdit = useCallback(() => {
    const sc = (detail?.source || {}) as any;
    setEditing(true);
    setWizardInitial({
      sourceType: sc.sourceType || 'AzureSqlDatabase',
      server: sc.server || '',
      database: sc.database || '',
      connectionId: sc.connectionId || '',
      tables: Array.isArray(sc.tables) ? sc.tables : [],
      includeIcebergTables: !!sc.includeIcebergTables,
      projectId: sc.projectId || '',
      serviceName: sc.serviceName || '',
      gateway: sc.gateway || '',
      syncUser: sc.syncUser || '',
      syncMode: sc.syncMode,
      displayName: detail?.mirroredDatabase?.displayName || (mirrors || []).find((m) => m.id === mirrorId)?.displayName || '',
    });
    setWizardOpen(true);
  }, [detail, mirrors, mirrorId]);

  // Test the selected mirror's stored source connection (reuses /verify).
  const testConnection = useCallback(async () => {
    const sc = (detail?.source || {}) as any;
    if (!sc.server || !sc.database) { setTestMsg({ intent: 'error', text: 'This mirror has no source server/database set. Edit it first.' }); return; }
    setTesting(true); setTestMsg(null);
    try {
      const r = await clientFetch('/api/items/mirrored-database/verify', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, sourceType: sc.sourceType, server: sc.server, database: sc.database, connectionId: sc.connectionId || undefined, itemId: mirrorId || undefined }),
      });
      const j = await r.json();
      if (j.ok && j.verified) setTestMsg({ intent: 'success', text: j.detail });
      else if (j.ok) setTestMsg({ intent: 'info', text: j.detail });
      else setTestMsg({ intent: 'error', text: j.hint ? `${j.error} — ${j.hint}` : (j.error || 'verification failed') });
    } catch (e: any) { setTestMsg({ intent: 'error', text: e?.message || String(e) }); }
    finally { setTesting(false); }
  }, [detail, workspaceId, mirrorId]);

  const del = useCallback(async () => {
    if (!workspaceId || !mirrorId) return;
    if (!confirm('Delete this mirrored database? This cannot be undone.')) return;
    await clientFetch(`/api/items/mirrored-database/${encodeURIComponent(mirrorId)}?workspaceId=${encodeURIComponent(workspaceId)}`, { method: 'DELETE' });
    setMirrorId(''); setDetail(null);
    await loadList(workspaceId);
  }, [workspaceId, mirrorId, loadList]);

  const status = detail?.status?.status as string | undefined;
  const tables = detail?.tables?.data as Array<any> | undefined;

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Item', actions: [
        { label: 'New mirror', onClick: workspaceId ? openNew : undefined, disabled: !workspaceId,
          title: !workspaceId ? 'Select a workspace first' : undefined },
        { label: 'Edit', onClick: mirrorId && detail ? openEdit : undefined, disabled: !mirrorId || !detail, title: 'Edit this mirror’s source config' },
        { label: 'Delete', onClick: mirrorId ? del : undefined, disabled: !mirrorId },
      ]},
      { label: 'Source', actions: [
        { label: 'Test connection', onClick: mirrorId && detail && !testing ? testConnection : undefined, disabled: !mirrorId || !detail || testing },
      ]},
      { label: 'Replication', actions: [
        { label: 'Start', onClick: mirrorId && !lifecycleBusy ? () => lifecycle('start') : undefined, disabled: !mirrorId || lifecycleBusy },
        { label: 'Stop', onClick: mirrorId && !lifecycleBusy ? () => setConfirmAction('stop') : undefined, disabled: !mirrorId || lifecycleBusy },
        { label: 'Restart', onClick: mirrorId && !lifecycleBusy ? () => setConfirmAction('restart') : undefined, disabled: !mirrorId || lifecycleBusy },
        { label: 'Monitor', onClick: workspaceId && mirrorId ? () => { setView('monitor'); void loadMonitor(); } : undefined, disabled: !workspaceId || !mirrorId },
      ]},
      { label: 'Analytics', actions: [
        { label: 'SQL analytics endpoint',
          onClick: sqlPaired ? () => router.push(`/items/synapse-serverless-sql-pool/${encodeURIComponent(sqlPaired.itemId)}${sqlPaired.database ? `?database=${encodeURIComponent(sqlPaired.database)}` : ''}`) : undefined,
          disabled: !sqlPaired,
          title: sqlPaired ? `Open the paired Serverless SQL endpoint${sqlPaired.endpoint ? ` (${sqlPaired.endpoint})` : ''}` : 'Install the mirror to provision its SQL analytics endpoint' },
      ]},
      { label: 'List', actions: [
        { label: 'Refresh list', onClick: workspaceId ? () => loadList(workspaceId) : undefined, disabled: !workspaceId },
      ]},
    ]},
  ], [workspaceId, mirrorId, detail, acting, testing, lifecycleBusy, del, act, lifecycle, loadDetail, loadList, loadMonitor, openNew, openEdit, testConnection, sqlPaired, router]);

  // SC-2 right details rail — the mirror's REAL source connection + paired
  // Serverless SQL analytics endpoint, with copyable URIs. Azure-native by
  // construction: every value comes from the live /mirrored-database backend.
  const detailsPanel = useMemo(() => {
    if (!mirrorId) return undefined;
    const src = (detail?.source || {}) as { sourceType?: string; server?: string; database?: string; connectionId?: string };
    const tableCount = Array.isArray(tables) ? tables.length : undefined;
    const sections: DetailsSection[] = [
      {
        key: 'source',
        title: 'Source',
        stats: [
          { key: 'type', label: 'Source type', value: src.sourceType || '—' },
          { key: 'status', label: 'Replication status', value: status || '—' },
          ...(typeof tableCount === 'number' ? [{ key: 'tables', label: 'Mirrored tables', value: tableCount }] : []),
        ],
        uris: [
          ...(src.server ? [{ key: 'server', label: 'Source server', value: src.server }] : []),
          ...(src.database ? [{ key: 'db', label: 'Source database', value: src.database, mono: false }] : []),
        ],
      },
      ...(sqlPaired ? [{
        key: 'sql',
        title: 'SQL analytics endpoint',
        uris: [
          ...(sqlPaired.endpoint ? [{ key: 'ep', label: 'Serverless SQL endpoint', value: sqlPaired.endpoint }] : []),
          ...(sqlPaired.database ? [{ key: 'sqldb', label: 'Analytics database', value: sqlPaired.database, mono: false }] : []),
        ],
      }] : []),
    ];
    return (
      <DetailsPanel
        title="Mirror details"
        subtitle={(mirrors || []).find((m) => m.id === mirrorId)?.displayName}
        icon={<Database20Regular />}
        sections={sections}
        related={sqlPaired ? {
          title: 'Related items',
          items: [{
            id: sqlPaired.itemId,
            name: 'SQL analytics endpoint',
            kind: 'Serverless SQL',
            icon: <DatabasePlugConnected20Regular />,
            onClick: () => router.push(`/items/synapse-serverless-sql-pool/${encodeURIComponent(sqlPaired.itemId)}${sqlPaired.database ? `?database=${encodeURIComponent(sqlPaired.database)}` : ''}`),
          }],
        } : undefined}
        error={detail ? undefined : 'Select a mirrored database to see its source connection and analytics endpoint.'}
      />
    );
  }, [mirrorId, detail, tables, status, sqlPaired, mirrors, router]);

  return (
    <ItemEditorChrome item={item} id={id} ribbon={ribbon} rightPanel={detailsPanel} rightPanelLabel="Details" splitKeyPrefix="mirrored-database"
      leftPanel={
        <div className={s.treePad}>
          <div className={s.sectionHead} style={{ marginBottom: tokens.spacingVerticalS }}>
            <Database20Regular className={s.sectionIcon} aria-hidden />
            <Subtitle2>Mirrored databases</Subtitle2>
          </div>
          {!workspaceId && <Caption1>Select a workspace.</Caption1>}
          {workspaceId && mirrors === null && (
            <Skeleton aria-label="Loading mirrored databases…">
              <SkeletonItem size={16} style={{ marginBottom: tokens.spacingVerticalXS }} />
              <SkeletonItem size={16} style={{ width: '80%', marginBottom: tokens.spacingVerticalXS }} />
              <SkeletonItem size={16} style={{ width: '60%' }} />
            </Skeleton>
          )}
          {mirrors && mirrors.length === 0 && !listErr && (
            <EmptyState
              icon={<Database20Regular />}
              title="No mirrored databases"
              body="This workspace has no mirrored databases yet. Create one to replicate an Azure SQL, SQL Server, Snowflake, Cosmos DB, or PostgreSQL source into ADLS Bronze."
              primaryAction={{ label: 'New mirror', onClick: openNew }}
            />
          )}
          <Tree aria-label="Mirrored databases">
            {(mirrors || []).map((m) => (
              <TreeItem key={m.id} itemType="leaf" value={m.id} onClick={() => setMirrorId(m.id)}>
                <TreeItemLayout iconBefore={<Database20Regular />}>
                  {mirrorId === m.id ? <strong>{m.displayName}</strong> : m.displayName}
                </TreeItemLayout>
              </TreeItem>
            ))}
          </Tree>
        </div>
      }
      main={
        <div className={s.pad}>
          <TabList selectedValue={view} onTabSelect={(_, d) => setView(d.value as 'mirror' | 'monitor' | 'security' | 'copilot')}>
            <Tab value="mirror" icon={<Database20Regular />}>Mirroring</Tab>
            <Tab value="monitor" icon={<Eye20Regular />}>Monitor</Tab>
            <Tab value="security" icon={<ShieldTask20Regular />}>Security</Tab>
            <Tab value="copilot" icon={<Sparkle20Regular />}>Copilot</Tab>
          </TabList>
          {view === 'copilot' && (
            mirrorId ? (
              <CopilotBuilderPane
                endpoint={`/api/items/mirrored-database/${encodeURIComponent(mirrorId)}/assist`}
                title="Copilot — manage the mirrored tables in natural language"
                intro="Describe which source tables to add or stop mirroring and Copilot proposes a structured plan grounded on the mirror's real source + current table set. Review, then Apply — a checkpoint is captured first so you can restore. Azure-native (ADF CDC / Synapse Link → Bronze Delta); no Microsoft Fabric mirroring required."
                fieldLabel="Ask Copilot to change the mirror set"
                fieldHint="Plain English. Copilot grounds the plan on the real source + mirrored tables and waits for your approval."
                placeholder={'e.g. "Also mirror dbo.Orders and dbo.Customers, and stop mirroring dbo.AuditLog."'}
                opNoun="change"
                onApplied={() => { if (workspaceId && mirrorId) void loadDetail(workspaceId, mirrorId); }}
              />
            ) : (
              <MessageBar intent="warning"><MessageBarBody>Select or create a mirrored database first — the Copilot builder grounds on a specific mirror&apos;s source and table set.</MessageBarBody></MessageBar>
            )
          )}
          {view === 'security' && (
            <OneLakeSecurityTab itemId={id} itemType="mirrored-database" container="bronze" workspaceId={workspaceId || undefined} fabricItemId={mirrorId || undefined} />
          )}
          {view === 'monitor' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM }}>
              <div className={s.toolbar}>
                <Badge appearance="filled" color="brand" icon={<PulseSquare20Regular />}>Replication monitor</Badge>
                <Button appearance="outline" icon={<ArrowSync20Regular />} disabled={monitorLoading || !mirrorId} onClick={() => void loadMonitor()}>
                  {monitorLoading ? 'Refreshing…' : 'Refresh'}
                </Button>
                {monitorData?.mirroringStatus && (
                  <Badge appearance="filled" color={statusColor(monitorData.mirroringStatus)}>{monitorData.mirroringStatus}</Badge>
                )}
                <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>Auto-refresh every 30 s</Caption1>
                {lifecycleBusy && <Spinner size="tiny" label="Working…" />}
              </div>

              {/* Lifecycle controls — Stop/Start/Restart with confirm for the destructive ones. */}
              <div className={s.toolbar}>
                <Button appearance="primary" icon={<Play20Regular />} disabled={!mirrorId || lifecycleBusy} onClick={() => void lifecycle('start')}>Start</Button>
                <Button appearance="outline" icon={<Stop20Regular />} disabled={!mirrorId || lifecycleBusy} onClick={() => setConfirmAction('stop')}>Stop</Button>
                <Button appearance="outline" icon={<ArrowCounterclockwise20Regular />} disabled={!mirrorId || lifecycleBusy} onClick={() => setConfirmAction('restart')}>Restart</Button>
              </div>

              {/* ADF pipeline-run telemetry bar (provisioner-backed Bronze-copy pipeline). */}
              {monitorData?.adfLastRun && (
                <Caption1 style={{ color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  ADF pipeline <strong>{monitorData.adfLastRun.pipelineName}</strong> · last run <strong>{monitorData.adfLastRun.status}</strong>
                  {monitorData.adfLastRun.runStart ? ` · started ${new Date(monitorData.adfLastRun.runStart).toLocaleString()}` : ''}
                  {monitorData.adfLastRun.durationMs != null ? ` · ${Math.round(monitorData.adfLastRun.durationMs / 1000)}s` : ''}
                </Caption1>
              )}

              {/* Confirm dialog — Stop or Restart. */}
              <Dialog open={!!confirmAction} onOpenChange={(_, d) => { if (!d.open) setConfirmAction(null); }}>
                <DialogSurface>
                  <DialogBody>
                    <DialogTitle>Confirm {confirmAction}</DialogTitle>
                    <DialogContent>
                      {confirmAction === 'stop' && 'Stop replication? Landed data and change-tracking watermarks remain. New source changes will not replicate until you Start. Start to resume.'}
                      {confirmAction === 'restart' && 'Restart replication? All per-table change-tracking watermarks are cleared, so every table is re-snapshotted from scratch on the next run.'}
                    </DialogContent>
                    <DialogActions>
                      <Button appearance="secondary" onClick={() => setConfirmAction(null)}>Cancel</Button>
                      <Button appearance="primary" disabled={lifecycleBusy}
                        onClick={() => { const a = confirmAction!; setConfirmAction(null); void lifecycle(a); }}>
                        {confirmAction === 'stop' ? 'Stop' : 'Restart'}
                      </Button>
                    </DialogActions>
                  </DialogBody>
                </DialogSurface>
              </Dialog>

              {lifecycleMsg && <MessageBar intent="info"><MessageBarBody>{lifecycleMsg}</MessageBarBody></MessageBar>}
              {monitorErr && <MessageBar intent="error"><MessageBarBody>{monitorErr}</MessageBarBody></MessageBar>}
              {!mirrorId && (
                <EmptyState
                  icon={<Eye20Regular />}
                  title="Select a mirrored database"
                  body="Choose a mirrored database from the left panel to view its per-table replication status, row counts, landing files, and last-sync telemetry."
                />
              )}

              {/* Loading skeleton — monitor snapshot in flight, nothing rendered yet. */}
              {mirrorId && monitorData === null && monitorLoading && !monitorErr && (
                <div className={s.tableWrap} style={{ padding: tokens.spacingVerticalM }}>
                  <Skeleton aria-label="Loading replication monitor…">
                    <SkeletonItem size={16} style={{ marginBottom: tokens.spacingVerticalS }} />
                    <SkeletonItem size={12} style={{ width: '90%', marginBottom: tokens.spacingVerticalXS }} />
                    <SkeletonItem size={12} style={{ width: '75%', marginBottom: tokens.spacingVerticalXS }} />
                    <SkeletonItem size={12} style={{ width: '60%' }} />
                  </Skeleton>
                </div>
              )}

              {/* Per-table replication monitor grid (real backend). */}
              {monitorData?.tables && (
                <div className={s.tableWrap}>
                  <Table aria-label="Replication monitor" size="small">
                    <TableHeader><TableRow>
                      <TableHeaderCell>Table</TableHeaderCell>
                      <TableHeaderCell>Status</TableHeaderCell>
                      <TableHeaderCell>Rows</TableHeaderCell>
                      <TableHeaderCell>Landing files</TableHeaderCell>
                      <TableHeaderCell>Last sync</TableHeaderCell>
                      <TableHeaderCell>Error / Note</TableHeaderCell>
                    </TableRow></TableHeader>
                    <TableBody>
                      {(monitorData.tables as any[]).length === 0 && (
                        <TableRow><TableCell colSpan={6}>No tables yet. Start mirroring to populate this view.</TableCell></TableRow>
                      )}
                      {(monitorData.tables as any[]).map((t: any, i: number) => (
                        <TableRow key={`${t.schema}.${t.table}.${i}`}>
                          <TableCell className={s.cell}>{t.schema}.{t.table}</TableCell>
                          <TableCell>
                            <Badge appearance="tint" size="small"
                              color={t.status === 'Replicated' ? 'success' : t.status === 'Error' ? 'severe' : 'informative'}>
                              {t.status}
                            </Badge>
                            {t.mode && (
                              <Badge appearance="outline" size="small" style={{ marginLeft: tokens.spacingHorizontalSNudge }}
                                color={t.mode === 'incremental' ? 'success' : 'informative'}>
                                {t.mode === 'incremental' ? 'Incremental' : 'Snapshot'}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className={s.cell}>{typeof t.rows === 'number' ? t.rows : '—'}</TableCell>
                          <TableCell className={s.cell}>
                            {t.landingFiles != null ? `${t.landingFiles} file${t.landingFiles === 1 ? '' : 's'}` : '—'}
                            {t.landingBytes != null ? ` (${Math.round(t.landingBytes / 1024)} KB)` : ''}
                          </TableCell>
                          <TableCell className={s.cell}>{t.lastSync ? new Date(t.lastSync).toLocaleString() : '—'}</TableCell>
                          <TableCell>
                            {t.error && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>{t.error}</Caption1>}
                            {t.note && !t.error && <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>{t.note}</Caption1>}
                            {!t.error && !t.note && '—'}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}

              {monitorData?.note && (
                <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>{monitorData.note}</Caption1>
              )}
            </div>
          )}
          {view === 'mirror' && (
          <>
          {/* #4081 — if the item record cannot be read, the picker CANNOT be
              initialised to the item's own workspace and falls back to the first
              one the user can see. That fallback is a guess, so it is disclosed
              rather than rendered as if it were the right workspace
              (deploy-integrity.md R7). The rest of the editor keeps rendering
              beneath it (ux-baseline.md). */}
          <QueryErrorBar
            query={itemQ}
            subject="this mirrored database's own record"
            endpoint={`/api/cosmos-items/mirrored-database/${id}`}
            reassurance="The Workspace picker below has fallen back to the first workspace you can see, which may not be the one this item lives in — pick it manually, or Retry."
          />
          <div className={s.toolbar}>
            <Badge appearance="filled" color="brand" icon={<Database20Regular />}>Mirrored Database</Badge>
            <div className={s.wsField}>
              <Caption1>Workspace</Caption1>
              <Select value={workspaceId} onChange={(_, d) => setWorkspaceId(d.value)} disabled={ws.loading || (ws.workspaces?.length ?? 0) === 0}>
                {!workspaceId && <option value="">{ws.loading ? 'Loading workspaces…' : 'Select a workspace'}</option>}
                {(ws.workspaces || []).map((w) => (
                  <option key={w.id} value={w.id}>{w.name}{w.isOnDedicatedCapacity ? ' · F/P SKU' : ''}</option>
                ))}
              </Select>
            </div>
            <Button appearance="outline" icon={<ArrowSync20Regular />} onClick={() => workspaceId && loadList(workspaceId)} disabled={!workspaceId}>Refresh list</Button>
            <Button appearance="outline" icon={<Add20Regular />} disabled={!workspaceId} onClick={openNew}>New mirror</Button>
            {mirrorId && detail && <Button appearance="outline" icon={<PlugConnected20Regular />} onClick={openEdit}>Edit</Button>}
            {mirrorId && detail && <Button appearance="outline" icon={<CheckmarkCircle16Filled />} disabled={testing} onClick={testConnection}>{testing ? 'Testing…' : 'Test connection'}</Button>}
            {sqlPaired && (
              <Button appearance="outline" icon={<DatabasePlugConnected20Regular />}
                onClick={() => router.push(`/items/synapse-serverless-sql-pool/${encodeURIComponent(sqlPaired.itemId)}${sqlPaired.database ? `?database=${encodeURIComponent(sqlPaired.database)}` : ''}`)}
                title={sqlPaired.endpoint ? `Serverless SQL endpoint: ${sqlPaired.endpoint}` : 'Open the paired Serverless SQL analytics endpoint'}>
                SQL analytics endpoint
              </Button>
            )}
            {sqlPaired?.endpoint && (
              <Badge appearance="tint" color="success" title="Synapse Serverless SQL endpoint over the mirror Bronze">{sqlPaired.endpoint}</Badge>
            )}
            {mirrorId && !sqlPaired && !sqlPairedLoading && (
              <MessageBar intent="info" style={{ flexBasis: '100%' }}>
                <MessageBarBody>
                  <MessageBarTitle>No SQL analytics endpoint paired yet</MessageBarTitle>
                  Install the mirror (Azure-native ADF-CDC) to auto-provision the paired Synapse Serverless SQL
                  analytics endpoint over the mirror&apos;s Bronze data.
                </MessageBarBody>
                <MessageBarActions>
                  <Button appearance="primary" size="small" icon={<Play20Regular />}
                    disabled={acting} onClick={() => act('start')}>
                    {acting ? 'Installing…' : 'Install & start mirror'}
                  </Button>
                </MessageBarActions>
              </MessageBar>
            )}
            {/* Only MOUNT the wizard while open. The always-mounted form left
                its Fluent Dialog visible even with open=false (the surface
                didn't unmount), so the create/edit popup got stuck on screen +
                appeared on a fresh /new load. Conditional-mount makes wizardOpen
                the single source of truth: closed → not in the tree at all. */}
            {wizardOpen && (
            <MirrorSourceWizard
              open={wizardOpen}
              editing={editing}
              workspaceId={workspaceId}
              mirrorId={editing ? mirrorId : undefined}
              initialSrc={wizardInitial}
              onClose={() => { setWizardOpen(false); setEditing(false); }}
              onCreated={async (newId) => {
                setWizardOpen(false); setEditing(false);
                if (workspaceId) await loadList(workspaceId);
                if (newId) setMirrorId(newId);
              }}
              onUpdated={async (mid) => {
                setWizardOpen(false); setEditing(false);
                if (workspaceId) await loadList(workspaceId);
                if (workspaceId && mid) loadDetail(workspaceId, mid);
              }}
            />
            )}
            <Button appearance="primary" icon={<Play20Regular />} disabled={!mirrorId || acting} onClick={() => act('start')}>Start</Button>
            <Button appearance="outline" icon={<Pause20Regular />} disabled={!mirrorId || acting} onClick={() => act('stop')}>Stop</Button>
            <Button appearance="subtle" icon={<Delete20Regular />} disabled={!mirrorId} onClick={del}>Delete</Button>
          </div>

          {(ws.error || listErr) && (
            <MessageBar intent="error">
              <MessageBarBody>
                <MessageBarTitle>Workspaces not reachable</MessageBarTitle>
                {ws.error || listErr}
                {(ws.hint || listHint) && <><br /><Caption1>{ws.hint || listHint}</Caption1></>}
              </MessageBarBody>
            </MessageBar>
          )}
          {!ws.loading && !ws.error && (ws.workspaces?.length ?? 0) === 0 && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>No workspaces yet</MessageBarTitle>
                Create a workspace first, then return here to mirror a database into it.
                <br />
                <Button appearance="primary" size="small" style={{ marginTop: tokens.spacingVerticalSNudge }}
                  onClick={() => { try { window.location.assign('/workspaces'); } catch { /* noop */ } }}>
                  Go to workspaces
                </Button>
              </MessageBarBody>
            </MessageBar>
          )}
          {detailErr && <MessageBar intent="error"><MessageBarBody>{detailErr}</MessageBarBody></MessageBar>}
          {actionMsg && <MessageBar intent="info"><MessageBarBody>{actionMsg}</MessageBarBody></MessageBar>}
          {testMsg && <MessageBar intent={testMsg.intent}><MessageBarBody><MessageBarTitle>Connection test</MessageBarTitle>{testMsg.text}</MessageBarBody></MessageBar>}
          {detail?.lastRun?.gate?.code === 'admin_only' && (
            <SqlConnectNotice itemType="mirrored-database" itemId={mirrorId}
              server={detail.lastRun.gate.sqlTarget?.server} database={detail.lastRun.gate.sqlTarget?.database}
              family={detail.lastRun.gate.sqlTarget?.family} />
          )}
          {detail?.lastRun?.gate && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>Mirror not started</MessageBarTitle>
                {detail.lastRun.gate.message}
              </MessageBarBody>
            </MessageBar>
          )}
          {detail?.lastRun?.cdcName && (
            <Caption1 style={{ color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
              ADF CDC: <code>{detail.lastRun.cdcName}</code> · landing <code>{detail.lastRun.basePath}</code>
            </Caption1>
          )}
          {detail?.source?.server && (
            <Caption1 style={{ color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
              Source: <strong>{detail.source.sourceType || 'SQL'}</strong> · <code>{detail.source.server}</code> / <code>{detail.source.database}</code>
              {detail.source.connectionId ? ' · Key Vault connection bound' : ''}
              {Array.isArray(detail.source.tables) && detail.source.tables.length ? ` · ${detail.source.tables.length} table(s) selected` : ''}
              {detail.source.sourceType === 'Snowflake' && detail.source.includeIcebergTables ? ' · Iceberg tables included' : ''}
            </Caption1>
          )}

          {/* Open mirroring (push Parquet → managed Delta) — only for the
              GenericMirror source. Azure-native: ADLS landing → Synapse Spark
              merge → managed Delta, no Microsoft Fabric. */}
          {mirrorId && workspaceId && detail?.source?.sourceType === 'GenericMirror' && (
            <OpenMirrorConfig
              mirrorId={mirrorId}
              workspaceId={workspaceId}
              tableName={detail?.source?.database || 'default'}
            />
          )}

          {/* Detail in flight — a mirror is selected but its status/tables snapshot
              hasn't resolved yet (and no error surfaced). */}
          {mirrorId && !detail && !detailErr && (
            <div className={s.tableWrap} style={{ padding: tokens.spacingVerticalM }}>
              <Skeleton aria-label="Loading mirror detail…">
                <SkeletonItem size={16} style={{ width: '40%', marginBottom: tokens.spacingVerticalS }} />
                <SkeletonItem size={12} style={{ marginBottom: tokens.spacingVerticalXS }} />
                <SkeletonItem size={12} style={{ width: '85%', marginBottom: tokens.spacingVerticalXS }} />
                <SkeletonItem size={12} style={{ width: '65%' }} />
              </Skeleton>
            </div>
          )}

          {mirrorId && detail && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM, flexWrap: 'wrap' }}>
                <Badge appearance="filled" color={statusColor(status)}>{status || 'Unknown'}</Badge>
                <Caption1>id: <code>{mirrorId.slice(0, 8)}</code></Caption1>
                {detail.status?.error && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>{detail.status.error}</Caption1>}
              </div>

              <div className={s.sectionHead}>
                <Table20Regular className={s.sectionIcon} aria-hidden />
                <Subtitle2>Tables replication ({tables?.length ?? 0})</Subtitle2>
              </div>
              <div className={s.tableWrap}>
                <Table aria-label="Tables" size="small">
                  <TableHeader><TableRow>
                    <TableHeaderCell>Schema</TableHeaderCell>
                    <TableHeaderCell>Table</TableHeaderCell>
                    <TableHeaderCell>Status</TableHeaderCell>
                    <TableHeaderCell>Rows</TableHeaderCell>
                    <TableHeaderCell>Bytes</TableHeaderCell>
                    <TableHeaderCell>Last sync</TableHeaderCell>
                    <TableHeaderCell>Query</TableHeaderCell>
                  </TableRow></TableHeader>
                  <TableBody>
                    {(!tables || tables.length === 0) && (
                      <TableRow><TableCell colSpan={7}>No tables status yet. Start mirroring to begin replication.</TableCell></TableRow>
                    )}
                    {(tables || []).map((t, i) => (
                      <TableRow key={`${t.sourceSchemaName || ''}.${t.sourceTableName || i}`}>
                        <TableCell>{t.sourceSchemaName || '—'}</TableCell>
                        <TableCell>{t.sourceTableName || '—'}</TableCell>
                        <TableCell>
                          {t.status || '—'}
                          {t.mode && (
                            <Badge
                              appearance="tint"
                              color={t.mode === 'incremental' ? 'success' : 'informative'}
                              size="small"
                              style={{ marginLeft: tokens.spacingHorizontalSNudge }}
                              title={t.syncVersion != null ? `Change-tracking watermark: v${t.syncVersion}` : undefined}
                            >
                              {t.mode === 'incremental' ? 'Incremental' : 'Snapshot'}
                            </Badge>
                          )}
                          {t.note && <Caption1 style={{ display: 'block', color: tokens.colorNeutralForeground3 }}>{t.note}</Caption1>}
                          {t.error && <Caption1 style={{ display: 'block', color: tokens.colorPaletteRedForeground1 }}>{t.error}</Caption1>}
                        </TableCell>
                        <TableCell className={s.cell}>{t.metrics?.processedRows ?? '—'}{t.truncated ? ' (capped)' : ''}</TableCell>
                        <TableCell className={s.cell}>{t.metrics?.processedBytes ?? '—'}</TableCell>
                        <TableCell className={s.cell}>{t.metrics?.lastSyncDateTime || '—'}</TableCell>
                        <TableCell>
                          {t.openrowset
                            ? <Button size="small" appearance="subtle" onClick={() => { try { void navigator.clipboard.writeText(t.openrowset); setActionMsg(`Copied the Synapse Serverless query for ${t.sourceSchemaName}.${t.sourceTableName}. Paste it into a Synapse serverless SQL query.`); } catch { /* clipboard unavailable */ } }}>Copy SQL</Button>
                            : '—'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
          </>
          )}
        </div>
      }
    />
  );
}
