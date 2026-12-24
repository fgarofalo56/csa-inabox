'use client';

import { clientFetch } from '@/lib/client-fetch';
import { refusalText } from '@/lib/util/admin-refusal';
/**
 * Native Azure-service editors — Synapse, Databricks, ADF, U-SQL.
 *
 * Each editor surfaces the underlying service's 1:1 capabilities in
 * Loom so users never have to leave to use Synapse Studio, Databricks
 * Workspace, ADF Studio, or the (retired) ADLA portal. Loom proxies
 * to the underlying service via its REST APIs and embeds the relevant
 * Fluent UI structure.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Subtitle2, Caption1, Badge, Button, Input, Dropdown, Option, Textarea,
  Tab, TabList, Spinner, Switch, Field,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  Tree, TreeItem, TreeItemLayout,
  Dialog, DialogSurface, DialogTitle, DialogBody, DialogContent, DialogActions,
  MessageBar, MessageBarBody, MessageBarTitle,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  Database20Regular, DocumentTable20Regular, Play20Regular, Server20Regular,
  Pause20Regular, ArrowSync20Regular, Save20Regular,
  Add20Regular, Delete20Regular,
} from '@fluentui/react-icons';
import { ItemEditorChrome } from './item-editor-chrome';
import { BackendStateBar } from '@/lib/components/backend-state-bar';
import {
  DS_TYPES, DS_TYPE_LABELS, FILE_DS_TYPES, TABLE_DS_TYPES, COMPRESSION_CODECS,
  REST_DS_TYPES, COSMOS_DS_TYPES, DYNAMICS_DS_TYPES,
  containerLabelFor, locationTypeFor, buildDatasetTypeProperties, readDatasetTypeProperties,
} from '@/lib/azure/adf-dataset-builder';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import type { RibbonTab } from '@/lib/components/ribbon';
import { ComputePicker } from '@/lib/components/compute-picker';
import { AdlsPathPicker } from '@/lib/components/storage/adls-path-picker';
import { PipelineEditorCore } from './pipeline-editor-core';
import { useSharedEditorStyles } from './shared-styles';

const useLocalStyles = makeStyles({
  form: { padding: tokens.spacingVerticalXL, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, maxWidth: '720px' },
  row: { display: 'flex', gap: tokens.spacingHorizontalM },
  field: { flex: 1, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  monaco: {
    width: '100%', minHeight: '200px', maxWidth: '100%', boxSizing: 'border-box',
    fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: tokens.fontSizeBase300, padding: tokens.spacingVerticalM,
    border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground3, color: tokens.colorNeutralForeground1,
    resize: 'vertical', overflow: 'auto',
  },
  tabBar: {
    paddingTop: tokens.spacingVerticalS, paddingLeft: tokens.spacingHorizontalL,
    paddingRight: tokens.spacingHorizontalL, paddingBottom: 0,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  card: { padding: tokens.spacingVerticalM, border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusLarge },
  // Grouped config section — a subtle card so Location / Format / Table
  // reference read as distinct steps rather than one flat run of inputs.
  section: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, padding: tokens.spacingVerticalM,
    border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusXLarge,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  hint: { color: tokens.colorNeutralForeground3 },
  switchField: { flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', paddingBottom: tokens.spacingVerticalXXS },
});

function useStyles() {
  const shared = useSharedEditorStyles();
  const local = useLocalStyles();
  return useMemo(() => ({ ...shared, ...local }), [shared, local]);
}

// ============================================================
// Synapse — Spark pool
// ============================================================
// (Ribbon defined inside the component via useMemo so onClick handlers can
// reference inline state. See SynapseSparkPoolEditor body.)
interface SparkPoolDTO {
  name: string;
  properties: {
    nodeSize?: string;
    sparkVersion?: string;
    nodeCount?: number;
    provisioningState?: string;
    autoScale?: { enabled: boolean; minNodeCount: number; maxNodeCount: number };
    autoPause?: { enabled: boolean; delayInMinutes: number };
  };
}
interface SparkBatchDTO {
  id: number;
  name?: string;
  state?: string;
  result?: string;
  appId?: string | null;
  submitterName?: string;
}

/**
 * The COMPLETENESS ENVELOPE the pool runs route returns alongside `sessions`
 * (spread from `listRecentSparkBatchJobs` — `lib/azure/livy-batch-paging.ts`).
 * #3731 — this grid kept the rows and dropped the envelope.
 */
interface RunsWindow {
  /** Non-null when a ceiling cut the walk short — the window is INCOMPLETE. */
  truncatedBy?: 'pages' | 'time' | null;
  /** Distinct rows the walk actually looked at. */
  scanned?: number;
  /** The batch count the walk can stand behind. */
  total?: number;
}

/**
 * #3731 — SURFACE THE INCOMPLETE WINDOW. `walkRecentBatches` is
 * "correct OR disclosed-incomplete": past `LIVY_MAX_WALK_PAGES` (10 x 20 = 200
 * rows) it returns the newest rows it could REACH, which on a 1000-batch pool
 * are not the newest rows that exist. Rendering `sessions` and dropping
 * `truncatedBy` turns that disclosed partial into a silent wrong answer.
 *
 * Renders NOTHING when the window is complete. It does not claim older runs
 * EXIST — the walk did not establish that (deploy-integrity R7).
 */
function RunsWindowBar({ window: w }: { window: RunsWindow | null }) {
  if (!w || !w.truncatedBy) return null;
  const ceiling = w.truncatedBy === 'time' ? 'the time budget' : 'the page ceiling';
  const scanned = Number.isFinite(w.scanned) ? `${w.scanned}` : 'an unrecorded number of';
  const total = Number.isFinite(w.total) ? ` of ${w.total} the pool reported` : '';
  return (
    <MessageBar intent="warning">
      <MessageBarBody style={{ overflowWrap: 'anywhere', wordBreak: 'break-word', minWidth: 0 }}>
        <MessageBarTitle>This batch list is incomplete</MessageBarTitle>
        {`The pool's batch history was cut short by ${ceiling} after ${scanned} batch(es)${total}, `}
        {'so these are the most recent batches this window could reach — not necessarily the most '}
        {'recent that exist. A batch missing below has not been shown to be absent.'}
      </MessageBarBody>
    </MessageBar>
  );
}

// Synapse Spark Big Data pool node sizes (ARM enum) + the GA Spark runtime
// versions. The live pool's current version is merged in at render so an
// out-of-list value is never silently dropped from the dropdown.
const SPARK_NODE_SIZES = ['Small', 'Medium', 'Large', 'XLarge', 'XXLarge'];
const SPARK_VERSIONS = ['3.3', '3.4'];

export function SynapseSparkPoolEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [pools, setPools] = useState<SparkPoolDTO[]>([]);
  const [selected, setSelected] = useState<string>(id);
  const [pool, setPool] = useState<SparkPoolDTO | null>(null);
  const [batches, setBatches] = useState<SparkBatchDTO[]>([]);
  // #3731 — the completeness envelope that came back WITH those rows.
  const [batchesWindow, setBatchesWindow] = useState<RunsWindow | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('config');

  // submit-batch form
  const [jobName, setJobName] = useState('loom-smoke');
  // Empty, not a template: the old default was a literal
  // `abfss://jobs@<storage>.dfs.core.windows.net/smoke.py`, a real-shaped value
  // no estate resolves that Submit would have sent to Livy (`no-vaporware.md`).
  const [jobFile, setJobFile] = useState('');
  const [jobClass, setJobClass] = useState('');
  const [jobArgs, setJobArgs] = useState('');

  // Scale dialog
  const [scaleOpen, setScaleOpen] = useState(false);
  const [scaleMode, setScaleMode] = useState<'fixed' | 'autoscale'>('autoscale');
  const [scaleNodeCount, setScaleNodeCount] = useState(3);
  const [scaleMin, setScaleMin] = useState(3);
  const [scaleMax, setScaleMax] = useState(10);
  const [scaleError, setScaleError] = useState<string | null>(null);

  // Auto-pause dialog
  const [apOpen, setApOpen] = useState(false);
  const [apEnabled, setApEnabled] = useState(true);
  const [apDelay, setApDelay] = useState(15);
  const [apError, setApError] = useState<string | null>(null);

  // Configuration tab — editable, persisted via ARM PATCH (parity with the
  // Azure portal pool Settings blade). Seeded from the loaded pool.
  const [cfgNodeSize, setCfgNodeSize] = useState('Small');
  const [cfgSparkVersion, setCfgSparkVersion] = useState('3.4');
  const [cfgApEnabled, setCfgApEnabled] = useState(true);
  const [cfgApDelay, setCfgApDelay] = useState('15');
  const [cfgAsEnabled, setCfgAsEnabled] = useState(false);
  const [cfgAsMin, setCfgAsMin] = useState('3');
  const [cfgAsMax, setCfgAsMax] = useState('10');
  const [cfgNodeCount, setCfgNodeCount] = useState('3');
  const [cfgSaving, setCfgSaving] = useState(false);
  const [cfgError, setCfgError] = useState<string | null>(null);
  const [cfgGate, setCfgGate] = useState<string | null>(null);
  const [cfgSaved, setCfgSaved] = useState(false);

  const loadPools = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await clientFetch('/api/items/synapse-spark-pool/list');
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'list failed');
      setPools(j.pools || []);
      if (j.pools?.length && !j.pools.find((p: SparkPoolDTO) => p.name === selected)) {
        setSelected(j.pools[0].name);
      }
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setLoading(false); }
  }, [selected]);

  const loadPool = useCallback(async (name: string) => {
    setError(null);
    try {
      const r = await clientFetch(`/api/items/synapse-spark-pool/${encodeURIComponent(name)}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'get failed');
      setPool(j.pool);
    } catch (e: any) { setError(e?.message || String(e)); }
  }, []);

  const loadBatches = useCallback(async (name: string) => {
    try {
      const r = await clientFetch(`/api/items/synapse-spark-pool/${encodeURIComponent(name)}/runs?size=20`);
      const j = await r.json();
      if (!j.ok) { setBatches([]); setBatchesWindow(null); return; }
      setBatches(j.sessions || []);
      // #3731 — keep the envelope, not just the rows. Dropping it converts a
      // walk that DISCLOSED it was cut short into a silent wrong answer.
      setBatchesWindow({ truncatedBy: j.truncatedBy ?? null, scanned: j.scanned, total: j.total });
    } catch { setBatches([]); setBatchesWindow(null); }
  }, []);

  useEffect(() => { loadPools(); }, [loadPools]);
  useEffect(() => { if (selected) { loadPool(selected); loadBatches(selected); } }, [selected, loadPool, loadBatches]);

  const submit = useCallback(async () => {
    if (!selected) return;
    setBusy(true); setError(null);
    try {
      const r = await clientFetch(`/api/items/synapse-spark-pool/${encodeURIComponent(selected)}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: jobName,
          file: jobFile,
          className: jobClass || undefined,
          args: jobArgs ? jobArgs.split(/\s+/).filter(Boolean) : undefined,
        }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(refusalText(j, r.status));
      await loadBatches(selected);
      setTab('runs');
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [selected, jobName, jobFile, jobClass, jobArgs, loadBatches]);

  const openScaleDialog = useCallback(() => {
    if (pool?.properties.autoScale?.enabled) {
      setScaleMode('autoscale');
      setScaleMin(pool.properties.autoScale.minNodeCount || 3);
      setScaleMax(pool.properties.autoScale.maxNodeCount || 10);
    } else {
      setScaleMode('fixed');
      setScaleNodeCount(pool?.properties.nodeCount || 3);
    }
    setScaleError(null);
    setScaleOpen(true);
  }, [pool]);

  const applyScale = useCallback(async () => {
    if (!selected) return;
    setBusy(true); setScaleError(null);
    try {
      const body =
        scaleMode === 'fixed'
          ? { nodeCount: scaleNodeCount }
          : { autoScale: { enabled: true, minNodeCount: scaleMin, maxNodeCount: scaleMax } };
      const r = await clientFetch(`/api/items/synapse-spark-pool/${encodeURIComponent(selected)}/scale`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || `scale failed (${r.status})`);
      setScaleOpen(false);
      await loadPool(selected);
    } catch (e: any) { setScaleError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [selected, scaleMode, scaleNodeCount, scaleMin, scaleMax, loadPool]);

  const openApDialog = useCallback(() => {
    setApEnabled(pool?.properties.autoPause?.enabled ?? true);
    setApDelay(pool?.properties.autoPause?.delayInMinutes ?? 15);
    setApError(null);
    setApOpen(true);
  }, [pool]);

  const applyAutoPause = useCallback(async () => {
    if (!selected) return;
    setBusy(true); setApError(null);
    try {
      const r = await clientFetch(`/api/items/synapse-spark-pool/${encodeURIComponent(selected)}/auto-pause`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: apEnabled, delayInMinutes: apEnabled ? apDelay : undefined }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || `auto-pause update failed (${r.status})`);
      setApOpen(false);
      await loadPool(selected);
    } catch (e: any) { setApError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [selected, apEnabled, apDelay, loadPool]);

  // Seed the editable Configuration tab whenever a pool loads/reloads.
  useEffect(() => {
    if (!pool) return;
    setCfgNodeSize(pool.properties.nodeSize || 'Small');
    setCfgSparkVersion(pool.properties.sparkVersion || '3.4');
    setCfgApEnabled(pool.properties.autoPause?.enabled ?? true);
    setCfgApDelay(String(pool.properties.autoPause?.delayInMinutes ?? 15));
    setCfgAsEnabled(pool.properties.autoScale?.enabled ?? false);
    setCfgAsMin(String(pool.properties.autoScale?.minNodeCount ?? 3));
    setCfgAsMax(String(pool.properties.autoScale?.maxNodeCount ?? 10));
    setCfgNodeCount(String(pool.properties.nodeCount ?? 3));
    setCfgError(null); setCfgGate(null); setCfgSaved(false);
  }, [pool]);

  // Spark-version dropdown options — GA set plus the pool's live value.
  const sparkVersionOptions = useMemo(
    () => Array.from(new Set([...SPARK_VERSIONS, ...(cfgSparkVersion ? [cfgSparkVersion] : [])])),
    [cfgSparkVersion],
  );

  // Client-side validation mirrors the BFF so Save is disabled on bad input.
  const cfgInvalid = useMemo(() => {    if (cfgApEnabled && (!Number.isFinite(Number(cfgApDelay)) || Number(cfgApDelay) < 5)) return 'Auto-pause delay must be ≥ 5 minutes.';
    if (cfgAsEnabled) {
      const min = Number(cfgAsMin), max = Number(cfgAsMax);
      if (!Number.isFinite(min) || min < 3) return 'Autoscale min must be ≥ 3 nodes.';
      if (!Number.isFinite(max) || max < min) return 'Autoscale max must be ≥ the min.';
    } else if (!Number.isFinite(Number(cfgNodeCount)) || Number(cfgNodeCount) < 3) {
      return 'Node count must be ≥ 3.';
    }
    return null;
  }, [cfgApEnabled, cfgApDelay, cfgAsEnabled, cfgAsMin, cfgAsMax, cfgNodeCount]);

  const saveConfig = useCallback(async () => {
    if (!selected || cfgInvalid) return;
    setCfgSaving(true); setCfgError(null); setCfgGate(null); setCfgSaved(false);
    try {
      const payload: Record<string, unknown> = {
        nodeSize: cfgNodeSize,
        sparkVersion: cfgSparkVersion,
        autoPause: { enabled: cfgApEnabled, delayInMinutes: cfgApEnabled ? Number(cfgApDelay) : undefined },
        autoScale: cfgAsEnabled
          ? { enabled: true, minNodeCount: Number(cfgAsMin), maxNodeCount: Number(cfgAsMax) }
          : { enabled: false },
        nodeCount: cfgAsEnabled ? undefined : Number(cfgNodeCount),
      };
      const r = await clientFetch(`/api/items/synapse-spark-pool/${encodeURIComponent(selected)}/config`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 403 || j?.forbidden) {
        setCfgGate(j?.error || 'The Console identity is not authorized to update this pool.');
        return;
      }
      if (!j?.ok) throw new Error(j?.error || `save failed (${r.status})`);
      setCfgSaved(true);
      await loadPool(selected);
    } catch (e: any) { setCfgError(e?.message || String(e)); }
    finally { setCfgSaving(false); }
  }, [selected, cfgInvalid, cfgNodeSize, cfgSparkVersion, cfgApEnabled, cfgApDelay, cfgAsEnabled, cfgAsMin, cfgAsMax, cfgNodeCount, loadPool]);

  const setAutoPause = useCallback(async (action: 'pause' | 'resume') => {    if (!selected) return;
    setBusy(true); setError(null);
    try {
      const r = await clientFetch(`/api/items/synapse-spark-pool/${encodeURIComponent(selected)}/state`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || `${action} failed`);
      await loadPool(selected);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [selected, loadPool]);

  const state = pool?.properties.provisioningState || 'Unknown';

  // Ribbon — every action is wired. Pause forces the Synapse auto-pause policy
  // to pause now (same /auto-pause route the Force-pause button uses); Open
  // notebook opens the Spark-job submit tab where notebook code is authored
  // and submitted to this pool (per ui-parity.md — no disabled stubs).
  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Pool', actions: [
        { label: 'Scale', onClick: selected && !busy ? openScaleDialog : undefined, disabled: !selected || busy, title: !selected ? 'Select a pool first' : undefined },
        { label: 'Pause', onClick: selected && !busy ? () => setAutoPause('pause') : undefined, disabled: !selected || busy, title: !selected ? 'Select a pool first' : undefined },
        { label: 'Auto-pause', onClick: selected && !busy ? openApDialog : undefined, disabled: !selected || busy, title: !selected ? 'Select a pool first' : undefined },
      ]},
      { label: 'Run', actions: [
        { label: 'Open notebook', onClick: selected ? () => setTab('submit') : undefined, disabled: !selected, title: !selected ? 'Select a pool first' : 'Author and submit notebook/Spark code to this pool' },
        { label: busy ? 'Submitting…' : 'Submit Spark job', onClick: !busy && selected ? () => { setTab('submit'); submit(); } : undefined, disabled: busy || !selected, title: !selected ? 'Select a pool first' : undefined },
      ]},
    ]},
  ], [busy, selected, submit, openScaleDialog, openApDialog, setAutoPause]);

  return (
    <ItemEditorChrome splitKeyPrefix={item.slug} item={item} id={id} ribbon={ribbon}
      leftPanel={
        <div style={{ padding: tokens.spacingVerticalS }}>
          <Tree aria-label="Spark pools" defaultOpenItems={['pools']}>
            <TreeItem itemType="branch" value="pools">
              <TreeItemLayout iconBefore={<Server20Regular />}>Pools ({pools.length})</TreeItemLayout>
              <Tree>
                {pools.map((p) => (
                  <TreeItem key={p.name} itemType="leaf" value={`p-${p.name}`} onClick={() => setSelected(p.name)}>
                    <TreeItemLayout iconBefore={<Server20Regular />}>
                      {p.name} {selected === p.name && '·'}
                    </TreeItemLayout>
                  </TreeItem>
                ))}
              </Tree>
            </TreeItem>
          </Tree>
        </div>
      }
      main={
        <div className={s.pad}>
          <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center', flexWrap: 'wrap' }}>
            <Badge appearance="filled" color={state === 'Succeeded' ? 'success' : state === 'Provisioning' ? 'warning' : 'informative'}>{state}</Badge>
            <Badge appearance="outline">{pool?.properties.nodeSize || '—'}</Badge>
            <Badge appearance="outline">{pool?.properties.sparkVersion || 'Spark —'}</Badge>
            <Badge appearance="outline">
              {pool?.properties.autoScale?.enabled
                ? `${pool.properties.autoScale.minNodeCount}-${pool.properties.autoScale.maxNodeCount} nodes`
                : `${pool?.properties.nodeCount ?? 0} nodes`}
            </Badge>
            <Button appearance="outline" icon={<Pause20Regular />} disabled={busy || !selected} onClick={() => setAutoPause('pause')}>Force pause</Button>
            <Button appearance="outline" icon={<ArrowSync20Regular />} disabled={busy || !selected} onClick={() => setAutoPause('resume')}>Reset auto-pause</Button>
            <Button appearance="outline" onClick={() => { if (selected) { loadPool(selected); loadBatches(selected); } }} style={{ marginLeft: 'auto' }}>Refresh</Button>
          </div>
          {/*
           * Cross-editor consistency: surface the shared ComputePicker so
           * users navigating between editors see the same pool selector +
           * state UI. The left-side Tree remains authoritative for pool
           * detail loading; this picker mirrors selection via the "spark:"
           * id prefix used by /api/loom/compute-targets.
           */}
          <ComputePicker
            label="Compute target"
            filter={['synapse-spark']}
            value={selected ? `spark:${selected}` : ''}
            onChange={(picked) => {
              const bare = picked.startsWith('spark:') ? picked.slice('spark:'.length) : picked;
              if (bare) setSelected(bare);
            }}
            showLifecycle={false}
          />
          {loading && <Spinner size="tiny" label="Loading Spark pools…" labelPosition="after" />}
          {error && (
            <BackendStateBar error={error} title="Spark API" />
          )}
          <div style={{ borderBottom: `1px solid ${tokens.colorNeutralStroke2}` }}>
            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as string)}>
              <Tab value="config">Configuration</Tab>
              <Tab value="submit">Submit batch job</Tab>
              <Tab value="runs">Recent batches ({batches.length})</Tab>
            </TabList>
          </div>
          {tab === 'config' && (
            <div className={s.form}>
              <div className={s.row}>
                <div className={s.field}><Caption1>Pool name</Caption1><Input value={pool?.name || ''} readOnly /></div>
                <div className={s.field}>
                  <Caption1>Node size</Caption1>
                  <Dropdown value={cfgNodeSize} selectedOptions={[cfgNodeSize]} onOptionSelect={(_, d) => setCfgNodeSize(d.optionValue || cfgNodeSize)}>
                    {SPARK_NODE_SIZES.map((n) => <Option key={n} value={n}>{n}</Option>)}
                  </Dropdown>
                </div>
              </div>
              <div className={s.row}>
                <div className={s.field}>
                  <Caption1>Spark version</Caption1>
                  <Dropdown value={cfgSparkVersion} selectedOptions={[cfgSparkVersion]} onOptionSelect={(_, d) => setCfgSparkVersion(d.optionValue || cfgSparkVersion)}>
                    {sparkVersionOptions.map((v) => <Option key={v} value={v}>{v}</Option>)}
                  </Dropdown>
                </div>
                <div className={s.switchField}>
                  <Switch label="Auto-pause on idle" checked={cfgApEnabled} onChange={(_, d) => setCfgApEnabled(!!d.checked)} />
                </div>
              </div>
              {cfgApEnabled && (
                <div className={s.row}>
                  <div className={s.field}><Caption1>Auto-pause delay (minutes, ≥ 5)</Caption1><Input type="number" min={5} value={cfgApDelay} onChange={(_, d) => setCfgApDelay(d.value)} /></div>
                  <div className={s.field} />
                </div>
              )}
              <div className={s.row}>
                <div className={s.switchField}>
                  <Switch label="Autoscale" checked={cfgAsEnabled} onChange={(_, d) => setCfgAsEnabled(!!d.checked)} />
                </div>
                <div className={s.field} />
              </div>
              {cfgAsEnabled ? (
                <div className={s.row}>
                  <div className={s.field}><Caption1>Autoscale min (≥ 3 nodes)</Caption1><Input type="number" min={3} value={cfgAsMin} onChange={(_, d) => setCfgAsMin(d.value)} /></div>
                  <div className={s.field}><Caption1>Autoscale max</Caption1><Input type="number" min={3} value={cfgAsMax} onChange={(_, d) => setCfgAsMax(d.value)} /></div>
                </div>
              ) : (
                <div className={s.row}>
                  <div className={s.field}><Caption1>Node count (fixed, ≥ 3)</Caption1><Input type="number" min={3} value={cfgNodeCount} onChange={(_, d) => setCfgNodeCount(d.value)} /></div>
                  <div className={s.field} />
                </div>
              )}
              {cfgInvalid && <MessageBar intent="warning"><MessageBarBody>{cfgInvalid}</MessageBarBody></MessageBar>}
              {cfgGate && (
                <MessageBar intent="warning">
                  <MessageBarBody>
                    <MessageBarTitle>Not authorized to update this pool</MessageBarTitle>
                    The Console managed identity needs the <strong>Contributor</strong> role on the Synapse workspace to change pool settings.
                    Grant it in the portal (Synapse workspace → Access control (IAM) → Add role assignment → <strong>Contributor</strong> → the Console UAMI), then retry.
                    ARM said: <code>{cfgGate}</code>
                  </MessageBarBody>
                </MessageBar>
              )}
              {cfgError && <MessageBar intent="error"><MessageBarBody><MessageBarTitle>Save failed</MessageBarTitle>{cfgError}</MessageBarBody></MessageBar>}
              {cfgSaved && <MessageBar intent="success"><MessageBarBody>Pool configuration saved — Synapse is applying the change.</MessageBarBody></MessageBar>}
              <div style={{ display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', flexWrap: 'wrap' }}>
                <Button appearance="primary" icon={<Save20Regular />} disabled={cfgSaving || !selected || !!cfgInvalid} onClick={saveConfig}>
                  {cfgSaving ? 'Saving…' : 'Save configuration'}
                </Button>
                <Button appearance="subtle" disabled={cfgSaving || !pool} onClick={() => { if (selected) loadPool(selected); }}>Discard changes</Button>
                <Caption1 className={s.hint}>Persisted to <code>Microsoft.Synapse/workspaces/…/bigDataPools/{pool?.name || '…'}</code> via ARM PATCH.</Caption1>
              </div>
            </div>
          )}
          {tab === 'submit' && (
            <div className={s.form}>
              <div className={s.field}><Caption1>Job name</Caption1><Input value={jobName} onChange={(_, d) => setJobName(d.value)} /></div>
              <div className={s.field}>
                <AdlsPathPicker label="File (.py / .jar to run)" mode="file" value={jobFile}
                  onChange={(loc) => setJobFile(loc?.uri || '')}
                  hint="Browse the lake for the job's main definition file — the Console identity lists containers and paths on your behalf." />
              </div>
              <div className={s.row}>
                <div className={s.field}><Caption1>Main class (JAR only)</Caption1><Input value={jobClass} onChange={(_, d) => setJobClass(d.value)} placeholder="com.example.Main" /></div>
                <div className={s.field}><Caption1>Args (space-separated)</Caption1><Input value={jobArgs} onChange={(_, d) => setJobArgs(d.value)} /></div>
              </div>
              <Button appearance="primary" icon={<Play20Regular />} disabled={busy || !selected || !jobFile} onClick={submit}>
                {busy ? 'Submitting…' : 'Submit batch'}
              </Button>
            </div>
          )}
          {tab === 'runs' && (
            <div style={{ overflow: 'auto' }}>
              <RunsWindowBar window={batchesWindow} />
              <Table aria-label="Recent batches" size="small">
                <TableHeader><TableRow>
                  <TableHeaderCell>Id</TableHeaderCell>
                  <TableHeaderCell>Name</TableHeaderCell>
                  <TableHeaderCell>State</TableHeaderCell>
                  <TableHeaderCell>Result</TableHeaderCell>
                  <TableHeaderCell>App</TableHeaderCell>
                  <TableHeaderCell>Submitter</TableHeaderCell>
                </TableRow></TableHeader>
                <TableBody>
                  {batches.length === 0 && (
                    <TableRow><TableCell colSpan={6}><Caption1>No recent batches.</Caption1></TableCell></TableRow>
                  )}
                  {batches.map((b) => (
                    <TableRow key={b.id}>
                      <TableCell>{b.id}</TableCell>
                      <TableCell>{b.name || '—'}</TableCell>
                      <TableCell>{b.state || '—'}</TableCell>
                      <TableCell>
                        {b.result && (
                          <Badge appearance="filled" color={b.result === 'Succeeded' ? 'success' : b.result === 'Failed' ? 'danger' : 'informative'}>{b.result}</Badge>
                        )}
                      </TableCell>
                      <TableCell><code>{b.appId || '—'}</code></TableCell>
                      <TableCell>{b.submitterName || '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          <Dialog open={scaleOpen} onOpenChange={(_, d) => setScaleOpen(d.open)}>
            <DialogSurface>
              <DialogBody>
                <DialogTitle>Scale Spark pool — {selected}</DialogTitle>
                <DialogContent>
                  <Field label="Mode">
                    <Dropdown
                      value={scaleMode === 'fixed' ? 'Fixed node count' : 'Autoscale'}
                      selectedOptions={[scaleMode]}
                      onOptionSelect={(_, d) => setScaleMode((d.optionValue as 'fixed' | 'autoscale') || 'autoscale')}
                    >
                      <Option value="autoscale">Autoscale</Option>
                      <Option value="fixed">Fixed node count</Option>
                    </Dropdown>
                  </Field>
                  {scaleMode === 'fixed' ? (
                    <Field label="Node count (≥ 3)">
                      <Input type="number" min={3} value={String(scaleNodeCount)} onChange={(_, d) => setScaleNodeCount(Math.max(3, Number(d.value) || 3))} />
                    </Field>
                  ) : (
                    <>
                      <Field label="Min nodes (≥ 3)">
                        <Input type="number" min={3} value={String(scaleMin)} onChange={(_, d) => setScaleMin(Math.max(3, Number(d.value) || 3))} />
                      </Field>
                      <Field label="Max nodes">
                        <Input type="number" min={3} value={String(scaleMax)} onChange={(_, d) => setScaleMax(Math.max(scaleMin, Number(d.value) || scaleMin))} />
                      </Field>
                    </>
                  )}
                  {scaleError && (
                    <MessageBar intent="error"><MessageBarBody><MessageBarTitle>Scale failed</MessageBarTitle>{scaleError}</MessageBarBody></MessageBar>
                  )}
                </DialogContent>
                <DialogActions>
                  <Button appearance="secondary" onClick={() => setScaleOpen(false)} disabled={busy}>Cancel</Button>
                  <Button appearance="primary" onClick={applyScale} disabled={busy}>{busy ? 'Applying…' : 'Apply scale'}</Button>
                </DialogActions>
              </DialogBody>
            </DialogSurface>
          </Dialog>

          <Dialog open={apOpen} onOpenChange={(_, d) => setApOpen(d.open)}>
            <DialogSurface>
              <DialogBody>
                <DialogTitle>Auto-pause — {selected}</DialogTitle>
                <DialogContent>
                  <Field label="Enable auto-pause">
                    <Switch checked={apEnabled} onChange={(_, d) => setApEnabled(d.checked)} label={apEnabled ? 'Enabled' : 'Disabled'} />
                  </Field>
                  {apEnabled && (
                    <Field label="Idle delay (minutes, ≥ 5)">
                      <Input type="number" min={5} value={String(apDelay)} onChange={(_, d) => setApDelay(Math.max(5, Number(d.value) || 5))} />
                    </Field>
                  )}
                  {apError && (
                    <MessageBar intent="error"><MessageBarBody><MessageBarTitle>Update failed</MessageBarTitle>{apError}</MessageBarBody></MessageBar>
                  )}
                </DialogContent>
                <DialogActions>
                  <Button appearance="secondary" onClick={() => setApOpen(false)} disabled={busy}>Cancel</Button>
                  <Button appearance="primary" onClick={applyAutoPause} disabled={busy}>{busy ? 'Applying…' : 'Apply'}</Button>
                </DialogActions>
              </DialogBody>
            </DialogSurface>
          </Dialog>
        </div>
      }
    />
  );
}

// ============================================================
// Synapse — Pipeline (full editor delegated to PipelineEditorCore)
// ============================================================
export function SynapsePipelineEditor({ item, id }: { item: FabricItemType; id: string }) {
  // Synapse Integrate pipeline — full editor delegated to the shared core,
  // which resolves the item->Azure-pipeline binding before any REST call
  // (fixes the 404 PipelineNotFound bug where the Loom GUID was sent as the
  // pipeline name). See pipeline-editor-core.tsx.
  return (
    <PipelineEditorCore
      item={item}
      id={id}
      config={{
        slug: 'synapse-pipeline',
        containerLabel: 'workspace',
        supportsValidate: false,
        palette: [
          { label: 'Copy data', prefix: 'Copy', build: (name) => ({ name, type: 'Copy', typeProperties: { source: {}, sink: {} }, dependsOn: [] }) },
          { label: 'Notebook', prefix: 'Notebook', build: (name) => ({ name, type: 'SynapseNotebook', typeProperties: { notebook: { referenceName: '', type: 'NotebookReference' } }, dependsOn: [] }) },
          { label: 'Stored procedure', prefix: 'SP', build: (name) => ({ name, type: 'SqlServerStoredProcedure', typeProperties: { storedProcedureName: '' }, dependsOn: [] }) },
          { label: 'Mapping data flow', prefix: 'Dataflow', build: (name) => ({ name, type: 'ExecuteDataFlow', typeProperties: {}, dependsOn: [] }) },
        ],
      }}
    />
  );
}

// ============================================================
// Azure Data Factory — Pipeline (real-REST against adf-loom-*)
// ============================================================
// (Ribbon defined inside the component via useMemo.)

interface AdfPipelineDTO {
  name: string;
  properties: { activities?: unknown[]; description?: string; parameters?: Record<string, { type: string; defaultValue?: unknown }> };
}

export function AdfPipelineEditor({ item, id }: { item: FabricItemType; id: string }) {
  // ADF Integrate pipeline — full editor delegated to the shared core, which
  // resolves the item->Azure-pipeline binding before any REST call (fixes the
  // 404 PipelineNotFound / NotFound bug where the Loom GUID was sent as the
  // pipeline name, and the missing /runs route). See pipeline-editor-core.tsx.
  return (
    <PipelineEditorCore
      item={item}
      id={id}
      config={{
        slug: 'adf-pipeline',
        containerLabel: 'factory',
        supportsValidate: true,
        palette: [
          { label: 'Copy data', prefix: 'Copy', build: (name) => ({ name, type: 'Copy', typeProperties: { source: {}, sink: {} }, dependsOn: [] }) },
          { label: 'Mapping data flow', prefix: 'Dataflow', build: (name) => ({ name, type: 'ExecuteDataFlow', typeProperties: {}, dependsOn: [] }) },
          { label: 'Notebook', prefix: 'Notebook', build: (name) => ({ name, type: 'DatabricksNotebook', typeProperties: { notebookPath: '' }, dependsOn: [] }) },
          { label: 'Stored procedure', prefix: 'SP', build: (name) => ({ name, type: 'SqlServerStoredProcedure', typeProperties: { storedProcedureName: '' }, dependsOn: [] }) },
        ],
      }}
    />
  );
}

// ============================================================
// Azure Data Factory — Dataset (real-REST)
// ============================================================
// (Ribbon defined inside the component via useMemo.)

interface AdfDatasetDTO {
  name: string;
  properties: {
    type: string;
    linkedServiceName?: { referenceName: string; type: 'LinkedServiceReference' };
    schema?: Array<{ name?: string; type?: string }>;
    typeProperties?: Record<string, any>;
  };
}
interface AdfLinkedServiceDTO { name: string; properties: { type: string } }

// Dataset types Loom exposes a guided builder for (shared with the Manage hub).
const ADF_DATASET_TYPES = DS_TYPES;

export function AdfDatasetEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [datasets, setDatasets] = useState<AdfDatasetDTO[]>([]);
  const [linkedServices, setLinkedServices] = useState<AdfLinkedServiceDTO[]>([]);
  const [selected, setSelected] = useState<string>(id);
  const [ds, setDs] = useState<AdfDatasetDTO | null>(null);
  const [type, setType] = useState<string>('DelimitedText');
  const [linkedService, setLinkedService] = useState<string>('');
  // Guided location/format config (no raw typeProperties JSON — loom_no_freeform_config).
  const [container, setContainer] = useState<string>('');
  const [folder, setFolder] = useState<string>('');
  const [file, setFile] = useState<string>('');
  const [compression, setCompression] = useState<string>('none');
  const [columnDelimiter, setColumnDelimiter] = useState<string>(',');
  const [rowDelimiter, setRowDelimiter] = useState<string>('');
  const [firstRowAsHeader, setFirstRowAsHeader] = useState<boolean>(true);
  const [quoteChar, setQuoteChar] = useState<string>('"');
  const [escapeChar, setEscapeChar] = useState<string>('\\');
  const [encodingName, setEncodingName] = useState<string>('');
  const [tableSchema, setTableSchema] = useState<string>('');
  const [tableName, setTableName] = useState<string>('');
  // REST / Cosmos / Dynamics guided fields (no raw typeProperties JSON).
  const [relativeUrl, setRelativeUrl] = useState<string>('');
  const [requestMethod, setRequestMethod] = useState<string>('GET');
  const [paginationRule, setPaginationRule] = useState<string>('');
  const [collectionName, setCollectionName] = useState<string>('');
  const [entityName, setEntityName] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    setError(null);
    try {
      const r = await clientFetch('/api/items/adf-dataset');
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'list failed');
      setDatasets(j.datasets || []);
      if (j.datasets?.length && !j.datasets.find((d: AdfDatasetDTO) => d.name === selected)) {
        setSelected(j.datasets[0].name);
      }
    } catch (e: any) { setError(e?.message || String(e)); }
  }, [selected]);

  const loadLinkedServices = useCallback(async () => {
    try {
      const r = await clientFetch('/api/adf/linked-services');
      const j = await r.json();
      if (j.ok) setLinkedServices(j.linkedServices || []);
    } catch { /* ignore */ }
  }, []);

  // #3564 — ONLY THE NEWEST loadDataset MAY WRITE STATE.
  //
  // MEASURED SHAPE. `selected` is seeded with the Loom item id, and `loadList()`
  // then RE-POINTS it at the factory's first real dataset name. Both effects fire
  // on the first render, so two `loadDataset` calls are in flight at once: one
  // for the item GUID (which is not an ADF dataset name and 404s) and one for the
  // name that was actually opened. Whichever RESOLVES LAST wrote last, so on the
  // unlucky interleaving the editor rendered a red
  // "The document could not be retrieved because it does not exist. (NotFound)"
  // over a dataset that had already loaded cleanly — and a reload "fixed" it,
  // which is the signature of a race rather than a backend state.
  //
  // That banner asserted a fact about the CURRENTLY OPEN dataset that the code
  // had not established (deploy-integrity R7), on the first open of a freshly
  // created item (`ux-baseline.md`: first-open must be clean). A monotonic
  // sequence number is the fix rather than a retry: retrying the superseded
  // request would still be answering a question nobody is asking any more.
  const datasetSeq = useRef(0);

  const loadDataset = useCallback(async (name: string) => {
    const seq = ++datasetSeq.current;
    const stale = () => seq !== datasetSeq.current;
    setError(null);
    try {
      const r = await clientFetch(`/api/items/adf-dataset/${encodeURIComponent(name)}`);
      const j = await r.json();
      if (stale()) return;
      if (!j.ok) throw new Error(j.error || 'get failed');
      setDs(j.dataset);
      const dsType = j.dataset?.properties?.type || 'DelimitedText';
      setType(dsType);
      setLinkedService(j.dataset?.properties?.linkedServiceName?.referenceName || '');
      // Hydrate the guided builder fields from typeProperties so datasets round-trip.
      const g = readDatasetTypeProperties(j.dataset?.properties?.typeProperties);
      setContainer(g.container || '');
      setFolder(g.folder || '');
      setFile(g.file || '');
      setCompression(g.compression || 'none');
      setColumnDelimiter(g.columnDelimiter || ',');
      setRowDelimiter(g.rowDelimiter || '');
      setFirstRowAsHeader(g.firstRowAsHeader ?? true);
      setQuoteChar(g.quoteChar || '"');
      setEscapeChar(g.escapeChar || '\\');
      setEncodingName(g.encodingName || '');
      setTableSchema(g.schema || '');
      setTableName(g.table || '');
      setRelativeUrl(g.relativeUrl || '');
      setRequestMethod(g.requestMethod || 'GET');
      setPaginationRule(g.paginationRule || '');
      setCollectionName(g.collectionName || '');
      setEntityName(g.entityName || '');
    } catch (e: any) {
      // A superseded request's failure is not a fact about the dataset the user
      // is looking at, so it must not be reported as one.
      if (stale()) return;
      setError(e?.message || String(e));
    }
  }, []);

  useEffect(() => { loadList(); loadLinkedServices(); }, [loadList, loadLinkedServices]);
  useEffect(() => { if (selected) loadDataset(selected); }, [selected, loadDataset]);

  const save = useCallback(async () => {
    if (!selected || !linkedService) {
      setError('Pick a linked service.');
      return;
    }
    setBusy(true); setError(null);
    try {
      // Build typeProperties from the guided location/format fields — never raw JSON.
      // The location type derives from the selected linked service's connector type.
      const lsType = linkedServices.find((l) => l.name === linkedService)?.properties?.type;
      const typeProperties = buildDatasetTypeProperties({
        type,
        linkedServiceType: lsType,
        container,
        folder,
        file,
        compression,
        columnDelimiter,
        rowDelimiter,
        firstRowAsHeader,
        quoteChar,
        escapeChar,
        encodingName,
        schema: tableSchema,
        table: tableName,
        relativeUrl,
        requestMethod,
        paginationRule,
        collectionName,
        entityName,
      });
      const body: AdfDatasetDTO = {
        name: selected,
        properties: {
          type,
          linkedServiceName: { referenceName: linkedService, type: 'LinkedServiceReference' },
          schema: ds?.properties.schema || [],
          typeProperties,
        },
      };
      try { window.dispatchEvent(new CustomEvent('loom:item-saving')); } catch {}
      const r = await clientFetch(`/api/items/adf-dataset/${encodeURIComponent(selected)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'save failed');
      try { window.dispatchEvent(new CustomEvent('loom:item-saved', { detail: { label: selected } })); } catch {}
      await loadDataset(selected);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [selected, linkedService, linkedServices, type, container, folder, file, compression,
      columnDelimiter, rowDelimiter, firstRowAsHeader, quoteChar, escapeChar, encodingName,
      tableSchema, tableName, relativeUrl, requestMethod, paginationRule, collectionName, entityName,
      ds, loadDataset]);

  // v3.28 Phase 4.5: Ctrl+S triggers Save. Mirrors ADF Studio behavior.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (selected && !busy) save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, busy, save]);

  // Inline schema editing — mutate the in-memory dataset; Save PUTs the whole
  // dataset (schema included) through the real ADF datasets REST.
  const patchSchema = useCallback((next: Array<{ name?: string; type?: string }>) => {
    setDs((prev) => prev ? { ...prev, properties: { ...prev.properties, schema: next } } : prev);
  }, []);
  const addColumn = useCallback(() => {
    const cur = ds?.properties.schema || [];
    patchSchema([...cur, { name: `column${cur.length + 1}`, type: 'String' }]);
  }, [ds, patchSchema]);
  const clearSchema = useCallback(() => patchSchema([]), [patchSchema]);

  const createNew = useCallback(async () => {
    const name = window.prompt('New dataset name');
    if (!name || !linkedServices.length) {
      if (!linkedServices.length) setError('No linked services found. Create one in ADF Studio first.');
      return;
    }
    setBusy(true); setError(null);
    try {
      // Seed an empty DelimitedText dataset; the guided builder fills typeProperties on Save.
      const seedLs = linkedServices[0];
      const typeProperties = buildDatasetTypeProperties({
        type: 'DelimitedText',
        linkedServiceType: seedLs.properties?.type,
      });
      const body: AdfDatasetDTO = {
        name,
        properties: {
          type: 'DelimitedText',
          linkedServiceName: { referenceName: seedLs.name, type: 'LinkedServiceReference' },
          typeProperties,
        },
      };
      const r = await clientFetch('/api/items/adf-dataset', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'create failed');
      await loadList();
      setSelected(name);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [linkedServices, loadList]);

  // Ribbon — Save + inline schema column editing (add/clear), all persisted
  // via the real ADF datasets PUT. No dead disabled buttons.
  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Item', actions: [
        { label: 'New dataset', icon: <Add20Regular />, onClick: createNew },
        { label: busy ? 'Saving…' : 'Save', icon: <Save20Regular />, onClick: !busy && selected ? save : undefined, disabled: busy || !selected },
      ]},
      { label: 'Schema', actions: [
        { label: 'Add column', onClick: selected ? addColumn : undefined, disabled: !selected },
        { label: 'Clear schema', onClick: selected && (ds?.properties.schema?.length || 0) > 0 ? clearSchema : undefined, disabled: !selected || (ds?.properties.schema?.length || 0) === 0 },
      ]},
    ]},
  ], [busy, selected, save, createNew, ds]);

  // Container label (File system / Bucket / Container) derives from the
  // selected linked service's connector — computed once for the section.
  const selectedLsType = linkedServices.find((l) => l.name === linkedService)?.properties?.type;
  const containerLabel = containerLabelFor(locationTypeFor(selectedLsType));

  return (
    <ItemEditorChrome splitKeyPrefix={item.slug} item={item} id={id} ribbon={ribbon}
      leftPanel={
        <div style={{ padding: tokens.spacingVerticalS }}>
          <Tree aria-label="ADF datasets" defaultOpenItems={['d']}>
            <TreeItem itemType="branch" value="d">
              <TreeItemLayout iconBefore={<Database20Regular />}>Datasets ({datasets.length})</TreeItemLayout>
              <Tree>
                {datasets.map((d) => (
                  <TreeItem key={d.name} itemType="leaf" value={`ds-${d.name}`} onClick={() => setSelected(d.name)}>
                    <TreeItemLayout iconBefore={<DocumentTable20Regular />}>{d.name} {selected === d.name && '·'}</TreeItemLayout>
                  </TreeItem>
                ))}
              </Tree>
            </TreeItem>
          </Tree>
          <Button size="small" appearance="outline" onClick={createNew} style={{ marginTop: tokens.spacingVerticalS }}>+ New dataset</Button>
        </div>
      }
      main={
        <div className={s.form}>
          <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center', flexWrap: 'wrap' }}>
            <Badge appearance="filled" color="brand">{selected || '(no dataset)'}</Badge>
            <Badge appearance="outline">{type}</Badge>
            <Button appearance="primary" icon={<Save20Regular />} disabled={busy || !selected} onClick={save} style={{ marginLeft: 'auto' }}>Save</Button>
          </div>
          {error && (
            <BackendStateBar error={error} title="ADF Dataset" />
          )}
          <Subtitle2>Dataset configuration</Subtitle2>
          <div className={s.row}>
            <div className={s.field}>
              <Caption1>Type</Caption1>
              <Dropdown value={DS_TYPE_LABELS[type] || type} selectedOptions={[type]} onOptionSelect={(_, d) => setType(d.optionValue || 'DelimitedText')}>
                {ADF_DATASET_TYPES.map((t) => <Option key={t} value={t} text={DS_TYPE_LABELS[t] || t}>{DS_TYPE_LABELS[t] || t}</Option>)}
              </Dropdown>
            </div>
            <div className={s.field}>
              <Caption1>Linked service ({linkedServices.length} available)</Caption1>
              <Dropdown value={linkedService} selectedOptions={[linkedService]} onOptionSelect={(_, d) => setLinkedService(d.optionValue || '')}>
                {linkedServices.map((ls) => <Option key={ls.name} value={ls.name}>{`${ls.name} (${ls.properties.type})`}</Option>)}
              </Dropdown>
            </div>
          </div>
          {FILE_DS_TYPES.has(type) && (
            <div className={s.section}>
              <Subtitle2>Location</Subtitle2>
              <Caption1 className={s.hint}>
                {containerLabel} / folder / file — the {containerLabel.toLowerCase()} field derives from the selected linked service connector.
              </Caption1>
              <div className={s.row}>
                <div className={s.field}>
                  <Caption1>{containerLabel}</Caption1>
                  <Input value={container} onChange={(_, d) => setContainer(d.value)} placeholder="raw" />
                </div>
                <div className={s.field}>
                  <Caption1>Folder path</Caption1>
                  <Input value={folder} onChange={(_, d) => setFolder(d.value)} placeholder="orders/year=2026" />
                </div>
                <div className={s.field}>
                  <Caption1>File name</Caption1>
                  <Input value={file} onChange={(_, d) => setFile(d.value)} placeholder="*.parquet (or @dataset().fileName)" />
                </div>
              </div>
              <div className={s.row}>
                <div className={s.field}>
                  <Caption1>Compression</Caption1>
                  <Dropdown value={compression} selectedOptions={[compression]} onOptionSelect={(_, d) => setCompression(d.optionValue || 'none')}>
                    {COMPRESSION_CODECS.map((c) => <Option key={c} value={c}>{c}</Option>)}
                  </Dropdown>
                </div>
                <div className={s.field} />
                <div className={s.field} />
              </div>
              {type === 'DelimitedText' && (
                <>
                  <Subtitle2>Delimited text format</Subtitle2>
                  <div className={s.row}>
                    <div className={s.field}>
                      <Caption1>Column delimiter</Caption1>
                      <Dropdown value={columnDelimiter} selectedOptions={[columnDelimiter]} onOptionSelect={(_, d) => setColumnDelimiter(d.optionValue || ',')}>
                        {[{ v: ',', l: 'Comma (,)' }, { v: '\t', l: 'Tab (\\t)' }, { v: ';', l: 'Semicolon (;)' }, { v: '|', l: 'Pipe (|)' }, { v: ' ', l: 'Space' }].map((o) => <Option key={o.v} value={o.v} text={o.l}>{o.l}</Option>)}
                      </Dropdown>
                    </div>
                    <div className={s.field}>
                      <Caption1>Row delimiter</Caption1>
                      <Dropdown value={rowDelimiter || '(default)'} selectedOptions={[rowDelimiter]} onOptionSelect={(_, d) => setRowDelimiter(d.optionValue === '(default)' ? '' : (d.optionValue || ''))}>
                        {[{ v: '', l: '(default)' }, { v: '\n', l: 'Line feed (\\n)' }, { v: '\r\n', l: 'CRLF (\\r\\n)' }, { v: '\r', l: 'Carriage return (\\r)' }].map((o) => <Option key={o.l} value={o.v || '(default)'} text={o.l}>{o.l}</Option>)}
                      </Dropdown>
                    </div>
                    <div className={s.field}>
                      <Caption1>Encoding</Caption1>
                      <Input value={encodingName} onChange={(_, d) => setEncodingName(d.value)} placeholder="UTF-8" />
                    </div>
                  </div>
                  <div className={s.row}>
                    <div className={s.field}>
                      <Caption1>Quote character</Caption1>
                      <Input value={quoteChar} onChange={(_, d) => setQuoteChar(d.value)} placeholder={'"'} />
                    </div>
                    <div className={s.field}>
                      <Caption1>Escape character</Caption1>
                      <Input value={escapeChar} onChange={(_, d) => setEscapeChar(d.value)} placeholder={'\\'} />
                    </div>
                    <div className={s.switchField}>
                      <Switch checked={firstRowAsHeader} onChange={(_, d) => setFirstRowAsHeader(!!d.checked)} label="First row as header" />
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
          {TABLE_DS_TYPES.has(type) && (
            <div className={s.section}>
              <Subtitle2>Table reference</Subtitle2>
              <div className={s.row}>
                <div className={s.field}>
                  <Caption1>Schema</Caption1>
                  <Input value={tableSchema} onChange={(_, d) => setTableSchema(d.value)} placeholder="dbo" />
                </div>
                <div className={s.field}>
                  <Caption1>Table</Caption1>
                  <Input value={tableName} onChange={(_, d) => setTableName(d.value)} placeholder="FactSales" />
                </div>
              </div>
            </div>
          )}
          {REST_DS_TYPES.has(type) && (
            <div className={s.section}>
              <Subtitle2>REST resource</Subtitle2>
              <Caption1 className={s.hint}>Path appended to the linked service base URL — no raw JSON. Maps to dataset typeProperties.relativeUrl / requestMethod.</Caption1>
              <div className={s.row}>
                <div className={s.field}>
                  <Caption1>Relative URL</Caption1>
                  <Input value={relativeUrl} onChange={(_, d) => setRelativeUrl(d.value)} placeholder="v1/customers" />
                </div>
                <div className={s.field}>
                  <Caption1>Request method</Caption1>
                  <Dropdown value={requestMethod} selectedOptions={[requestMethod]} onOptionSelect={(_, d) => setRequestMethod(d.optionValue || 'GET')}>
                    {['GET', 'POST'].map((m) => <Option key={m} value={m}>{m}</Option>)}
                  </Dropdown>
                </div>
                <div className={s.field}>
                  <Caption1>Pagination next-URL (optional)</Caption1>
                  <Input value={paginationRule} onChange={(_, d) => setPaginationRule(d.value)} placeholder="$.paging.next" />
                </div>
              </div>
            </div>
          )}
          {COSMOS_DS_TYPES.has(type) && (
            <div className={s.section}>
              <Subtitle2>Cosmos DB container</Subtitle2>
              <Caption1 className={s.hint}>SQL-API container (collection) on the linked Cosmos DB account. Maps to typeProperties.collectionName.</Caption1>
              <div className={s.row}>
                <div className={s.field}>
                  <Caption1>Container / collection</Caption1>
                  <Input value={collectionName} onChange={(_, d) => setCollectionName(d.value)} placeholder="orders" />
                </div>
              </div>
            </div>
          )}
          {DYNAMICS_DS_TYPES.has(type) && (
            <div className={s.section}>
              <Subtitle2>Dataverse / Dynamics entity</Subtitle2>
              <Caption1 className={s.hint}>Logical entity (table) name on the linked Dataverse / Dynamics 365 environment. Maps to typeProperties.entityName.</Caption1>
              <div className={s.row}>
                <div className={s.field}>
                  <Caption1>Entity name</Caption1>
                  <Input value={entityName} onChange={(_, d) => setEntityName(d.value)} placeholder="account" />
                </div>
              </div>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS }}>
            <Subtitle2>Schema ({ds?.properties.schema?.length || 0} columns)</Subtitle2>
            <Button size="small" icon={<Add20Regular />} disabled={!selected} onClick={addColumn}>Add column</Button>
            {(ds?.properties.schema?.length || 0) > 0 && (
              <Button size="small" appearance="subtle" disabled={!selected} onClick={clearSchema}>Clear</Button>
            )}
          </div>
          <Caption1>Define columns inline — saved with the dataset via the ADF datasets REST. (ADF Studio "Import schema" requires an interactive debug session; type columns here instead.)</Caption1>
          <Table aria-label="Schema" size="small">
            <TableHeader><TableRow><TableHeaderCell>Name</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell><TableHeaderCell /></TableRow></TableHeader>
            <TableBody>
              {(ds?.properties.schema || []).length === 0 && (
                <TableRow><TableCell colSpan={3}><Caption1>No columns yet. Click "Add column" to define the schema.</Caption1></TableCell></TableRow>
              )}
              {(ds?.properties.schema || []).map((c, i) => (
                <TableRow key={i}>
                  <TableCell>
                    <Input size="small" value={c.name || ''} placeholder="column name"
                      onChange={(_, d) => patchSchema((ds?.properties.schema || []).map((x, j) => j === i ? { ...x, name: d.value } : x))} />
                  </TableCell>
                  <TableCell>
                    <Dropdown size="small" value={c.type || 'String'} selectedOptions={[c.type || 'String']}
                      onOptionSelect={(_, d) => patchSchema((ds?.properties.schema || []).map((x, j) => j === i ? { ...x, type: d.optionValue || 'String' } : x))}>
                      {['String', 'Int32', 'Int64', 'Decimal', 'Double', 'Boolean', 'DateTime', 'Date', 'Guid', 'Binary'].map((t) => <Option key={t} value={t}>{t}</Option>)}
                    </Dropdown>
                  </TableCell>
                  <TableCell>
                    <Button size="small" appearance="subtle" icon={<Delete20Regular />} aria-label="Delete column"
                      onClick={() => patchSchema((ds?.properties.schema || []).filter((_, j) => j !== i))} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      }
    />
  );
}

// ============================================================
// Azure Data Factory — Trigger (real-REST)
// ============================================================
// (Ribbon defined inside the component via useMemo.)

interface AdfTriggerDTO {
  name: string;
  properties: {
    type: string;
    runtimeState?: 'Started' | 'Stopped' | 'Disabled';
    pipelines?: Array<{ pipelineReference: { referenceName: string; type: 'PipelineReference' }; parameters?: Record<string, unknown> }>;
    typeProperties?: Record<string, any>;
  };
}

const ADF_TRIGGER_TYPES = ['ScheduleTrigger', 'TumblingWindowTrigger', 'BlobEventsTrigger'];

export function AdfTriggerEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [triggers, setTriggers] = useState<AdfTriggerDTO[]>([]);
  const [pipelines, setPipelines] = useState<AdfPipelineDTO[]>([]);
  const [selected, setSelected] = useState<string>(id);
  const [tr, setTr] = useState<AdfTriggerDTO | null>(null);
  const [type, setType] = useState<string>('ScheduleTrigger');
  const [frequency, setFrequency] = useState<string>('Hour');
  const [interval, setIntervalMin] = useState<string>('1');
  const [timeZone, setTimeZone] = useState<string>('UTC');
  const [targetPipeline, setTargetPipeline] = useState<string>('');
  const [paramRows, setParamRows] = useState<Array<{ key: string; value: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    setError(null);
    try {
      const r = await clientFetch('/api/items/adf-trigger');
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'list failed');
      setTriggers(j.triggers || []);
      if (j.triggers?.length && !j.triggers.find((t: AdfTriggerDTO) => t.name === selected)) {
        setSelected(j.triggers[0].name);
      }
    } catch (e: any) { setError(e?.message || String(e)); }
  }, [selected]);

  const loadPipelines = useCallback(async () => {
    try {
      const r = await clientFetch('/api/items/adf-pipeline');
      const j = await r.json();
      if (j.ok) setPipelines(j.pipelines || []);
    } catch { /* ignore */ }
  }, []);

  const loadTrigger = useCallback(async (name: string) => {
    setError(null);
    try {
      const r = await clientFetch(`/api/items/adf-trigger/${encodeURIComponent(name)}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'get failed');
      setTr(j.trigger);
      const p = j.trigger?.properties || {};
      setType(p.type || 'ScheduleTrigger');
      const recur = p.typeProperties?.recurrence;
      if (recur) {
        setFrequency(recur.frequency || 'Hour');
        setIntervalMin(String(recur.interval ?? '1'));
        setTimeZone(recur.timeZone || 'UTC');
      }
      setTargetPipeline(p.pipelines?.[0]?.pipelineReference?.referenceName || '');
      const params = p.pipelines?.[0]?.parameters || {};
      setParamRows(Object.entries(params).map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value) })));
    } catch (e: any) { setError(e?.message || String(e)); }
  }, []);

  useEffect(() => { loadList(); loadPipelines(); }, [loadList, loadPipelines]);
  useEffect(() => { if (selected) loadTrigger(selected); }, [selected, loadTrigger]);

  const save = useCallback(async () => {
    if (!selected || !targetPipeline) {
      setError('Pick a target pipeline.');
      return;
    }
    setBusy(true); setError(null);
    try {
      let typeProperties: Record<string, any> = {};
      if (type === 'ScheduleTrigger') {
        typeProperties = {
          recurrence: {
            frequency,
            interval: Number(interval) || 1,
            timeZone,
            startTime: new Date().toISOString(),
          },
        };
      } else if (type === 'TumblingWindowTrigger') {
        typeProperties = {
          frequency,
          interval: Number(interval) || 1,
          startTime: new Date().toISOString(),
          delay: '00:00:00',
          maxConcurrency: 1,
        };
      } else if (type === 'BlobEventsTrigger') {
        typeProperties = {
          blobPathBeginsWith: '/container/blobs/',
          events: ['Microsoft.Storage.BlobCreated'],
          scope: '',
        };
      }
      const parameters: Record<string, unknown> = {};
      for (const { key, value } of paramRows) {
        if (!key.trim()) continue;
        try { parameters[key.trim()] = JSON.parse(value); } catch { parameters[key.trim()] = value; }
      }
      const body: AdfTriggerDTO = {
        name: selected,
        properties: {
          type,
          pipelines: [{
            pipelineReference: { referenceName: targetPipeline, type: 'PipelineReference' },
            parameters,
          }],
          typeProperties,
        },
      };
      try { window.dispatchEvent(new CustomEvent('loom:item-saving')); } catch {}
      const r = await clientFetch(`/api/items/adf-trigger/${encodeURIComponent(selected)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'save failed');
      try { window.dispatchEvent(new CustomEvent('loom:item-saved', { detail: { label: selected } })); } catch {}
      await loadTrigger(selected);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [selected, targetPipeline, type, frequency, interval, timeZone, paramRows, loadTrigger]);

  // v3.28 Phase 4.5: Ctrl+S triggers Save.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (selected && !busy && targetPipeline) save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, busy, targetPipeline, save]);

  const setState = useCallback(async (action: 'start' | 'stop') => {
    if (!selected) return;
    setBusy(true); setError(null);
    try {
      const r = await clientFetch(`/api/items/adf-trigger/${encodeURIComponent(selected)}/state`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || `${action} failed`);
      await loadTrigger(selected);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [selected, loadTrigger]);

  const createNew = useCallback(async () => {
    const name = window.prompt('New trigger name');
    if (!name || !pipelines.length) {
      if (!pipelines.length) setError('No pipelines to attach to. Create one first.');
      return;
    }
    setBusy(true); setError(null);
    try {
      const body: AdfTriggerDTO = {
        name,
        properties: {
          type: 'ScheduleTrigger',
          pipelines: [{ pipelineReference: { referenceName: pipelines[0].name, type: 'PipelineReference' }, parameters: {} }],
          typeProperties: { recurrence: { frequency: 'Hour', interval: 1, timeZone: 'UTC', startTime: new Date().toISOString() } },
        },
      };
      const r = await clientFetch('/api/items/adf-trigger', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'create failed');
      await loadList();
      setSelected(name);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [pipelines, loadList]);

  const runtimeState = tr?.properties.runtimeState || 'Stopped';

  // Ribbon — Start/Stop wire to inline setState; Recurrence/Parameters honestly disabled
  // (the form fields below are the actual edit surface).
  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'State', actions: [
        { label: 'Start', onClick: !busy && selected && runtimeState !== 'Started' ? () => setState('start') : undefined, disabled: busy || !selected || runtimeState === 'Started', title: runtimeState === 'Started' ? 'Trigger already started' : (!selected ? 'Select a trigger first' : undefined) },
        { label: 'Stop', onClick: !busy && selected && runtimeState === 'Started' ? () => setState('stop') : undefined, disabled: busy || !selected || runtimeState !== 'Started', title: runtimeState !== 'Started' ? 'Trigger is not started' : undefined },
      ]},
      { label: 'Item', actions: [
        { label: 'New trigger', icon: <Add20Regular />, onClick: createNew },
        { label: busy ? 'Saving…' : 'Save', icon: <Save20Regular />, onClick: !busy && selected && targetPipeline ? save : undefined, disabled: busy || !selected || !targetPipeline },
      ]},
    ]},
  ], [busy, selected, runtimeState, setState, createNew, save, targetPipeline]);

  return (
    <ItemEditorChrome splitKeyPrefix={item.slug} item={item} id={id} ribbon={ribbon}
      leftPanel={
        <div style={{ padding: tokens.spacingVerticalS }}>
          <Tree aria-label="ADF triggers" defaultOpenItems={['t']}>
            <TreeItem itemType="branch" value="t">
              <TreeItemLayout iconBefore={<Server20Regular />}>Triggers ({triggers.length})</TreeItemLayout>
              <Tree>
                {triggers.map((t) => (
                  <TreeItem key={t.name} itemType="leaf" value={`tr-${t.name}`} onClick={() => setSelected(t.name)}>
                    <TreeItemLayout iconBefore={<ArrowSync20Regular />}>{t.name} {selected === t.name && '·'}</TreeItemLayout>
                  </TreeItem>
                ))}
              </Tree>
            </TreeItem>
          </Tree>
          <Button size="small" appearance="outline" onClick={createNew} style={{ marginTop: tokens.spacingVerticalS }}>+ New trigger</Button>
        </div>
      }
      main={
        <div className={s.form}>
          <div style={{ display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center', flexWrap: 'wrap' }}>
            <Badge appearance="filled" color="brand">{selected || '(no trigger)'}</Badge>
            <Badge appearance="filled" color={runtimeState === 'Started' ? 'success' : 'informative'}>{runtimeState}</Badge>
            <Button appearance="primary" icon={<Save20Regular />} disabled={busy || !selected} onClick={save}>Save</Button>
            <Button appearance="outline" icon={<Play20Regular />} disabled={busy || !selected || runtimeState === 'Started'} onClick={() => setState('start')}>Start</Button>
            <Button appearance="outline" icon={<Pause20Regular />} disabled={busy || !selected || runtimeState !== 'Started'} onClick={() => setState('stop')}>Stop</Button>
          </div>
          {error && (
            <BackendStateBar error={error} title="ADF Trigger" />
          )}
          <Subtitle2>Trigger configuration</Subtitle2>
          <div className={s.row}>
            <div className={s.field}>
              <Caption1>Type</Caption1>
              <Dropdown value={type} selectedOptions={[type]} onOptionSelect={(_, d) => setType(d.optionValue || 'ScheduleTrigger')}>
                {ADF_TRIGGER_TYPES.map((t) => <Option key={t} value={t}>{t}</Option>)}
              </Dropdown>
            </div>
            <div className={s.field}>
              <Caption1>Target pipeline ({pipelines.length} available)</Caption1>
              <Dropdown value={targetPipeline} selectedOptions={[targetPipeline]} onOptionSelect={(_, d) => setTargetPipeline(d.optionValue || '')}>
                {pipelines.map((p) => <Option key={p.name} value={p.name}>{p.name}</Option>)}
              </Dropdown>
            </div>
          </div>
          {(type === 'ScheduleTrigger' || type === 'TumblingWindowTrigger') && (
            <div className={s.row}>
              <div className={s.field}>
                <Caption1>Frequency</Caption1>
                <Dropdown value={frequency} selectedOptions={[frequency]} onOptionSelect={(_, d) => setFrequency(d.optionValue || 'Hour')}>
                  {['Minute', 'Hour', 'Day', 'Week', 'Month'].map((f) => <Option key={f} value={f}>{f}</Option>)}
                </Dropdown>
              </div>
              <div className={s.field}><Caption1>Interval</Caption1><Input value={interval} onChange={(_, d) => setIntervalMin(d.value)} /></div>
              <div className={s.field}><Caption1>Time zone</Caption1><Input value={timeZone} onChange={(_, d) => setTimeZone(d.value)} /></div>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS }}>
            <Subtitle2>Pipeline parameters</Subtitle2>
            <Button size="small" icon={<Add20Regular />} onClick={() => setParamRows((r) => [...r, { key: '', value: '' }])}>Add parameter</Button>
          </div>
          <Caption1>Values passed to <code>{targetPipeline || 'the pipeline'}</code> each time the trigger fires. Strings or JSON literals.</Caption1>
          {paramRows.length === 0 && <Caption1>No parameters — the pipeline runs with its defaults.</Caption1>}
          {paramRows.map((row, i) => (
            <div key={i} style={{ display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center' }}>
              <Input style={{ flex: 1 }} placeholder="name" value={row.key}
                onChange={(_, d) => setParamRows((rs) => rs.map((x, j) => j === i ? { ...x, key: d.value } : x))} />
              <Input style={{ flex: 2 }} placeholder='value (e.g. "raw/2026" or 5)' value={row.value}
                onChange={(_, d) => setParamRows((rs) => rs.map((x, j) => j === i ? { ...x, value: d.value } : x))} />
              <Button size="small" appearance="subtle" icon={<Delete20Regular />} aria-label="Remove parameter"
                onClick={() => setParamRows((rs) => rs.filter((_, j) => j !== i))} />
            </div>
          ))}
        </div>
      }
    />
  );
}

// ============================================================
// U-SQL job (Azure Data Lake Analytics)
// ============================================================
// (Ribbon defined inside the component via useMemo.)

const USQL_SAMPLE = `// U-SQL — Azure Data Lake Analytics (RETIRED 2024-02-29)
@orders = EXTRACT
  OrderId int,
  CustomerId string,
  Amount  decimal,
  OrderDate DateTime
FROM "/raw/orders/{*}.csv"
USING Extractors.Csv(skipFirstNRows: 1);

@agg = SELECT CustomerId, SUM(Amount) AS Revenue
       FROM @orders
       GROUP BY CustomerId;

OUTPUT @agg
TO   "/curated/customer_revenue.csv"
USING Outputters.Csv(outputHeader: true);`;

// v3.27: heuristic U-SQL → PySpark translator. Handles EXTRACT/OUTPUT
// patterns + SELECT/GROUP BY. NOT a full compiler — operator covers
// the 80% case; the rest must be hand-edited in the resulting cell.
//
// v3.42 (no-vaporware): GROUP BY projections are now translated into a REAL
// `.agg(F.sum(...).alias(...), …)` chain. The previous build emitted a
// `.agg(/* TODO … */)` — a snippet that never runs. When a projected column
// is neither a GROUP BY key nor a supported aggregate we REFUSE to emit and
// return an `error` the editor surfaces in a MessageBar, rather than shipping
// broken code.

// PySpark equivalents for the U-SQL aggregate functions we translate.
const USQL_AGG_FNS: Record<string, string> = { SUM: 'sum', COUNT: 'count', AVG: 'avg', MIN: 'min', MAX: 'max' };

/** Split a SELECT projection on top-level commas only (ignores commas inside FUNC(...) parens). */
function splitProjection(projection: string): string[] {
  const parts: string[] = [];
  let depth = 0, cur = '';
  for (const ch of projection) {
    if (ch === '(') { depth++; cur += ch; }
    else if (ch === ')') { depth = Math.max(0, depth - 1); cur += ch; }
    else if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map(p => p.trim()).filter(Boolean);
}

/**
 * Translate a U-SQL grouped SELECT into `src.groupBy(keys).agg(exprs)`.
 * Returns `{ code }` on success or `{ error }` when a projected column is
 * neither a group key nor a supported aggregate — the caller then refuses to
 * emit a broken snippet.
 */
function translateGroupByAgg(
  target: string, src: string, projection: string, groupCols: string[],
): { code: string } | { error: string } {
  const groupSet = new Set(groupCols.map(c => c.toLowerCase()));
  const aggExprs: string[] = [];
  for (const item of splitProjection(projection)) {
    const fn = item.match(/^(\w+)\s*\(\s*([\s\S]*?)\s*\)\s*(?:AS\s+([\w]+))?$/i);
    if (fn) {
      const name = fn[1].toUpperCase();
      const arg = fn[2].trim();
      const py = USQL_AGG_FNS[name];
      if (!py) {
        return { error: `Unsupported aggregate "${fn[1]}(...)" in the SELECT projection. Loom translates SUM, COUNT, AVG, MIN and MAX only — rewrite "${item}" as one of those (or hand-author the PySpark) and convert again.` };
      }
      const alias = fn[3] || `${py}_${arg.replace(/[^\w]/g, '') || 'all'}`;
      const col = arg === '*' ? '"*"' : `"${arg}"`;
      aggExprs.push(`F.${py}(${col}).alias("${alias}")`);
      continue;
    }
    // Plain projected column — legal only if it's one of the GROUP BY keys.
    const bare = item.replace(/\s+AS\s+[\w]+$/i, '').trim();
    if (groupSet.has(bare.toLowerCase())) continue;
    return { error: `Column "${item}" is neither a GROUP BY key nor an aggregate. In a grouped query every projected column must be aggregated or listed in GROUP BY — fix the U-SQL and convert again.` };
  }
  if (!aggExprs.length) {
    return { error: 'The grouped SELECT has no aggregate columns to translate. Add at least one SUM/COUNT/AVG/MIN/MAX(...) to the projection.' };
  }
  const keys = groupCols.map(c => `"${c}"`).join(', ');
  return { code: `${target} = ${src}.groupBy(${keys}).agg(${aggExprs.join(', ')})` };
}

function convertUsqlToPyspark(usql: string): { code: string; error: string | null } {
  const body: string[] = [];
  let needsF = false;
  const extractMatch = usql.match(/@(\w+)\s*=\s*EXTRACT\s+([\s\S]*?)FROM\s+"([^"]+)"\s+USING\s+Extractors\.(\w+)\s*\(([^)]*)\)/i);
  if (extractMatch) {
    const [, alias, cols, path, fmt, opts] = extractMatch;
    const skip = /skipFirstNRows:\s*1/i.test(opts);
    const schema = cols.split(',').map(c => c.trim().split(/\s+/)).filter(p => p.length === 2)
      .map(([n, t]) => `('${n}', '${t.toLowerCase()}')`).join(', ');
    body.push(`# EXTRACT @${alias}`);
    body.push(`${alias} = spark.read.option("header", ${skip ? 'True' : 'False'}).${fmt.toLowerCase() === 'csv' ? 'csv' : fmt.toLowerCase()}("abfss:/${path}")`);
    body.push(`# Original U-SQL schema: ${schema}`);
    body.push('');
  }
  const selectMatch = usql.match(/@(\w+)\s*=\s*SELECT\s+([\s\S]*?)\s+FROM\s+@(\w+)([\s\S]*?);/i);
  if (selectMatch) {
    const [, target, projection, src, rest] = selectMatch;
    const groupBy = rest.match(/GROUP\s+BY\s+([\w,\s]+)/i);
    body.push(`# SELECT into @${target}`);
    if (groupBy) {
      const groupCols = groupBy[1].trim().split(/\s*,\s*/).filter(Boolean);
      const res = translateGroupByAgg(target, src, projection, groupCols);
      if ('error' in res) {
        // Refuse to emit a broken snippet — surface the reason to the editor.
        return { code: '', error: res.error };
      }
      needsF = true;
      body.push(res.code);
    } else {
      body.push(`${target} = ${src}.selectExpr(${projection.split(',').map(c => '"' + c.trim() + '"').join(', ')})`);
    }
    body.push('');
  }
  const outputMatch = usql.match(/OUTPUT\s+@(\w+)\s+TO\s+"([^"]+)"\s+USING\s+Outputters\.(\w+)\s*\(([^)]*)\)/i);
  if (outputMatch) {
    const [, src, path, fmt, opts] = outputMatch;
    const header = /outputHeader:\s*true/i.test(opts);
    body.push(`# OUTPUT @${src}`);
    body.push(`${src}.write.mode("overwrite").option("header", ${header ? 'True' : 'False'}).${fmt.toLowerCase() === 'csv' ? 'csv' : fmt.toLowerCase()}("abfss:/${path}")`);
  }
  const header: string[] = [
    '# Converted from U-SQL by Loom usql-job heuristic translator.',
    '# REVIEW BEFORE RUNNING — this covers EXTRACT/SELECT/GROUP BY/OUTPUT only.',
  ];
  if (needsF) header.push('from pyspark.sql import functions as F');
  header.push('');
  if (!body.length) {
    body.push('# Translator could not parse the input.');
    body.push('# Original U-SQL preserved as a comment block:');
    usql.split(/\r?\n/).forEach(l => body.push('# ' + l));
  }
  return { code: [...header, ...body].join('\n'), error: null };
}

export function UsqlJobEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [usql, setUsql] = useState<string>(USQL_SAMPLE);
  const [pyspark, setPyspark] = useState<string>('');
  const [convertError, setConvertError] = useState<string | null>(null);

  // Run the translator; on an unsupported construct it returns an error and
  // NO code — we clear the output and show the reason rather than emitting a
  // broken snippet (no-vaporware).
  const runConvert = useCallback(() => {
    const res = convertUsqlToPyspark(usql);
    setConvertError(res.error);
    setPyspark(res.error ? '' : res.code);
  }, [usql]);

  // Ribbon — Convert to PySpark wires to the inline heuristic translator.
  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Migration', actions: [
        { label: 'Convert to PySpark', onClick: runConvert },
      ]},
    ]},
  ], [runConvert]);

  // v3.27: D-fix — ADLA was retired 2024-02-29. The previous editor
  // pretended to estimate AUs and submit jobs to a service that no
  // longer exists. This is now a deprecation surface that helps users
  // migrate to Spark via a heuristic translator.
  return (
    <ItemEditorChrome item={item} id={id} ribbon={ribbon} main={
      <div className={s.pad}>
        <MessageBar intent="error">
          <MessageBarBody>
            <MessageBarTitle>Azure Data Lake Analytics has been retired</MessageBarTitle>
            ADLA reached end of life on <strong>2024-02-29</strong>. New <code>Microsoft.DataLakeAnalytics/accounts</code> resources cannot be provisioned in any cloud and <code>az dla</code> is deprecated. This editor is preserved as a migration surface only — there is no live submission target.
            <br /><br />
            <strong>Recommended path</strong>: convert your U-SQL to PySpark (button below) and submit through the Synapse Spark, Databricks Notebook, or Fabric Notebook editor instead.
          </MessageBarBody>
        </MessageBar>
        <Subtitle2>U-SQL source</Subtitle2>
        <textarea className={s.monaco} spellCheck={false} value={usql} onChange={(e) => setUsql(e.target.value)} aria-label="U-SQL editor" />
        <div style={{ display: 'flex', gap: tokens.spacingHorizontalS }}>
          <Button appearance="primary" icon={<ArrowSync20Regular />} onClick={runConvert}>
            Convert to PySpark
          </Button>
          <Caption1 style={{ alignSelf: 'center' }}>Heuristic translator — covers EXTRACT / SELECT / GROUP BY / OUTPUT. Review before running.</Caption1>
        </div>
        {convertError && (
          <MessageBar intent="warning">
            <MessageBarBody>
              <MessageBarTitle>Cannot fully translate this U-SQL</MessageBarTitle>
              {convertError}
            </MessageBarBody>
          </MessageBar>
        )}
        {pyspark && (
          <>
            <Subtitle2>PySpark (review + paste into a Notebook)</Subtitle2>
            <textarea className={s.monaco} spellCheck={false} value={pyspark} onChange={(e) => setPyspark(e.target.value)} aria-label="PySpark output" />
          </>
        )}
      </div>
    } />
  );
}
