'use client';

import { clientFetch } from '@/lib/client-fetch';
import { dedicatedOptInCostNote } from '@/lib/gates/registry/azure-services';
/**
 * Spark environment editor (F18) — full lifecycle parity with the Synapse
 * Studio "Packages + configuration" surface and Fabric's Environment item,
 * built 1:1 on Azure-native backends (no Microsoft Fabric dependency).
 *
 * Tabs:
 *   Runtime          → Spark version + node family
 *   Compute          → node size, autoscale / fixed count, auto-pause —
 *                       editable for a DEDICATED pool target only (#5614)
 *   Public libraries → pip (requirements.txt) or conda (environment.yml) +
 *                       import-check modules
 *   Custom libraries → upload .whl / .jar (staged to ADLS), list + delete
 *   Spark properties → spark-defaults.conf key/value grid
 *
 * Persistent footer: publish-target choice — "Session (default)" records the
 * environment and applies it to attached sessions without reconfiguring any
 * shared pool; "Dedicated pool" (opt-in, cost-bearing) bakes it into a pool of
 * its own via ARM — + Publish with live status, Validate import (live Livy
 * session that pip-installs + imports the packages — the importability
 * receipt), and Attach (wires the env onto notebooks + Spark job definitions).
 *
 * Every control hits a real BFF route. Honest Fluent MessageBar gates surface
 * missing infra (ADLS / Spark pool / Synapse workspace) with the exact env var
 * or bicep module to fix it. No mocks, no dead buttons.
 */

import {
  Subtitle2, Caption1, Body1, Input, Dropdown, Option, Button, Badge, Textarea,
  Switch, Checkbox, Field, Radio, RadioGroup,
  MessageBar, MessageBarBody, MessageBarTitle, MessageBarActions, Spinner,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  Tab, TabList,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  ArrowUpload20Regular, Delete20Regular, Rocket20Regular, Beaker20Regular, Link20Regular,
  BranchFork20Regular, Server20Regular, PuzzlePiece20Regular, Library20Regular,
  Settings20Regular, PlugConnected20Regular, CloudArrowUp20Regular,
} from '@fluentui/react-icons';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ItemEditorChrome } from './item-editor-chrome';
import { NewItemCreateGate } from './new-item-gate';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import type { RibbonTab } from '@/lib/components/ribbon';
import { KeyValueGrid } from '@/lib/components/ui/key-value-grid';
import { EmptyState } from '@/lib/components/empty-state';
import { useSharedEditorStyles } from './shared-styles';
// UX-baseline shared components (SC-6 teaching banner + SC-9 ribbon
// command-search) — additive over the real, unchanged environment backend.
import { TeachingBanner } from '@/lib/components/shared/teaching-toast';
import { useRegisterRibbonCommands } from '@/lib/components/shared/ribbon-commands';

const useLocalStyles = makeStyles({
  tabBody: { padding: tokens.spacingVerticalXL, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, maxWidth: '880px' },
  row: { display: 'flex', gap: tokens.spacingVerticalL, flexWrap: 'wrap' },
  field: { flex: 1, minWidth: '220px', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  footer: {
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    padding: tokens.spacingVerticalL, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM,
    background: tokens.colorNeutralBackground2,
  },
  mono: { fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: tokens.fontSizeBase200, overflowWrap: 'anywhere', wordBreak: 'break-word' },
  pre: {
    width: '100%', maxWidth: '100%', maxHeight: '320px', overflow: 'auto', padding: tokens.spacingVerticalS, margin: 0,
    fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: tokens.fontSizeBase200,
    border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusMedium,
    background: tokens.colorNeutralBackground3, color: tokens.colorNeutralForeground1,
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', boxSizing: 'border-box',
    resize: 'vertical', minHeight: '120px',
  },
  tableScroll: { width: '100%', maxWidth: '100%', overflowX: 'auto' },
  sectionHead: {
    display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS,
    color: tokens.colorBrandForeground1,
  },
  sessionReqHint: { color: tokens.colorPaletteMarigoldForeground2 },
  notAppliedList: { margin: 0, paddingLeft: tokens.spacingHorizontalXL, overflowWrap: 'anywhere' },
  targetGroup: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  targetOption: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, minWidth: 0 },
  hint: { color: tokens.colorNeutralForeground3, paddingLeft: tokens.spacingHorizontalXXL },
  costHint: { color: tokens.colorPaletteMarigoldForeground2, paddingLeft: tokens.spacingHorizontalXXL },
  teachWrap: {
    paddingTop: tokens.spacingVerticalL,
    paddingLeft: tokens.spacingHorizontalL,
    paddingRight: tokens.spacingHorizontalL,
  },
});

function useStyles() {
  const shared = useSharedEditorStyles();
  const local = useLocalStyles();
  return useMemo(() => ({ ...shared, ...local }), [shared, local]);
}

function SectionHeader({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  const styles = useStyles();
  return (
    <div className={styles.sectionHead}>
      {icon}
      <Subtitle2>{children}</Subtitle2>
    </div>
  );
}

const NODE_SIZES = ['Small', 'Medium', 'Large', 'XLarge', 'XXLarge'] as const;
const SPARK_VERSIONS = [
  { v: '3.5', label: '3.5 (GA — recommended)' },
  { v: '3.4', label: '3.4 (deprecated — EOS 2026-03)' },
];

interface CustomLib { name: string; path: string; containerName?: string; type?: string; size?: number; uploadedAt?: string }
type PublishTarget = 'session' | 'dedicated';
interface AttachCandidate { id: string; itemType: string; displayName: string; attached: boolean }

function ErrBar({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <MessageBar intent="error">
      <MessageBarBody><MessageBarTitle>Operation failed</MessageBarTitle>{error}</MessageBarBody>
    </MessageBar>
  );
}

export function SparkEnvironmentEditor({ item, id }: { item: FabricItemType; id: string }) {
  const styles = useStyles();

  // --- loaded server state (source of truth for server-managed fields) ---
  const loadedRef = useRef<Record<string, any>>({});
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // --- editable fields ---
  const [tab, setTab] = useState('runtime');
  const [sparkVersion, setSparkVersion] = useState('3.5');
  const [nodeSizeFamily, setNodeSizeFamily] = useState('MemoryOptimized');
  const [nodeSize, setNodeSize] = useState('Small');
  const [autoscaleEnabled, setAutoscaleEnabled] = useState(true);
  const [nodeCount, setNodeCount] = useState(3);
  const [minNodeCount, setMinNodeCount] = useState(3);
  const [maxNodeCount, setMaxNodeCount] = useState(10);
  const [autoPauseEnabled, setAutoPauseEnabled] = useState(true);
  const [autoPauseDelay, setAutoPauseDelay] = useState(15);
  const [requirementsType, setRequirementsType] = useState<'pip' | 'conda'>('pip');
  const [requirementsContent, setRequirementsContent] = useState('');
  const [importChecksText, setImportChecksText] = useState('');
  const [sparkPropsJson, setSparkPropsJson] = useState('{}');

  // --- server-managed display state ---
  const [customLibraries, setCustomLibraries] = useState<CustomLib[]>([]);
  const [publishedToPool, setPublishedToPool] = useState<string | null>(null);
  const [publishedAt, setPublishedAt] = useState<string | null>(null);
  const [publishStatus, setPublishStatus] = useState<string | null>(null);
  const [publishedTarget, setPublishedTarget] = useState<PublishTarget | null>(null);
  // #5614 — what the last session-level publish could NOT apply (wheels,
  // requirements.txt / environment.yml). Shown as a warning, never as success.
  const [notAppliedAtSession, setNotAppliedAtSession] = useState<string[]>([]);

  // --- publish target (#5614): session-level by default, dedicated on opt-in ---
  const [target, setTarget] = useState<PublishTarget>('session');
  const [applyCompute, setApplyCompute] = useState(true);

  // --- ui flags ---
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  // --- validate run ---
  const [validateBusy, setValidateBusy] = useState(false);
  const [validateStatus, setValidateStatus] = useState<string | null>(null);
  const [validateOutput, setValidateOutput] = useState<string | null>(null);
  const [validateImportable, setValidateImportable] = useState<boolean | undefined>(undefined);

  // --- attach ---
  const [candidates, setCandidates] = useState<AttachCandidate[] | null>(null);

  const markDirty = () => setDirty(true);

  const applyState = useCallback((s: Record<string, any>) => {
    loadedRef.current = s || {};
    setSparkVersion(s.sparkVersion || '3.5');
    setNodeSizeFamily(s.nodeSizeFamily || 'MemoryOptimized');
    setNodeSize(s.nodeSize || 'Small');
    setAutoscaleEnabled(s.autoscaleEnabled !== false);
    setNodeCount(Number(s.nodeCount) || 3);
    setMinNodeCount(Number(s.minNodeCount) || 3);
    setMaxNodeCount(Number(s.maxNodeCount) || 10);
    setAutoPauseEnabled(s.autoPauseEnabled !== false);
    setAutoPauseDelay(Number(s.autoPauseDelay) || 15);
    setRequirementsType(s.requirementsType === 'conda' ? 'conda' : 'pip');
    setRequirementsContent(s.requirementsContent || '');
    setImportChecksText(Array.isArray(s.importChecks) ? s.importChecks.join('\n') : '');
    setSparkPropsJson(JSON.stringify(s.sparkProperties || {}, null, 0));
    setCustomLibraries(Array.isArray(s.customLibraries) ? s.customLibraries : []);
    setPublishedToPool(s.publishedToPool || null);
    setPublishedAt(s.publishedAt || null);
    setPublishStatus(s.publishStatus || null);
    const pt: PublishTarget | null = s.publishTarget === 'dedicated' ? 'dedicated' : s.publishTarget === 'session' ? 'session' : null;
    setPublishedTarget(pt);
    if (pt) setTarget(pt);
  }, []);

  const reload = useCallback(async () => {
    if (!id || id === 'new') return;
    setLoading(true); setLoadErr(null);
    try {
      const r = await clientFetch(`/api/items/spark-environment/${encodeURIComponent(id)}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'load failed');
      if (!dirty) applyState(j.item?.state || {});
      else { loadedRef.current = j.item?.state || {}; setCustomLibraries(Array.isArray(j.item?.state?.customLibraries) ? j.item.state.customLibraries : []); }
    } catch (e: any) { setLoadErr(e?.message || String(e)); }
    finally { setLoading(false); }
  }, [id, dirty, applyState]);

  useEffect(() => { reload(); }, [reload]);

  const buildState = useCallback(() => {
    let sparkProperties: Record<string, string> = {};
    try { sparkProperties = JSON.parse(sparkPropsJson || '{}'); } catch { sparkProperties = {}; }
    const importChecks = importChecksText.split('\n').map((l) => l.trim()).filter(Boolean);
    return {
      ...loadedRef.current, // preserve server-managed fields (customLibraries, publish*, attach*, validateRuns)
      sparkVersion, nodeSizeFamily, nodeSize,
      autoscaleEnabled, nodeCount, minNodeCount, maxNodeCount,
      autoPauseEnabled, autoPauseDelay,
      requirementsType, requirementsContent,
      importChecks,
      sparkProperties,
    };
  }, [sparkPropsJson, importChecksText, sparkVersion, nodeSizeFamily, nodeSize, autoscaleEnabled,
      nodeCount, minNodeCount, maxNodeCount, autoPauseEnabled, autoPauseDelay,
      requirementsType, requirementsContent]);

  const save = useCallback(async (): Promise<boolean> => {
    setBusy(true); setErr(null); setMsg('Saving…');
    try {
      const r = await clientFetch(`/api/items/spark-environment/${encodeURIComponent(id)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: buildState() }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'save failed');
      loadedRef.current = j.item?.state || loadedRef.current;
      setDirty(false);
      setMsg(`Saved at ${new Date().toLocaleTimeString()}`);
      return true;
    } catch (e: any) { setErr(e?.message || String(e)); setMsg(null); return false; }
    finally { setBusy(false); }
  }, [id, buildState]);

  // Ctrl+S → Save
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (id !== 'new' && dirty && !busy) save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [id, dirty, busy, save]);

  // --- custom library upload / delete ---
  const onPickFile = () => fileRef.current?.click();
  const onFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploading(true); setErr(null); setMsg(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('type', file.name.toLowerCase().endsWith('.jar') ? 'jar' : 'whl');
      const r = await clientFetch(`/api/spark-environment/${encodeURIComponent(id)}/libraries`, { method: 'POST', body: fd });
      const j = await r.json();
      if (!j.ok) { setErr(j.hint ? `${j.error} — ${j.hint}` : (j.error || 'upload failed')); return; }
      setCustomLibraries(j.customLibraries || []);
      setMsg(`Uploaded ${j.library?.name}`);
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setUploading(false); }
  };
  const deleteLib = async (name: string) => {
    setUploading(true); setErr(null);
    try {
      const r = await clientFetch(`/api/spark-environment/${encodeURIComponent(id)}/libraries?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
      const j = await r.json();
      if (!j.ok) { setErr(j.error || 'delete failed'); return; }
      setCustomLibraries(j.customLibraries || []);
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setUploading(false); }
  };

  // --- publish ---
  // #5614 — session-level by default (no pool is reconfigured); a dedicated pool
  // only when the user opts in. Compute applies only to the dedicated pool.
  const publish = useCallback(async () => {
    setBusy(true); setErr(null); setMsg(null); setNotAppliedAtSession([]);
    try {
      if (dirty) { const ok = await save(); if (!ok) return; }
      const r = await clientFetch(`/api/spark-environment/${encodeURIComponent(id)}/publish`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(target === 'dedicated' ? { target, applyCompute } : { target }),
      });
      const j = await r.json();
      if (!j.ok) { setErr(j.hint ? `${j.error} — ${j.hint}` : (j.error || 'publish failed')); return; }
      setPublishedTarget(j.target === 'dedicated' ? 'dedicated' : 'session');
      setPublishedToPool(j.target === 'dedicated' ? j.poolName : null);
      setPublishedAt(j.publishedAt);
      setPublishStatus(j.publishStatus);
      const notApplied: string[] = Array.isArray(j.notAppliedAtSessionLevel)
        ? j.notAppliedAtSessionLevel.filter((x: unknown): x is string => typeof x === 'string')
        : [];
      setNotAppliedAtSession(j.target === 'dedicated' ? [] : notApplied);
      const slp = j.sessionLevelPackagesEnabledWrite?.pool
        ? ` Session-level packages were enabled on pool "${j.sessionLevelPackagesEnabledWrite.pool}".`
        : '';
      // A session publish that skipped packages is NOT a plain success — the
      // warning bar in the footer carries it instead of the green message.
      setMsg(j.target === 'dedicated'
        ? (j.hint || `Published to dedicated pool "${j.poolName}" (${j.provisioningState}).`)
        : (notApplied.length ? null : `${j.hint || 'Published at session level.'}${slp}`));
      // The publish receipt lives in server-owned state.provisioning — re-read
      // it so the next Save round-trips the CURRENT receipt, not a stale one.
      await reload();
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  }, [target, applyCompute, dirty, id, save, reload]);

  // --- validate import (live Livy session, polled) ---
  // Runs on the environment's dedicated pool once it has one; otherwise on the
  // platform's default pool (the server resolves it). Never reconfigures a pool.
  const validatePool = target === 'dedicated' && publishedTarget === 'dedicated' ? publishedToPool : null;
  const validate = useCallback(async () => {
    setValidateBusy(true); setErr(null); setValidateOutput(null); setValidateImportable(undefined);
    setValidateStatus('starting session…');
    try {
      if (dirty) { const ok = await save(); if (!ok) { setValidateBusy(false); return; } }
      const r = await clientFetch(`/api/spark-environment/${encodeURIComponent(id)}/validate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validatePool ? { poolName: validatePool } : {}),
      });
      const j = await r.json();
      if (!j.ok) { setErr(j.error || 'validate failed'); setValidateBusy(false); setValidateStatus(null); return; }
      let runId: string = j.runId;
      const deadline = Date.now() + 5 * 60_000; // 5 min cap (Spark cold start)
      // poll
      // eslint-disable-next-line no-constant-condition
      while (Date.now() < deadline) {
        await new Promise((res) => setTimeout(res, 4000));
        const pr = await clientFetch(`/api/spark-environment/${encodeURIComponent(id)}/validate?runId=${encodeURIComponent(runId)}`);
        const pj = await pr.json();
        if (!pj.ok) { setErr(pj.error || 'poll failed'); break; }
        if (pj.runId) runId = pj.runId;
        setValidateStatus(pj.status || pj.phase || 'running');
        if (pj.status === 'available' || pj.output) {
          if (pj.output?.status === 'ok') {
            setValidateOutput(pj.output.textPlain || '(no output)');
            setValidateImportable(pj.importable);
          } else if (pj.output?.status === 'error') {
            setValidateOutput(`${pj.output.ename || 'error'}: ${pj.output.evalue || ''}\n${(pj.output.traceback || []).join('')}`);
            setValidateImportable(false);
          }
          break;
        }
      }
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setValidateBusy(false); setValidateStatus(null); }
  }, [validatePool, dirty, id, save]);

  // --- attach ---
  const loadCandidates = useCallback(async () => {
    setErr(null);
    try {
      const r = await clientFetch(`/api/spark-environment/${encodeURIComponent(id)}/attach`);
      const j = await r.json();
      if (!j.ok) { setErr(j.error || 'load candidates failed'); return; }
      setCandidates(j.candidates || []);
    } catch (e: any) { setErr(e?.message || String(e)); }
  }, [id]);

  const toggleAttach = async (c: AttachCandidate) => {
    setBusy(true); setErr(null);
    try {
      const r = await clientFetch(`/api/spark-environment/${encodeURIComponent(id)}/attach`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetType: c.itemType, targetId: c.id, attach: !c.attached }),
      });
      const j = await r.json();
      if (!j.ok) { setErr(j.error || 'attach failed'); return; }
      await loadCandidates();
      setMsg(`${!c.attached ? 'Attached to' : 'Detached from'} ${c.displayName}`);
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Environment', actions: [
        { label: dirty ? 'Save' : 'Saved', onClick: (dirty && !busy) ? save : undefined, disabled: !dirty || busy },
      ]},
      { label: 'Publish', actions: [
        { label: busy ? 'Publishing…' : 'Publish', onClick: !busy ? publish : undefined, disabled: busy, title: target === 'dedicated' ? 'Bake the environment into its own dedicated Spark pool' : 'Publish at session level (no shared pool is reconfigured)' },
        { label: 'Validate import', onClick: !validateBusy ? validate : undefined, disabled: validateBusy },
      ]},
    ]},
  ], [dirty, busy, target, validateBusy, save, publish, validate]);

  // SC-9 — publish the ribbon actions (Save, Publish, Validate import) to the
  // shared command registry so the in-ribbon Ctrl+Q / Alt+Q CommandSearch can
  // run them. Called unconditionally (before the `new` early return) so hook
  // order is stable.
  useRegisterRibbonCommands(ribbon, 'spark-environment');

  if (id === 'new') {
    return (
      <NewItemCreateGate item={item} createLabel="Create Spark environment"
        intro="A Spark environment bundles the runtime version, compute config, public libraries (pip/conda), custom libraries (.whl/.jar), and Spark properties. Create it, then configure and Publish to bake the spec into a Synapse Spark pool — no Microsoft Fabric capacity required." />
    );
  }

  const num = (v: number) => (Number.isFinite(v) ? String(v) : '');

  return (
    <ItemEditorChrome item={item} id={id} ribbon={ribbon} dirty={dirty} commandSearch main={
      <>
        {/* SC-6 — teaching banner explaining the Spark-environment concept,
            keyed per surface with a persistent dismiss. */}
        <div className={styles.teachWrap}>
          <TeachingBanner
            surfaceKey="spark-environment-teach"
            title="Bundle your Spark runtime, libraries & config"
            message="A Spark environment captures the runtime version, compute sizing, public libraries (pip / conda), custom libraries (.whl / .jar), and Spark properties. Publish applies it at session level by default — attached notebooks and job definitions pick it up when their next Spark session starts, and no shared pool is changed — or, on opt-in, bakes it into a dedicated pool of its own. Azure-native; no Fabric capacity required."
            learnMoreHref="https://learn.microsoft.com/azure/synapse-analytics/spark/apache-spark-azure-create-spark-configuration"
          />
        </div>
        <div className={styles.tabBar}>
          <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as string)}>
            <Tab value="runtime">Runtime</Tab>
            <Tab value="compute">Compute</Tab>
            <Tab value="public-libs">Public libraries</Tab>
            <Tab value="custom-libs">Custom libraries</Tab>
            <Tab value="spark-props">Spark properties</Tab>
          </TabList>
        </div>

        <div className={styles.tabBody}>
          <ErrBar error={err || loadErr} />
          {loading && <Spinner size="small" label="Loading environment…" labelPosition="after" />}

          {tab === 'runtime' && (
            <>
              <SectionHeader icon={<BranchFork20Regular />}>Runtime</SectionHeader>
              <div className={styles.row}>
                <div className={styles.field}>
                  <Caption1>Spark runtime version</Caption1>
                  <Dropdown value={SPARK_VERSIONS.find((x) => x.v === sparkVersion)?.label || sparkVersion}
                    selectedOptions={[sparkVersion]}
                    onOptionSelect={(_, d) => { setSparkVersion(d.optionValue || '3.5'); markDirty(); }}>
                    {SPARK_VERSIONS.map((x) => <Option key={x.v} value={x.v}>{x.label}</Option>)}
                  </Dropdown>
                </div>
                <div className={styles.field}>
                  <Caption1>Node family</Caption1>
                  <Dropdown value={nodeSizeFamily} selectedOptions={[nodeSizeFamily]}
                    onOptionSelect={(_, d) => { setNodeSizeFamily(d.optionValue || 'MemoryOptimized'); markDirty(); }}>
                    <Option value="MemoryOptimized">MemoryOptimized</Option>
                    <Option value="HardwareAcceleratedGPU">HardwareAcceleratedGPU</Option>
                  </Dropdown>
                </div>
              </div>
              {sparkVersion === '3.4' && (
                <MessageBar intent="warning">
                  <MessageBarBody><MessageBarTitle>Deprecated runtime</MessageBarTitle>
                    Spark 3.4 reaches end of support 2026-03. Upgrade to 3.5 (GA) for new environments.
                  </MessageBarBody>
                </MessageBar>
              )}
            </>
          )}

          {tab === 'compute' && (
            <>
              <SectionHeader icon={<Server20Regular />}>Compute</SectionHeader>
              {target !== 'dedicated' ? (
                <MessageBar intent="info">
                  <MessageBarBody>
                    <MessageBarTitle>Compute applies to a dedicated pool only</MessageBarTitle>
                    This environment publishes at session level, so it runs on the workspace&apos;s shared Spark pool
                    with each notebook&apos;s own session sizing — the shared pool&apos;s nodes are never changed.
                    Choose <strong>Dedicated pool</strong> under Publish to size a pool of its own.
                  </MessageBarBody>
                  <MessageBarActions>
                    <Button size="small" onClick={() => setTarget('dedicated')}>Use a dedicated pool</Button>
                  </MessageBarActions>
                </MessageBar>
              ) : (
              <>
              <div className={styles.row}>
                <div className={styles.field}>
                  <Caption1>Node size</Caption1>
                  <Dropdown value={nodeSize} selectedOptions={[nodeSize]}
                    onOptionSelect={(_, d) => { setNodeSize(d.optionValue || 'Small'); markDirty(); }}>
                    {NODE_SIZES.map((n) => <Option key={n} value={n}>{n}</Option>)}
                  </Dropdown>
                </div>
              </div>
              <Switch checked={autoscaleEnabled} label="Autoscale"
                onChange={(_, d) => { setAutoscaleEnabled(!!d.checked); markDirty(); }} />
              {autoscaleEnabled ? (
                <div className={styles.row}>
                  <div className={styles.field}>
                    <Caption1>Min nodes (≥ 3)</Caption1>
                    <Input type="number" value={num(minNodeCount)}
                      onChange={(_, d) => { setMinNodeCount(Math.max(3, Number(d.value) || 3)); markDirty(); }} />
                  </div>
                  <div className={styles.field}>
                    <Caption1>Max nodes</Caption1>
                    <Input type="number" value={num(maxNodeCount)}
                      onChange={(_, d) => { setMaxNodeCount(Number(d.value) || 10); markDirty(); }} />
                  </div>
                </div>
              ) : (
                <div className={styles.row}>
                  <div className={styles.field}>
                    <Caption1>Node count (≥ 3)</Caption1>
                    <Input type="number" value={num(nodeCount)}
                      onChange={(_, d) => { setNodeCount(Math.max(3, Number(d.value) || 3)); markDirty(); }} />
                  </div>
                </div>
              )}
              <Switch checked={autoPauseEnabled} label="Auto-pause when idle"
                onChange={(_, d) => { setAutoPauseEnabled(!!d.checked); markDirty(); }} />
              {autoPauseEnabled && (
                <div className={styles.row}>
                  <div className={styles.field}>
                    <Caption1>Idle minutes before pause (≥ 5)</Caption1>
                    <Input type="number" value={num(autoPauseDelay)}
                      onChange={(_, d) => { setAutoPauseDelay(Math.max(5, Number(d.value) || 5)); markDirty(); }} />
                  </div>
                </div>
              )}
              <Caption1 className={styles.hint}>
                Session-level packages (%pip / %conda) are always enabled on the dedicated pool.
              </Caption1>
              </>
              )}
            </>
          )}

          {tab === 'public-libs' && (
            <>
              <SectionHeader icon={<PuzzlePiece20Regular />}>Public libraries</SectionHeader>
              <div className={styles.row}>
                <div className={styles.field}>
                  <Caption1>Format</Caption1>
                  <Dropdown value={requirementsType === 'conda' ? 'conda (environment.yml)' : 'pip (requirements.txt)'}
                    selectedOptions={[requirementsType]}
                    onOptionSelect={(_, d) => { setRequirementsType((d.optionValue as 'pip' | 'conda') || 'pip'); markDirty(); }}>
                    <Option value="pip">pip (requirements.txt)</Option>
                    <Option value="conda">conda (environment.yml)</Option>
                  </Dropdown>
                </div>
              </div>
              {target === 'session' && (
                <Caption1 className={styles.sessionReqHint}>
                  Requirements are not applied at session level. Choose Dedicated pool, or run %pip install in the session.
                </Caption1>
              )}
              <Caption1>{requirementsType === 'conda'
                ? 'Conda environment.yml — packages resolved from conda-forge at session start.'
                : 'requirements.txt — one PyPI spec per line (e.g. pandas==2.2.2).'}</Caption1>
              <Textarea value={requirementsContent} rows={9}
                onChange={(_, d) => { setRequirementsContent(d.value); markDirty(); }}
                placeholder={requirementsType === 'conda'
                  ? 'name: loom-env\nchannels:\n  - conda-forge\ndependencies:\n  - scikit-learn=1.4.2'
                  : 'pandas==2.2.2\nscikit-learn==1.4.2\nmlflow==2.13.0'} />
              <Caption1>Import-check modules (optional, one per line) — used by Validate import.
                Defaults to the package names above.</Caption1>
              <Textarea value={importChecksText} rows={3}
                onChange={(_, d) => { setImportChecksText(d.value); markDirty(); }}
                placeholder={'pandas\nsklearn\nmlflow'} />
              <MessageBar intent="info">
                <MessageBarBody>
                  In Managed-VNet / IL5 workspaces with data-exfiltration prevention, public PyPI / conda
                  feeds are blocked. Upload pre-pinned <code>.whl</code> files on the Custom libraries tab
                  instead, or provision Managed Private Endpoints to an approved mirror.
                </MessageBarBody>
              </MessageBar>
            </>
          )}

          {tab === 'custom-libs' && (
            <>
              <SectionHeader icon={<Library20Regular />}>Custom libraries</SectionHeader>
              <Caption1>Upload <code>.whl</code> or <code>.jar</code> files. They are staged to the
                ADLS <code>landing</code> container and published with the environment (a .jar applies per session; a .whl needs a dedicated pool or %pip).</Caption1>
              <input ref={fileRef} type="file" accept=".whl,.jar" style={{ display: 'none' }} onChange={onFileChange} />
              <div className={styles.toolbar}>
                <Button appearance="primary" icon={<ArrowUpload20Regular />} onClick={onPickFile} disabled={uploading}>
                  Upload .whl / .jar
                </Button>
                {uploading && <Spinner size="tiny" />}
              </div>
              {customLibraries.length === 0 ? (
                <EmptyState
                  icon={<Library20Regular />}
                  title="No custom libraries yet"
                  body="Upload a .whl or .jar to stage it to the ADLS landing container; it is published with the environment."
                  primaryAction={{ label: 'Upload .whl / .jar', onClick: onPickFile }}
                />
              ) : (
                <div className={styles.tableScroll}>
                <Table size="small" aria-label="Custom libraries">
                  <TableHeader>
                    <TableRow>
                      <TableHeaderCell>Name</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell>Path</TableHeaderCell>
                      <TableHeaderCell>Size</TableHeaderCell>
                      <TableHeaderCell></TableHeaderCell>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {customLibraries.map((l) => (
                      <TableRow key={l.name}>
                        <TableCell>{l.name}</TableCell>
                        <TableCell><Badge appearance="outline">{l.type || 'whl'}</Badge></TableCell>
                        <TableCell className={styles.mono}>{l.containerName || 'landing'}/{l.path}</TableCell>
                        <TableCell>{typeof l.size === 'number' ? `${(l.size / 1024).toFixed(0)} KB` : '—'}</TableCell>
                        <TableCell>
                          <Button appearance="subtle" icon={<Delete20Regular />} aria-label={`Delete ${l.name}`}
                            disabled={uploading} onClick={() => deleteLib(l.name)} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                </div>
              )}
            </>
          )}

          {tab === 'spark-props' && (
            <>
              <SectionHeader icon={<Settings20Regular />}>Spark properties</SectionHeader>
              <Caption1>Key/value pairs written to <code>spark-defaults.conf</code> applied to attached sessions on publish (or baked into the dedicated pool).</Caption1>
              <KeyValueGrid value={sparkPropsJson} onChange={(v) => { setSparkPropsJson(v); markDirty(); }}
                keyLabel="Property" valueLabel="Value"
                keyPlaceholder="spark.sql.shuffle.partitions" valuePlaceholder="200" addLabel="Add property" />
            </>
          )}

          {msg && <MessageBar intent="success"><MessageBarBody>{msg}</MessageBarBody></MessageBar>}
        </div>

        {/* ---- Publish / Validate / Attach footer ---- */}
        <div className={styles.footer}>
          <SectionHeader icon={<CloudArrowUp20Regular />}>Publish</SectionHeader>
          <Field label="Publish target">
            <RadioGroup value={target} onChange={(_, d) => setTarget(d.value === 'dedicated' ? 'dedicated' : 'session')}
              className={styles.targetGroup} aria-label="Publish target">
              <div className={styles.targetOption}>
                <Radio value="session" label="Session (default)" />
                <Caption1 className={styles.hint}>
                  Attached notebooks and Spark job definitions apply this environment&apos;s Spark properties and
                  JARs when their next session starts. No shared pool is reconfigured. Loom does not install
                  Python packages at session level — run %pip install in your own session, or choose
                  Dedicated pool.
                </Caption1>
              </div>
              <div className={styles.targetOption}>
                <Radio value="dedicated" label="Dedicated pool" />
                <Caption1 className={styles.hint}>
                  Creates a Synapse Spark pool of its own for this environment, with its libraries, Spark
                  properties and compute baked in. Attached notebooks default to it.
                </Caption1>
                {/* #5614 — the bill comes from the gate registry's opt-in entry (one string, no drift). */}
                <Caption1 className={styles.costHint}>{dedicatedOptInCostNote('opt-in-dedicated-spark-pool')}</Caption1>
              </div>
            </RadioGroup>
          </Field>
          {target === 'dedicated' && (
            <Checkbox checked={applyCompute} label="Apply compute settings to the dedicated pool"
              onChange={(_, d) => setApplyCompute(!!d.checked)} />
          )}
          <div className={styles.toolbar}>
            <Button appearance="primary" icon={<Rocket20Regular />} onClick={publish} disabled={busy}>
              {busy ? 'Publishing…' : 'Publish'}
            </Button>
            <Button icon={<Beaker20Regular />} onClick={validate} disabled={validateBusy}>
              {validateBusy ? 'Validating…' : 'Validate import'}
            </Button>
            {dirty && <Badge appearance="outline" color="warning">unsaved</Badge>}
            {(busy || validateBusy) && <Spinner size="tiny" />}
          </div>

          {publishedTarget === 'dedicated' && publishedToPool && (
            <MessageBar intent={publishStatus === 'succeeded' ? 'success' : 'warning'}>
              <MessageBarBody>
                <MessageBarTitle>
                  {publishStatus === 'succeeded' ? 'Published' : 'Publishing (async)'}
                </MessageBarTitle>
                Dedicated pool <strong>{publishedToPool}</strong>
                {publishedAt && ` · ${new Date(publishedAt).toLocaleString()}`}
                {publishStatus !== 'succeeded' && ' · pool is installing libraries — this can take several minutes.'}
              </MessageBarBody>
            </MessageBar>
          )}
          {publishedTarget === 'session' && publishedAt && notAppliedAtSession.length > 0 && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>Published at session level — some libraries were not applied</MessageBarTitle>
                Spark properties and JARs apply when the next session starts, but Loom does not install these at
                session level:
                <ul className={styles.notAppliedList}>
                  {notAppliedAtSession.map((entry) => <li key={entry}>{entry}</li>)}
                </ul>
                Choose a dedicated pool, or run %pip install in your session.
              </MessageBarBody>
              <MessageBarActions>
                <Button size="small" onClick={() => setTarget('dedicated')}>Use a dedicated pool</Button>
              </MessageBarActions>
            </MessageBar>
          )}
          {publishedTarget === 'session' && publishedAt && notAppliedAtSession.length === 0 && (
            <MessageBar intent="success">
              <MessageBarBody>
                <MessageBarTitle>Published at session level</MessageBarTitle>
                {new Date(publishedAt).toLocaleString()} · applies to attached items when their next Spark session starts.
              </MessageBarBody>
            </MessageBar>
          )}

          {(validateStatus || validateOutput) && (
            <>
              {validateImportable !== undefined && (
                <MessageBar intent={validateImportable ? 'success' : 'error'}>
                  <MessageBarBody>
                    <MessageBarTitle>{validateImportable ? 'Packages importable' : 'Import failed'}</MessageBarTitle>
                    {validateImportable
                      ? 'Live Spark session installed and imported the libraries.'
                      : 'One or more modules failed to install/import — see output below.'}
                  </MessageBarBody>
                </MessageBar>
              )}
              {validateStatus && validateBusy && <Caption1>Live session: {validateStatus}…</Caption1>}
              {validateOutput && <pre className={styles.pre}>{validateOutput}</pre>}
            </>
          )}

          <SectionHeader icon={<PlugConnected20Regular />}>Attach to notebooks &amp; Spark job definitions</SectionHeader>
          <div className={styles.toolbar}>
            <Button icon={<Link20Regular />} onClick={loadCandidates} disabled={busy}>
              {candidates === null ? 'Load items' : 'Refresh items'}
            </Button>
            {!publishedTarget && candidates !== null && (
              <Caption1>Publish first: attached items apply the PUBLISHED environment, not unsaved drafts.</Caption1>
            )}
          </div>
          {candidates && candidates.length === 0 && (
            <EmptyState
              icon={<PlugConnected20Regular />}
              title="Nothing to attach yet"
              body="No notebooks or Spark job definitions exist in your workspaces yet. Create one, then refresh to attach this environment to it."
              primaryAction={{ label: 'Refresh items', onClick: loadCandidates, appearance: 'secondary' }}
            />
          )}
          {candidates && candidates.length > 0 && (
            <div className={styles.tableScroll}>
            <Table size="small" aria-label="Attach candidates">
              <TableHeader>
                <TableRow>
                  <TableHeaderCell>Item</TableHeaderCell>
                  <TableHeaderCell>Type</TableHeaderCell>
                  <TableHeaderCell>Attached</TableHeaderCell>
                  <TableHeaderCell></TableHeaderCell>
                </TableRow>
              </TableHeader>
              <TableBody>
                {candidates.map((c) => (
                  <TableRow key={`${c.itemType}:${c.id}`}>
                    <TableCell>{c.displayName}</TableCell>
                    <TableCell><Badge appearance="outline">{c.itemType}</Badge></TableCell>
                    <TableCell>
                      <Badge appearance="outline" color={c.attached ? 'success' : 'informative'}>
                        {c.attached ? 'attached' : 'no'}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Button size="small" appearance={c.attached ? 'subtle' : 'secondary'}
                        disabled={busy} onClick={() => toggleAttach(c)}>
                        {c.attached ? 'Detach' : 'Attach'}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            </div>
          )}
        </div>
      </>
    } />
  );
}
