'use client';

import { clientFetch } from '@/lib/client-fetch';
/**
 * MirrorSourceWizard — the standalone New/Edit-mirrored-database wizard.
 *
 * Extracted from MirroredDatabaseEditor so the multi-source create/edit flow is
 * a self-contained, testable surface. Four steps:
 *   1. Source type — icon cards (Azure SQL DB/MI, PostgreSQL, Cosmos DB,
 *      Snowflake, SQL Server, Open mirroring).
 *   2. Connection & auth — pick/create a Loom Connection (credentials in Key
 *      Vault, never plaintext) + server/database, with a real Verify probe.
 *   3. Tables — load the source's real tables and pick an include subset (empty
 *      = mirror everything the engine discovers). When editing an existing
 *      mirror, tables load through the credential-aware per-item route that
 *      resolves the connection's Key Vault secretRef; pre-create uses the flat
 *      enumerator.
 *   4. Name & review — POST (create) or PATCH (edit) the mirror.
 *
 * All backends are real (no-vaporware.md): /api/connections, /verify,
 * /[id]/tables, /source-tables, and the create/edit item routes.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Subtitle2, Body1, Caption1, Badge, Button, Input, Field, Dropdown, Option, OptionGroup, Divider, Checkbox,

  Table, TableBody, TableRow, TableCell, TableHeader, TableHeaderCell, Spinner,
  MessageBar, MessageBarBody, MessageBarTitle,
  Dialog, DialogSurface, DialogTitle, DialogBody, DialogContent, DialogActions,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  Add20Regular, ArrowSync20Regular, Database20Regular,
  PlugConnected20Regular, Key16Regular, CheckmarkCircle16Filled,
  Layer20Regular, Edit20Regular, Beaker20Regular,
  CheckmarkCircle20Regular, DismissCircle20Regular, Warning20Regular,
} from '@fluentui/react-icons';
import { ConnectionBuilder, type ConnectionView } from '@/lib/components/connections/connection-builder';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import {
  MIRROR_SOURCE_CONN_TYPES, MIRROR_SOURCE_LABEL, describeMirrorConnMismatch,
  type MirrorSourceId,
} from '@/lib/azure/mirror-source-compat';
import { useSharedEditorStyles } from '../shared-styles';

export interface MirrorTableSpec { schema: string; table: string; isIceberg?: boolean }


/**
 * Mirroring source types → display name, an accent color, and the Loom
 * Connection types that can back them. Each gets its own card in the wizard.
 *
 * `name` and `connTypes` are READ FROM `mirror-source-compat`, never restated
 * here: that module is the same source of truth the server-side refusal uses,
 * so the picker cannot come to a different conclusion about what is compatible
 * than the route that enumerates the tables. Only `accent` (pure styling) and
 * `external` (a client-side deep link) are local to this file.
 */
export const MIRROR_SOURCES: { id: MirrorSourceId; name: string; accent: string; connTypes: string[]; external?: string }[] = [
  { id: 'AzureSqlDatabase', name: MIRROR_SOURCE_LABEL.AzureSqlDatabase, accent: '#0078d4', connTypes: MIRROR_SOURCE_CONN_TYPES.AzureSqlDatabase },
  { id: 'AzureSqlMI', name: MIRROR_SOURCE_LABEL.AzureSqlMI, accent: '#0063b1', connTypes: MIRROR_SOURCE_CONN_TYPES.AzureSqlMI },
  { id: 'AzurePostgreSql', name: MIRROR_SOURCE_LABEL.AzurePostgreSql, accent: '#336791', connTypes: MIRROR_SOURCE_CONN_TYPES.AzurePostgreSql },
  { id: 'CosmosDb', name: MIRROR_SOURCE_LABEL.CosmosDb, accent: '#3999c6', connTypes: MIRROR_SOURCE_CONN_TYPES.CosmosDb },
  { id: 'Snowflake', name: MIRROR_SOURCE_LABEL.Snowflake, accent: '#29b5e8', connTypes: MIRROR_SOURCE_CONN_TYPES.Snowflake },
  { id: 'GoogleBigQuery', name: MIRROR_SOURCE_LABEL.GoogleBigQuery, accent: '#4285f4', connTypes: MIRROR_SOURCE_CONN_TYPES.GoogleBigQuery },
  { id: 'Oracle', name: MIRROR_SOURCE_LABEL.Oracle, accent: '#c74634', connTypes: MIRROR_SOURCE_CONN_TYPES.Oracle },

  { id: 'SqlServer2025', name: MIRROR_SOURCE_LABEL.SqlServer2025, accent: '#a4262c', connTypes: MIRROR_SOURCE_CONN_TYPES.SqlServer2025 },
  { id: 'MSSQL', name: MIRROR_SOURCE_LABEL.MSSQL, accent: '#a4262c', connTypes: MIRROR_SOURCE_CONN_TYPES.MSSQL },
  { id: 'GenericMirror', name: MIRROR_SOURCE_LABEL.GenericMirror, accent: '#5c2d91', connTypes: MIRROR_SOURCE_CONN_TYPES.GenericMirror },
  // Databricks Unity Catalog is a *dedicated* Loom item type (`mirrored-databricks`)
  // — it mounts a UC catalog read-only into OneLake (metastore + catalog selection,
  // not server/database/tables), so this card routes to that editor instead of the
  // generic mirrored-database flow. `external` = the deep link to its New editor.
  { id: 'DatabricksUC', name: MIRROR_SOURCE_LABEL.DatabricksUC, accent: '#ff3621', connTypes: MIRROR_SOURCE_CONN_TYPES.DatabricksUC, external: '/items/mirrored-databricks/new' },
];

/** Sources whose connection needs a GCP project id + dataset rather than a SQL server FQDN. */
const BIGQUERY_SOURCES = new Set(['GoogleBigQuery']);
/** Sources whose connection needs a self-hosted/on-prem gateway (IR) + sync user. */
const GATEWAY_SOURCES = new Set(['Oracle']);

/**
 * Ongoing-replication mode — a fixed allowlist (loom-no-freeform-config) carried
 * into mirroring.json `source.typeProperties.syncMode` and consumed by the engine.
 *
 * The LABELS are per-source-family, because the same mode id means genuinely
 * different things per backend and a control must not promise what its backend
 * does not do (`no-vaporware.md`). On the SQL/PG/Cosmos engines `incremental`
 * really is "only the rows that changed" — Change Tracking, a monotonic
 * watermark, or the Cosmos `_ts` feed. On the ADF Copy engine (Snowflake) it is
 * a scheduled **full reload**: the ADF Snowflake connector exposes no CDC
 * source, so every run re-copies the whole table. Labelling that "changed rows since
 * last sync" — while the note directly below it said "full refresh" — put a
 * contradiction on one screen with the misleading half selected by DEFAULT.
 */
const SYNC_MODE_IDS = ['incremental', 'snapshot', 'continuous'] as const;
type SyncModeId = (typeof SYNC_MODE_IDS)[number];

/** Sources whose ongoing sync is an ADF Copy full reload, not row-level CDC. */
const FULL_RELOAD_SOURCES = new Set(['Snowflake', 'GoogleBigQuery', 'Oracle']);

export function syncModeOptions(sourceType: string): { id: SyncModeId; name: string }[] {

  if (FULL_RELOAD_SOURCES.has(sourceType)) {
    return [
      { id: 'incremental', name: 'Scheduled refresh (full reload on a schedule)' },
      { id: 'snapshot', name: 'Snapshot (one full load, no schedule)' },
      { id: 'continuous', name: 'Continuous (full reload every 15 minutes)' },
    ];
  }
  return [
    { id: 'incremental', name: 'Incremental (changed rows since last sync)' },
    { id: 'snapshot', name: 'Snapshot (full reload every run)' },
    { id: 'continuous', name: 'Continuous (ADF CDC / scheduled copy when configured)' },
  ];
}


/**
 * Per-source plain-English description of HOW ongoing sync works for that source
 * — so the operator sees the real engine path, not a generic label. Grounds the
 * sync-mode control in the actual Azure-native backend.
 */
export const SOURCE_SYNC_NOTE: Record<string, string> = {

  AzureSqlDatabase: 'SQL Change Tracking drives incremental deltas; set the ADF CDC env vars for continuous Delta CDC.',
  AzureSqlMI: 'SQL Change Tracking drives incremental deltas; set the ADF CDC env vars for continuous Delta CDC.',
  SqlServer2025: 'SQL Change Tracking drives incremental deltas; set the ADF CDC env vars for continuous Delta CDC.',
  MSSQL: 'SQL Change Tracking drives incremental deltas; set the ADF CDC env vars for continuous Delta CDC.',
  AzurePostgreSql: 'Watermark-incremental on a monotonic column (updated-at timestamp / serial id). Insert/update fidelity; deletes are a disclosed follow-up.',
  CosmosDb: 'Change-feed `_ts`-watermark incremental — each run reads only documents changed since the last sync.',
  Snowflake: 'ADF Copy runtime. Snapshot = one full load, no trigger. Incremental = re-copied on the deployment cadence via a schedule trigger. Continuous = a 15-minute tumbling window (max 1 concurrent). Every run is a full refresh — the ADF Snowflake connector has no CDC source — and the previous copy is deleted only after the new one succeeds, so a failed run leaves the last good snapshot in place.',

  GoogleBigQuery: 'ADF Copy backend (Google BigQuery V2 connector → Bronze) once the ADF linked services are configured.',
  Oracle: 'ADF Copy backend through the on-prem data gateway → Bronze once the ADF linked services are configured.',
  GenericMirror: 'Open mirroring — your producer pushes Parquet to the landing zone; a Spark job merges it into managed Delta.',
};

const useLocalStyles = makeStyles({
  tableLoading: { display: 'flex', alignItems: 'center', padding: tokens.spacingVerticalM, marginTop: tokens.spacingVerticalS },
  sourceGrid: { marginTop: tokens.spacingVerticalS },
  card: {
    position: 'relative',
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS,
    padding: tokens.spacingVerticalM, borderRadius: tokens.borderRadiusLarge, cursor: 'pointer',
    border: `1px solid ${tokens.colorNeutralStroke2}`, borderLeftWidth: '4px',
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4,
    transitionProperty: 'transform, box-shadow', transitionDuration: tokens.durationFaster,
    ':hover': { transform: 'translateY(-2px)', boxShadow: tokens.shadow16, borderTopColor: tokens.colorNeutralStroke1, borderRightColor: tokens.colorNeutralStroke1, borderBottomColor: tokens.colorNeutralStroke1, borderLeftColor: tokens.colorNeutralStroke1 },
    ':focus-visible': { outline: `2px solid ${tokens.colorStrokeFocus2}`, outlineOffset: '1px' },
  },
  cardActive: { outline: `2px solid ${tokens.colorBrandStroke1}`, outlineOffset: '-1px', backgroundColor: tokens.colorBrandBackground2 },
  cardIcon: { display: 'flex', alignItems: 'center', justifyContent: 'center', width: '34px', height: '34px', flexShrink: 0, borderRadius: tokens.borderRadiusMedium, color: tokens.colorNeutralForegroundOnBrand },
  cardLabel: { minWidth: 0, overflow: 'hidden', '& > *': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
  cardCheck: { marginLeft: 'auto', flexShrink: 0, color: tokens.colorBrandForeground1 },
  wizard: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL, minWidth: '560px', maxWidth: '640px' },
  stepHead: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS },
  stepNum: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', borderRadius: '50%', backgroundColor: tokens.colorBrandBackground, color: tokens.colorNeutralForegroundOnBrand, fontSize: tokens.fontSizeBase200, fontWeight: tokens.fontWeightSemibold },
  connRow: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS },
  summary: { display: 'grid', gridTemplateColumns: '110px 1fr', rowGap: tokens.spacingVerticalXS, columnGap: tokens.spacingHorizontalM, padding: tokens.spacingVerticalM, borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground2 },
  sumKey: { color: tokens.colorNeutralForeground3 },
  icebergCard: {
    display: 'flex', alignItems: 'flex-start', gap: tokens.spacingHorizontalM,
    marginTop: tokens.spacingVerticalS, padding: tokens.spacingVerticalM,
    borderRadius: tokens.borderRadiusMedium, border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderLeft: `4px solid ${tokens.colorBrandStroke1}`, backgroundColor: tokens.colorNeutralBackground2,
  },
  icebergIcon: {
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    width: '28px', height: '28px', flexShrink: 0, borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground1,
  },
  icebergBody: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, minWidth: 0 },
  syncCard: {
    display: 'flex', alignItems: 'flex-start', gap: tokens.spacingHorizontalM,
    marginTop: tokens.spacingVerticalM, padding: tokens.spacingVerticalM,
    borderRadius: tokens.borderRadiusMedium, border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderLeft: `4px solid ${tokens.colorBrandStroke1}`, backgroundColor: tokens.colorNeutralBackground2,
  },
  syncBody: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, flexGrow: 1, minWidth: 0 },
  // Badge rows wrap and truncate — ux-baseline.md: a badge row that overlaps at
  // any width is a defect, so the name shrinks and the badge never collides.
  tableCellRow: {
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS,
    flexWrap: 'wrap', minWidth: 0,
  },
  tableCellName: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});


function useStyles() {
  const shared = useSharedEditorStyles();
  const local = useLocalStyles();
  return useMemo(() => ({ ...shared, ...local }), [shared, local]);
}

function toB64(s: string): string {
  return typeof window === 'undefined' ? Buffer.from(s, 'utf-8').toString('base64')
    : btoa(unescape(encodeURIComponent(s)));
}

export interface MirrorSourceWizardProps {
  open: boolean;
  editing: boolean;
  workspaceId: string;
  /** Present when editing — the mirror being edited (enables credential-aware table load). */
  mirrorId?: string;
  /** Prefill for the edit flow. */
  initialSrc?: {
    sourceType?: string; server?: string; database?: string; connectionId?: string;
    tables?: MirrorTableSpec[]; displayName?: string;
    /** Snowflake-only: also mirror Snowflake-managed Iceberg tables. */
    includeIcebergTables?: boolean;
    /** BigQuery: GCP project id (lands in source.typeProperties.projectId). */
    projectId?: string;
    /** Oracle: TNS service name / SID (the connectable "database" surrogate). */
    serviceName?: string;
    /** Oracle: on-prem data gateway / self-hosted IR name that reaches the source. */
    gateway?: string;
    /** Oracle: the source sync user the engine connects as. */
    syncUser?: string;
    /** Ongoing-replication mode (mirroring.json source.typeProperties.syncMode). */
    syncMode?: 'snapshot' | 'incremental' | 'continuous';
  };
  onClose: () => void;
  onCreated: (mirrorId: string, displayName: string) => void;
  onUpdated: (mirrorId: string) => void;
}

const tkey = (t: MirrorTableSpec) => `${t.schema}.${t.table}`;

export function MirrorSourceWizard(props: MirrorSourceWizardProps) {
  const { open, editing, workspaceId, mirrorId, initialSrc, onClose, onCreated, onUpdated } = props;
  const s = useStyles();

  // NO PRE-SELECTION. This was `useState('AzureSqlDatabase')`, and that default
  // is what made the Snowflake incident reachable: step 1 says "Choose a source"
  // while having already chosen one, so an operator who went straight to the
  // connection picker shipped a mirror typed Azure SQL with a Snowflake
  // connection bound. An empty string means the user's choice is the only thing
  // that can set it — the wizard never guesses a backend on their behalf.
  const [createSrc, setCreateSrc] = useState('');
  const [createServer, setCreateServer] = useState('');
  const [createDb, setCreateDb] = useState('');
  const [createName, setCreateName] = useState('');
  // Source-specific credential fields. BigQuery uses projectId + dataset (=database);
  // Oracle uses serviceName + gateway (on-prem data gateway / SHIR) + syncUser.
  const [projectId, setProjectId] = useState('');
  const [serviceName, setServiceName] = useState('');
  const [gateway, setGateway] = useState('');
  const [syncUser, setSyncUser] = useState('');
  const [connId, setConnId] = useState('');
  // Snowflake-only: also mirror Snowflake-managed Iceberg tables (Fabric Build
  // 2026 parity). When on, the engine enumerates + replicates Iceberg tables
  // alongside standard tables; the Azure-native path reads the Iceberg metadata
  // from the source and lands the data as Bronze Delta.
  const [includeIceberg, setIncludeIceberg] = useState(false);
  // Ongoing-replication mode (fixed allowlist). Default incremental — only
  // changed rows/docs ship after the initial load.
  const [syncMode, setSyncMode] = useState<'incremental' | 'snapshot' | 'continuous'>('incremental');
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [connBuilderOpen, setConnBuilderOpen] = useState(false);
  const [availTables, setAvailTables] = useState<MirrorTableSpec[] | null>(null);
  const [tablesLoading, setTablesLoading] = useState(false);
  const [tablesMsg, setTablesMsg] = useState<string | null>(null);
  const [selTables, setSelTables] = useState<Set<string>>(new Set());
  const [verify, setVerify] = useState<{ status: 'idle' | 'busy' | 'ok' | 'warn' | 'err'; msg?: string }>({ status: 'idle' });
  const [connTest, setConnTest] = useState<{ status: 'idle' | 'busy' | 'ok' | 'warn' | 'err'; msg?: string }>({ status: 'idle' });
  const [editConnOpen, setEditConnOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  /** Set when picking a connection auto-corrected the source type, so the switch is disclosed rather than silent. */
  const [autoSwitched, setAutoSwitched] = useState<{ to: MirrorSourceId; connName: string } | null>(null);

  // `null` until the operator picks — NOT a fallback to MIRROR_SOURCES[0]. The
  // old `|| MIRROR_SOURCES[0]` was the second half of the hardcoded default:
  // with no explicit pick every downstream read still resolved to Azure SQL.
  const srcDef = useMemo(() => MIRROR_SOURCES.find((x) => x.id === createSrc) || null, [createSrc]);
  const isBigQuery = BIGQUERY_SOURCES.has(createSrc);
  const isOracle = GATEWAY_SOURCES.has(createSrc);
  // Cosmos DB's change-feed engine connects via the Cosmos connection (account
  // + database) and never uses a SQL server FQDN, so the Server field is hidden
  // and dropped from the Start/verify gate (audit ui-gap: mirroring / Cosmos
  // start gate — gate on database only).
  const isCosmos = createSrc === 'CosmosDb';
  // Snowflake addresses its source with an account identifier + warehouse +
  // role, all of which live on the Snowflake connection — so the generic
  // "Server / host" labels would be wrong here.
  const isSnowflake = createSrc === 'Snowflake';
  // Pre-select the connection type when the source has exactly one, so "New
  // connection" from a Snowflake mirror opens ON Snowflake rather than making
  // the user find it (auto-bind-by-default: no user-performed plumbing).
  const connLockType = srcDef && srcDef.connTypes.length === 1 ? srcDef.connTypes[0] : undefined;

  // Mode labels follow the SOURCE's real backend — see syncModeOptions.
  const syncModes = useMemo(() => syncModeOptions(createSrc), [createSrc]);


  // How many discovered tables are Snowflake-managed Iceberg — null when the
  // source has not been enumerated yet. Drives the Iceberg card's live count so
  // the toggle states a real fact about THIS database, not a generic promise.
  const icebergCount = useMemo(
    () => (availTables ? availTables.filter((t) => t.isIceberg).length : null),
    [availTables],
  );

  /**
   * The tables offered for selection. When "Include Iceberg tables" is off,
   * Snowflake-managed Iceberg tables are withheld — matching exactly what the
   * engine will replicate, so the wizard can never offer a table the mirror
   * would then skip.
   */
  const visibleTables = useMemo(() => {
    if (!availTables) return null;
    if (createSrc !== 'Snowflake' || includeIceberg) return availTables;
    return availTables.filter((t) => !t.isIceberg);
  }, [availTables, createSrc, includeIceberg]);



  // Selecting a source resets its connection + source-specific fields so the
  // next step starts clean. Shared by click and keyboard (Enter/Space).
  const pickSource = useCallback((srcId: string) => {
    setCreateSrc(srcId); setConnId(''); setAvailTables(null); setSelTables(new Set());
    setTablesMsg(null); setProjectId(''); setServiceName(''); setGateway(''); setSyncUser('');
    setVerify({ status: 'idle' }); setAutoSwitched(null);
    if (srcId !== 'Snowflake') setIncludeIceberg(false);
  }, []);

  const loadConnections = useCallback(async () => {
    try {
      const r = await clientFetch('/api/connections');
      const j = await r.json();
      if (j.ok) setConnections(j.connections || []);
    } catch { /* honest empty */ }
  }, []);

  // Prefill on open. Edit → initialSrc; New → defaults.
  useEffect(() => {
    if (!open) return;
    void loadConnections();
    if (editing && initialSrc) {
      // No `|| 'AzureSqlDatabase'` fallback: a stored mirror with no source type
      // recorded is an UNKNOWN, and defaulting an unknown to Azure SQL is how a
      // Snowflake mirror got read over TDS in the first place.
      setCreateSrc(initialSrc.sourceType || '');
      setCreateServer(initialSrc.server || '');
      setCreateDb(initialSrc.database || '');
      setConnId(initialSrc.connectionId || '');
      setCreateName(initialSrc.displayName || '');
      setProjectId(initialSrc.projectId || '');
      setServiceName(initialSrc.serviceName || '');
      setGateway(initialSrc.gateway || '');
      setSyncUser(initialSrc.syncUser || '');
      setSelTables(new Set((initialSrc.tables || []).map(tkey)));
      setIncludeIceberg(!!initialSrc.includeIcebergTables);
      setSyncMode(initialSrc.syncMode === 'snapshot' || initialSrc.syncMode === 'continuous' ? initialSrc.syncMode : 'incremental');
    } else {
      setCreateSrc(''); setCreateServer(''); setCreateDb(''); setConnId(''); setCreateName('');
      setProjectId(''); setServiceName(''); setGateway(''); setSyncUser('');
      setSelTables(new Set());
      setIncludeIceberg(false);
      setSyncMode('incremental');
    }
    setAvailTables(null); setTablesMsg(null); setVerify({ status: 'idle' }); setCreateErr(null); setAutoSwitched(null);
  }, [open, editing, initialSrc, loadConnections]);

  // Connections recommended for this source (type matches the source's backends)
  // vs everything else the user has created. We NEVER hide a created connection —
  // an operator who made a connection must always be able to pick it (the strict
  // type filter used to drop every non-exact-match connection). Recommended ones
  // surface first; the rest appear under "Other connections".
  const compatibleConns = useMemo(
    () => (srcDef ? connections.filter((c) => srcDef.connTypes.includes(c.type)) : []),
    [connections, srcDef],
  );
  const otherConns = useMemo(
    () => (srcDef ? connections.filter((c) => !srcDef.connTypes.includes(c.type)) : connections),
    [connections, srcDef],
  );
  const pickedConn = useMemo(() => connections.find((c) => c.id === connId) || null, [connections, connId]);

  /**
   * The bound connection addresses a different system than the chosen source
   * type — computed from the SAME module the BFF refuses with, so the wizard
   * and the route can never disagree. Non-null blocks Load tables and Create.
   */
  const connMismatch = useMemo(
    () => (pickedConn
      ? describeMirrorConnMismatch({ sourceType: createSrc, connType: pickedConn.type, connName: pickedConn.name })
      : null),
    [pickedConn, createSrc],
  );

  /**
   * Move the mirror onto the source type a connection actually belongs to.
   *
   * Used two ways: automatically when a picked connection's type maps to
   * EXACTLY ONE source (there is nothing to ask — auto-bind-by-default), and
   * from the "Switch to …" buttons on the mismatch bar when it maps to several.
   * Unlike `pickSource` this KEEPS the connection: the connection is the thing
   * the operator chose deliberately; the source type is what was wrong.
   */
  const adoptSourceForConn = useCallback((to: MirrorSourceId, disclose?: { connName: string }) => {
    setCreateSrc(to);
    setAvailTables(null); setSelTables(new Set()); setTablesMsg(null);
    setProjectId(''); setServiceName(''); setGateway(''); setSyncUser('');
    setVerify({ status: 'idle' });
    if (to !== 'Snowflake') setIncludeIceberg(false);
    setAutoSwitched(disclose ? { to, connName: disclose.connName } : null);
  }, []);

  /**
   * Selecting a connection. When its type can only belong to one source type and
   * that is not the one currently chosen, switch — rather than letting the user
   * carry a mismatch forward into a create. This is the interactive path only;
   * an ALREADY-SAVED mismatch (opening Edit on the mirror this defect produced)
   * is surfaced as a Fix-it bar instead, because silently rewriting a stored
   * item's source type on open would be a surprise, not a repair.
   */
  const chooseConnection = useCallback((id: string, known?: ConnectionView) => {
    setConnId(id); setConnTest({ status: 'idle' }); setAutoSwitched(null);
    // `known` is passed by the "New connection" path: `setConnections` has not
    // flushed yet when this runs, so the state array does NOT contain the
    // just-created connection and a lookup would silently find nothing.
    const c = known || connections.find((x) => x.id === id);
    if (!c) return;
    const mm = describeMirrorConnMismatch({ sourceType: createSrc, connType: c.type, connName: c.name });
    if (mm && mm.candidates.length === 1) adoptSourceForConn(mm.candidates[0], { connName: c.name });
  }, [connections, createSrc, adoptSourceForConn]);

  useEffect(() => {
    if (pickedConn) {
      if (pickedConn.host) setCreateServer(pickedConn.host);
      if (pickedConn.database) setCreateDb(pickedConn.database);
    }
  }, [pickedConn]);

  // Effective {server, database} the engine/BFF consume — BigQuery uses
  // projectId/dataset, Oracle uses host/serviceName, everything else server/db.
  const effServer = useMemo(
    () => (isBigQuery ? (projectId.trim() || createServer.trim()) : createServer.trim()),
    [isBigQuery, projectId, createServer],
  );
  const effDb = useMemo(
    () => (isBigQuery ? createDb.trim() : isOracle ? (serviceName.trim() || createDb.trim()) : createDb.trim()),
    [isBigQuery, isOracle, createDb, serviceName],
  );

  const loadSourceTables = useCallback(async () => {
    // Refuse the mismatch locally too. The BFF refuses it as well (that is the
    // real guard), but round-tripping only to be told the source type is wrong
    // is exactly the dead end this fix removes.
    if (connMismatch) { setTablesMsg(connMismatch.message); setAvailTables(null); return; }
    if (!effServer && createSrc !== 'CosmosDb') { setTablesMsg(isBigQuery ? 'Enter the GCP project and dataset first.' : 'Enter the server/host and database first.'); return; }
    if (!effDb) { setTablesMsg(isBigQuery ? 'Enter the dataset first.' : isOracle ? 'Enter the service name first.' : 'Enter the database first.'); return; }
    setTablesLoading(true); setTablesMsg(null); setAvailTables(null);
    try {
      // Editing an existing mirror → credential-aware per-item route (resolves the
      // stored connection's Key Vault secretRef). Pre-create → flat enumerator.
      const r = mirrorId
        ? await clientFetch(`/api/items/mirrored-database/${encodeURIComponent(mirrorId)}/tables?workspaceId=${encodeURIComponent(workspaceId)}`)
        : await clientFetch('/api/items/mirrored-database/source-tables', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            // connectionId lets the Snowflake enumerator build (or reuse) the
            // mirror's own ADF linked service, so pre-create "Load tables"
            // reads the source with the SAME credential Start will use.
            body: JSON.stringify({ workspaceId, sourceType: createSrc, server: effServer, database: effDb, connectionId: connId || undefined }),
          });
      const j = await r.json();
      if (!j.ok) { setTablesMsg(j.error || 'Could not list tables.'); setAvailTables([]); return; }
      setAvailTables(j.tables || []);
      if (!(j.tables || []).length) setTablesMsg('No tables found.');
    } catch (e: any) { setTablesMsg(e?.message || String(e)); setAvailTables([]); }
    finally { setTablesLoading(false); }
  }, [createSrc, effServer, effDb, isBigQuery, isOracle, mirrorId, workspaceId, connId, connMismatch]);


  const runVerify = useCallback(async () => {
    if ((!effServer && !isCosmos) || !effDb) { setVerify({ status: 'err', msg: isBigQuery ? 'Enter the GCP project and dataset first.' : isOracle ? 'Enter the host and service name first.' : isCosmos ? 'Enter the database first.' : 'Enter the server and database first.' }); return; }
    setVerify({ status: 'busy' });
    try {
      const r = await clientFetch('/api/items/mirrored-database/verify', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, sourceType: createSrc, server: effServer, database: effDb, connectionId: connId || undefined, itemId: mirrorId || undefined }),
      });
      const j = await r.json();
      if (j.ok && j.verified) setVerify({ status: 'ok', msg: j.detail });
      else if (j.ok) setVerify({ status: 'warn', msg: j.detail });
      else setVerify({ status: 'err', msg: j.hint ? `${j.error} — ${j.hint}` : (j.error || 'verification failed') });
    } catch (e: any) { setVerify({ status: 'err', msg: e?.message || String(e) }); }
  }, [workspaceId, createSrc, effServer, effDb, isBigQuery, isOracle, isCosmos, connId, mirrorId]);

  const testConnection = useCallback(async () => {
    if (!pickedConn) return;
    setConnTest({ status: 'busy' });
    try {
      const r = await clientFetch(`/api/connections/${encodeURIComponent(pickedConn.id)}/test`, { method: 'POST' });
      const j = await r.json();
      if (!r.ok || !j.ok) {
        setConnTest({ status: 'err', msg: j.hint ? `${j.error} — ${j.hint}` : (j.error || 'test failed') });
      } else if (j.reachable) {
        setConnTest({ status: 'ok', msg: j.detail || 'Connection successful.' });
      } else {
        setConnTest({ status: 'warn', msg: j.detail || 'Connection validated on first use.' });
      }
    } catch (e: any) {
      setConnTest({ status: 'err', msg: e?.message || String(e) });
    }
  }, [pickedConn]);

  const submit = useCallback(async () => {
    // A source type is now REQUIRED (no hardcoded default), and a mirror is
    // never written while its source type contradicts its connection.
    if (!workspaceId || !createName.trim() || !createSrc || connMismatch) return;
    setCreateBusy(true); setCreateErr(null);
    try {
      // Iceberg-table inclusion is Snowflake-only (Fabric Build 2026 parity).
      const wantIceberg = createSrc === 'Snowflake' && includeIceberg;
      // The engine reads a flat {server, database} pair (effServer/effDb,
      // memoized above). BigQuery has no SQL server FQDN — the connectable
      // "database" is the dataset, plus a GCP projectId. Oracle's connectable
      // "database" is the TNS service name, with an on-prem data gateway (SHIR) +
      // a sync user. Map source-specific fields onto the canonical pair so
      // Start/verify/source-tables all work unchanged.
      const sourceTypeProps: Record<string, unknown> = { server: effServer, database: effDb };
      if (isBigQuery && projectId.trim()) sourceTypeProps.projectId = projectId.trim();
      if (isOracle) {
        if (serviceName.trim()) sourceTypeProps.serviceName = serviceName.trim();
        if (gateway.trim()) sourceTypeProps.gateway = gateway.trim();
        if (syncUser.trim()) sourceTypeProps.syncUser = syncUser.trim();
      }
      if (wantIceberg) sourceTypeProps.includeIcebergTables = true;
      sourceTypeProps.syncMode = syncMode;
      const mirroringDef = {
        properties: {
          source: { type: createSrc, typeProperties: sourceTypeProps },
          target: { type: 'MountedRelationalDatabase', typeProperties: { format: 'Delta' } },
        },
      };
      const definition = {
        parts: [{ path: 'mirroring.json', payload: toB64(JSON.stringify(mirroringDef, null, 2)), payloadType: 'InlineBase64' }],
      };
      const payload = {
        displayName: createName.trim(), definition, sourceType: createSrc,
        server: effServer, database: effDb,
        projectId: isBigQuery ? (projectId.trim() || undefined) : undefined,
        serviceName: isOracle ? (serviceName.trim() || undefined) : undefined,
        gateway: isOracle ? (gateway.trim() || undefined) : undefined,
        syncUser: isOracle ? (syncUser.trim() || undefined) : undefined,
        connectionId: connId || undefined,
        // Only tables the wizard actually OFFERED can be submitted. With
        // "Include Iceberg tables" off, an Iceberg table selected before the
        // toggle flipped must not silently ride along into the mirror.
        tables: (visibleTables || []).filter((t) => selTables.has(tkey(t))).map((t) => ({ schema: t.schema, table: t.table })),

        includeIcebergTables: wantIceberg,
        syncMode,
      };
      const r = editing && mirrorId
        ? await clientFetch(`/api/items/mirrored-database/${encodeURIComponent(mirrorId)}?workspaceId=${encodeURIComponent(workspaceId)}`, {
            method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
          })
        : await clientFetch(`/api/items/mirrored-database?workspaceId=${encodeURIComponent(workspaceId)}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
          });
      const j = await r.json();
      if (!j.ok) { setCreateErr(j.error || (editing ? 'save failed' : 'create failed')); return; }
      if (editing && mirrorId) {
        onUpdated(mirrorId);
      } else {
        const newId = j.mirroredDatabase?.id;
        onCreated(newId || '', createName.trim());
      }
    } finally { setCreateBusy(false); }
  }, [workspaceId, createName, createSrc, effServer, effDb, connId, includeIceberg, syncMode, editing, mirrorId, visibleTables, selTables, isBigQuery, isOracle, projectId, serviceName, gateway, syncUser, connMismatch, onCreated, onUpdated]);


  return (
    <>
    <Dialog open={open} onOpenChange={(_, d) => { if (!d.open) onClose(); }}>
      <DialogSurface style={{ maxWidth: '680px' }}>
        <DialogBody>
          <DialogTitle><span className={s.connRow}><Database20Regular /> {editing ? 'Edit mirrored database' : 'Create mirrored database'}</span></DialogTitle>
          <DialogContent>
            <div className={s.wizard}>
              {/* Step 1 — source type */}
              <div>
                <div className={s.stepHead}><span className={s.stepNum}>1</span><Subtitle2>Choose a source</Subtitle2></div>
                <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>Each source mirrors into ADLS Bronze Delta — no Fabric capacity required.</Caption1>
                <TileGrid minTileWidth={200} className={s.sourceGrid}>
                  {MIRROR_SOURCES.map((src) => {
                    const active = createSrc === src.id;
                    return (
                      <div key={src.id} className={`${s.card} ${active ? s.cardActive : ''}`}
                        style={{ borderLeftColor: src.accent }}
                        onClick={() => pickSource(src.id)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickSource(src.id); } }}
                        role="button" tabIndex={0} aria-pressed={active} aria-label={`Mirror from ${src.name}`}>
                        <span className={s.cardIcon} style={{ backgroundColor: src.accent }}><Database20Regular /></span>
                        <span className={s.cardLabel}><Body1 style={{ fontWeight: 600, display: 'block' }}>{src.name}</Body1></span>
                        {active && <CheckmarkCircle16Filled className={s.cardCheck} />}
                      </div>
                    );
                  })}
                </TileGrid>
              </div>

              {srcDef?.external && (
                <MessageBar intent="info" style={{ marginTop: tokens.spacingVerticalM }}>
                  <MessageBarBody>
                    <MessageBarTitle>Databricks Unity Catalog mirror</MessageBarTitle>
                    A Unity Catalog mirror is a dedicated Loom item type — it mounts a Databricks UC
                    catalog read-only into OneLake (you pick a metastore + catalog; there is no
                    server/database or per-table picker). Open its editor to create one.
                    <div style={{ marginTop: tokens.spacingVerticalS }}>
                      <Button appearance="primary" as="a" href={srcDef.external} icon={<Database20Regular />}>
                        Create a Databricks Unity Catalog mirror
                      </Button>
                    </div>
                  </MessageBarBody>
                </MessageBar>
              )}

              {/* No source chosen yet — steps 2-4 are genuinely undefined until
                  one is, because the connection shape, the field labels, and the
                  backend all follow from it. Rendering them against a guessed
                  default is the defect this wizard shipped. */}
              {!srcDef && (
                <MessageBar intent="info" style={{ marginTop: tokens.spacingVerticalM }}>
                  <MessageBarBody>
                    <MessageBarTitle>Pick a source to continue</MessageBarTitle>
                    Choose the system this mirror replicates FROM. The connection, credentials, and
                    fields on the next step are specific to it.
                  </MessageBarBody>
                </MessageBar>
              )}

              {srcDef && !srcDef.external && (<>
              <Divider />

              {/* Step 2 — connection (Key Vault-backed auth) */}
              <div>
                <div className={s.stepHead}><span className={s.stepNum}>2</span><Subtitle2>Connection &amp; authentication</Subtitle2></div>
                <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                  {isBigQuery
                    ? 'BigQuery authenticates with a Google service-account key. Create a connection-string connection holding the service-account JSON (stored in Key Vault), then enter the GCP project + dataset below.'
                    : isOracle
                    ? 'Oracle reaches its source through an on-prem data gateway (self-hosted integration runtime). Create a connection-string / SQL-password connection (sync user credential → Key Vault), then enter the host, service name, gateway, and sync user below.'
                    : 'Pick a saved connection or create one. Credentials are stored in Key Vault — choose SQL password / connection string / service principal so the source accepts the login (no “token-identified principal” errors).'}
                </Caption1>
                <div className={s.connRow} style={{ marginTop: tokens.spacingVerticalS }}>
                  <Field style={{ flex: 1 }}>
                    <Dropdown placeholder={connections.length ? 'Select a connection' : 'No saved connections yet — create one'}
                      value={pickedConn ? pickedConn.name : ''} selectedOptions={connId ? [connId] : []}
                      onOptionSelect={(_, d) => chooseConnection(d.optionValue || '')}>
                      {compatibleConns.length > 0 && (
                        <OptionGroup label="Recommended for this source">
                          {compatibleConns.map((c) => (
                            <Option key={c.id} value={c.id} text={c.name}>
                              {c.name} · {c.authMethod}{c.hasSecret ? ' · Key Vault' : ''}
                            </Option>
                          ))}
                        </OptionGroup>
                      )}
                      {otherConns.length > 0 && (
                        <OptionGroup label="Other connections">
                          {otherConns.map((c) => (
                            <Option key={c.id} value={c.id} text={c.name}>
                              {c.name} · {c.type} · {c.authMethod}{c.hasSecret ? ' · Key Vault' : ''}
                            </Option>
                          ))}
                        </OptionGroup>
                      )}
                    </Dropdown>
                  </Field>
                  <Button appearance="outline" icon={<PlugConnected20Regular />}
                    onClick={() => setConnBuilderOpen(true)}>New connection</Button>
                  {pickedConn && (
                    <Button appearance="outline" icon={<Edit20Regular />}
                      onClick={() => { setConnTest({ status: 'idle' }); setEditConnOpen(true); }}>
                      Edit
                    </Button>
                  )}
                  {pickedConn && (
                    <Button appearance="outline" icon={<Beaker20Regular />}
                      disabled={connTest.status === 'busy'}
                      onClick={() => { setConnTest({ status: 'idle' }); testConnection(); }}>
                      {connTest.status === 'busy' ? 'Testing…' : 'Test connection'}
                    </Button>
                  )}
                </div>
                {pickedConn && (
                  <div className={s.connRow} style={{ marginTop: tokens.spacingVerticalS }}>
                    {pickedConn.hasSecret ? <Key16Regular /> : <CheckmarkCircle16Filled style={{ color: tokens.colorPaletteGreenForeground1 }} />}
                    <Caption1>Auth: <strong>{pickedConn.authMethod}</strong>{pickedConn.hasSecret ? ' (secret in Key Vault)' : ''}</Caption1>
                  </div>
                )}
                {/* Source type vs connection — the guard that makes the Snowflake
                    dead end unreachable. Its text comes from the same module the
                    BFF refuses with, and names the real cause instead of a DNS
                    failure for a hostname the platform constructed. */}
                {connMismatch && (
                  <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalS }}>
                    <MessageBarBody>
                      <MessageBarTitle>Source type does not match this connection</MessageBarTitle>
                      {connMismatch.message}
                      {connMismatch.candidates.length > 0 && (
                        <div style={{ marginTop: tokens.spacingVerticalS, display: 'flex', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' }}>
                          {connMismatch.candidates.map((c) => (
                            <Button key={c} size="small" appearance="primary" icon={<ArrowSync20Regular />}
                              onClick={() => adoptSourceForConn(c)}>
                              Switch to {MIRROR_SOURCE_LABEL[c]}
                            </Button>
                          ))}
                        </div>
                      )}
                    </MessageBarBody>
                  </MessageBar>
                )}
                {autoSwitched && !connMismatch && (
                  <MessageBar intent="success" style={{ marginTop: tokens.spacingVerticalS }}>
                    <MessageBarBody>
                      Source type set to <strong>{MIRROR_SOURCE_LABEL[autoSwitched.to]}</strong> to match
                      the connection you picked (&quot;{autoSwitched.connName}&quot;) — it is the only source
                      type that connection can back.
                    </MessageBarBody>
                  </MessageBar>
                )}
                {connTest.status === 'ok' && (
                  <MessageBar intent="success" style={{ marginTop: tokens.spacingVerticalS }}>
                    <MessageBarBody><CheckmarkCircle20Regular style={{ verticalAlign: 'middle', marginRight: tokens.spacingHorizontalXS }} />{connTest.msg}</MessageBarBody>
                  </MessageBar>
                )}
                {connTest.status === 'warn' && (
                  <MessageBar intent="info" style={{ marginTop: tokens.spacingVerticalS }}>
                    <MessageBarBody><Warning20Regular style={{ verticalAlign: 'middle', marginRight: tokens.spacingHorizontalXS }} />{connTest.msg}</MessageBarBody>
                  </MessageBar>
                )}
                {connTest.status === 'err' && (
                  <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalS }}>
                    <MessageBarBody><DismissCircle20Regular style={{ verticalAlign: 'middle', marginRight: tokens.spacingHorizontalXS }} />{connTest.msg}</MessageBarBody>
                  </MessageBar>
                )}
                {isBigQuery ? (
                  <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalL }}>
                    <Field label="GCP project id" required hint="The Google Cloud project that owns the dataset." style={{ flex: 1 }}>
                      <Input value={projectId} onChange={(_, d) => { setProjectId(d.value); setVerify({ status: 'idle' }); }} placeholder="my-gcp-project" />
                    </Field>
                    <Field label="Dataset" required hint="The BigQuery dataset to mirror." style={{ flex: 1 }}>
                      <Input value={createDb} onChange={(_, d) => { setCreateDb(d.value); setVerify({ status: 'idle' }); }} placeholder="analytics" disabled={!!pickedConn?.database} />
                    </Field>
                  </div>
                ) : isOracle ? (
                  <>
                    <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalL }}>
                      <Field label="Host" required hint="Oracle listener host (and :port if not 1521)." style={{ flex: 1 }}>
                        <Input value={createServer} onChange={(_, d) => { setCreateServer(d.value); setVerify({ status: 'idle' }); }} placeholder="oracle.contoso.com:1521" disabled={!!pickedConn?.host} />
                      </Field>
                      <Field label="Service name / SID" required hint="The TNS service name (e.g. ORCLPDB1)." style={{ flex: 1 }}>
                        <Input value={serviceName} onChange={(_, d) => { setServiceName(d.value); setVerify({ status: 'idle' }); }} placeholder="ORCLPDB1" />
                      </Field>
                    </div>
                    <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalL }}>
                      <Field label="On-prem data gateway (SHIR)" required hint="The self-hosted integration runtime / on-prem data gateway that can reach Oracle." style={{ flex: 1 }}>
                        <Input value={gateway} onChange={(_, d) => setGateway(d.value)} placeholder="loom-onprem-ir" />
                      </Field>
                      <Field label="Sync user" hint="The Oracle user the engine connects as (LogMiner + SELECT grants)." style={{ flex: 1 }}>
                        <Input value={syncUser} onChange={(_, d) => setSyncUser(d.value)} placeholder="FABRIC_SYNC" />
                      </Field>
                    </div>
                  </>
                ) : isCosmos ? (
                  // Cosmos DB: account + database come from the Cosmos connection;
                  // the change-feed engine never uses a SQL server FQDN, so only
                  // the database is collected here (no Server field).
                  <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalL }}>
                    <Field label="Database" required hint="The Cosmos database to mirror (account is taken from the connection)." style={{ flex: 1 }}>
                      <Input value={createDb} onChange={(_, d) => { setCreateDb(d.value); setVerify({ status: 'idle' }); }} placeholder="prod" disabled={!!pickedConn?.database} />
                    </Field>
                  </div>
                ) : isSnowflake ? (
                  // Snowflake: the account identifier + database come from the
                  // Snowflake connection (as do warehouse and role), so the
                  // fields are labelled for that connector rather than SQL.
                  <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalL }}>
                    <Field label="Account identifier" required hint="e.g. myorg-account123 — taken from the connection." style={{ flex: 1 }}>
                      <Input value={createServer} onChange={(_, d) => { setCreateServer(d.value); setVerify({ status: 'idle' }); }} placeholder="myorg-account123" disabled={!!pickedConn?.host} />
                    </Field>
                    <Field label="Database" required hint="The Snowflake database to mirror." style={{ flex: 1 }}>
                      <Input value={createDb} onChange={(_, d) => { setCreateDb(d.value); setVerify({ status: 'idle' }); }} placeholder="SALES_DB" disabled={!!pickedConn?.database} />
                    </Field>
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalL }}>
                    <Field label="Server / host" style={{ flex: 1 }}>
                      <Input value={createServer} onChange={(_, d) => setCreateServer(d.value)} placeholder="server.database.windows.net" disabled={!!pickedConn?.host} />
                    </Field>
                    <Field label="Database" style={{ flex: 1 }}>
                      <Input value={createDb} onChange={(_, d) => { setCreateDb(d.value); setVerify({ status: 'idle' }); }} placeholder="prod" disabled={!!pickedConn?.database} />
                    </Field>
                  </div>
                )}
                <div style={{ marginTop: tokens.spacingVerticalL }}>
                  <Button size="small" appearance="outline" icon={<CheckmarkCircle16Filled />} disabled={verify.status === 'busy'} onClick={runVerify}>
                    {verify.status === 'busy' ? 'Verifying…' : 'Verify connection'}
                  </Button>
                </div>
                {verify.status === 'ok' && <MessageBar intent="success" style={{ marginTop: tokens.spacingVerticalS }}><MessageBarBody>{verify.msg}</MessageBarBody></MessageBar>}
                {verify.status === 'warn' && <MessageBar intent="info" style={{ marginTop: tokens.spacingVerticalS }}><MessageBarBody>{verify.msg}</MessageBarBody></MessageBar>}
                {verify.status === 'err' && <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalS }}><MessageBarBody>{verify.msg}</MessageBarBody></MessageBar>}
              </div>

              <Divider />

              {/* Step 3 — tables to mirror (optional subset) */}
              <div>
                <div className={s.stepHead}><span className={s.stepNum}>3</span><Subtitle2>Tables to mirror</Subtitle2></div>
                <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                  Optional — leave all unchecked to mirror <strong>every</strong> table the engine discovers. Or load + pick a subset.
                </Caption1>
                <div className={s.syncCard}>
                  <span className={s.icebergIcon}><ArrowSync20Regular /></span>
                  <div className={s.syncBody}>
                    <Field label="Sync mode"
                      hint={SOURCE_SYNC_NOTE[createSrc] || 'How ongoing changes are replicated after the initial load.'}>
                      <Dropdown
                        value={syncModes.find((o) => o.id === syncMode)?.name || ''}

                        selectedOptions={[syncMode]}
                        onOptionSelect={(_, d) => { if (d.optionValue) setSyncMode(d.optionValue as typeof syncMode); }}>
                        {syncModes.map((o) => (

                          <Option key={o.id} value={o.id} text={o.name}>{o.name}</Option>
                        ))}
                      </Dropdown>
                    </Field>
                  </div>
                </div>
                {createSrc === 'Snowflake' && (
                  <div className={s.icebergCard}>
                    <span className={s.icebergIcon}><Layer20Regular /></span>
                    <div className={s.icebergBody}>
                      <Checkbox
                        checked={includeIceberg}
                        onChange={(_, d) => setIncludeIceberg(!!d.checked)}
                        label="Include Iceberg tables"
                      />
                      <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                        Also mirror Snowflake-managed Apache Iceberg tables, not just standard tables. The engine reads each
                        Iceberg table&apos;s metadata from Snowflake and lands it as Bronze Delta.
                      </Caption1>
                      {icebergCount !== null && (
                        <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                          {icebergCount === 0
                            ? 'No Iceberg tables were found in this database.'
                            : `${icebergCount} of ${(availTables || []).length} discovered tables ${icebergCount === 1 ? 'is' : 'are'} Snowflake-managed Iceberg.`}
                        </Caption1>
                      )}

                    </div>
                  </div>
                )}
                <div style={{ display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', marginTop: tokens.spacingVerticalS }}>
                  <Button size="small" appearance="outline" icon={<ArrowSync20Regular />} disabled={tablesLoading} onClick={loadSourceTables}>
                    {tablesLoading ? 'Loading…' : 'Load tables'}
                  </Button>
                  {visibleTables && visibleTables.length > 0 && (
                    <>
                      <Caption1>{selTables.size} of {visibleTables.length} selected</Caption1>
                      <Button size="small" appearance="subtle" onClick={() => setSelTables(new Set(visibleTables.map(tkey)))}>All</Button>
                      <Button size="small" appearance="subtle" onClick={() => setSelTables(new Set())}>None</Button>
                    </>
                  )}
                </div>
                {tablesLoading && (
                  <div className={s.tableLoading}><Spinner size="tiny" label="Discovering tables…" labelPosition="after" /></div>
                )}
                {!tablesLoading && tablesMsg && <Caption1 style={{ display: 'block', marginTop: tokens.spacingVerticalS, color: tokens.colorNeutralForeground3 }}>{tablesMsg}</Caption1>}
                {!tablesLoading && visibleTables && visibleTables.length > 0 && (
                  <div className={s.tableWrap} style={{ maxHeight: 180, marginTop: tokens.spacingVerticalS }}>
                    <Table size="small" aria-label="Source tables">
                      <TableHeader>
                        <TableRow>
                          <TableHeaderCell style={{ width: 36 }}>
                            <Checkbox aria-label="Select all tables"
                              checked={selTables.size === visibleTables.length ? true : selTables.size === 0 ? false : 'mixed'}
                              onChange={(_, d) => setSelTables(d.checked ? new Set(visibleTables.map(tkey)) : new Set())} />
                          </TableHeaderCell>
                          <TableHeaderCell>Schema.table</TableHeaderCell>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visibleTables.map((t) => {
                          const k = tkey(t);
                          return (
                            <TableRow key={k} appearance={selTables.has(k) ? 'brand' : 'none'}>
                              <TableCell style={{ width: 36 }}>
                                <Checkbox checked={selTables.has(k)} aria-label={`Mirror ${k}`} onChange={(_, d) => setSelTables((prev) => { const n = new Set(prev); if (d.checked) n.add(k); else n.delete(k); return n; })} />
                              </TableCell>
                              <TableCell className={s.cell}>
                                <span className={s.tableCellRow}>
                                  <span className={s.tableCellName}>{t.schema}.{t.table}</span>
                                  {t.isIceberg && <Badge appearance="tint" color="informative" size="small">Iceberg</Badge>}
                                </span>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}

              </div>

              <Divider />

              {/* Step 4 — name + review */}
              <div>
                <div className={s.stepHead}><span className={s.stepNum}>4</span><Subtitle2>Name &amp; create</Subtitle2></div>
                <Field label="Name" required style={{ marginTop: tokens.spacingVerticalS }}>
                  <Input value={createName} onChange={(_, d) => setCreateName(d.value)} placeholder="prod-sales-mirror" />
                </Field>
                <div className={s.summary} style={{ marginTop: tokens.spacingVerticalL }}>
                  <span className={s.sumKey}>Source</span><span>{srcDef.name}</span>
                  <span className={s.sumKey}>Connection</span><span>{pickedConn ? `${pickedConn.name} (${pickedConn.authMethod})` : 'manual / managed identity'}</span>
                  {isBigQuery ? (
                    <>
                      <span className={s.sumKey}>Project</span><span><code>{projectId || '—'}</code></span>
                      <span className={s.sumKey}>Dataset</span><span><code>{createDb || '—'}</code></span>
                    </>
                  ) : isOracle ? (
                    <>
                      <span className={s.sumKey}>Host</span><span><code>{createServer || '—'}</code></span>
                      <span className={s.sumKey}>Service</span><span><code>{serviceName || '—'}</code></span>
                      <span className={s.sumKey}>Gateway</span><span><code>{gateway || '—'}</code></span>
                      {syncUser && (<><span className={s.sumKey}>Sync user</span><span><code>{syncUser}</code></span></>)}
                    </>
                  ) : (
                    <>
                      <span className={s.sumKey}>Server</span><span><code>{createServer || '—'}</code></span>
                      <span className={s.sumKey}>Database</span><span><code>{createDb || '—'}</code></span>
                    </>
                  )}
                  <span className={s.sumKey}>Tables</span><span>{selTables.size > 0 ? `${selTables.size} selected` : 'all discovered'}</span>
                  <span className={s.sumKey}>Sync mode</span><span>{syncModes.find((o) => o.id === syncMode)?.name || syncMode}</span>

                  {createSrc === 'Snowflake' && (<><span className={s.sumKey}>Iceberg</span><span>{includeIceberg ? 'Iceberg tables included' : 'standard tables only'}</span></>)}
                  <span className={s.sumKey}>Target</span><span>ADLS Bronze Delta</span>
                </div>
                {createErr && <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalS }}><MessageBarBody>{createErr}</MessageBarBody></MessageBar>}
              </div>
              </>)}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>Cancel</Button>
            {srcDef && !srcDef.external && (
              <Button appearance="primary" icon={<Add20Regular />} disabled={createBusy || !createName.trim() || !!connMismatch} onClick={submit}>
                {createBusy ? (editing ? 'Saving…' : 'Creating…') : (editing ? 'Save changes' : 'Create mirror')}
              </Button>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
      <ConnectionBuilder open={connBuilderOpen} onClose={() => setConnBuilderOpen(false)}
        lockType={connLockType}
        onCreated={(c) => { setConnections((prev) => [...prev.filter((x) => x.id !== c.id), c]); chooseConnection(c.id, c); }} />

      {pickedConn && (
        <ConnectionBuilder
          open={editConnOpen}
          onClose={() => setEditConnOpen(false)}
          editConnection={pickedConn}
          onSaved={(updated) => {
            setConnections((prev) => prev.map((x) => x.id === updated.id ? updated : x));
            setEditConnOpen(false);
          }}
        />
      )}
    </>
  );
}
