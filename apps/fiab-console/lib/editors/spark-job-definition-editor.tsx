'use client';

import { clientFetch } from '@/lib/client-fetch';
/**
 * Spark Job Definition (SJD) editor — Fabric-parity surface over Azure
 * Synapse Spark (Livy batches). Replaces the thin form that previously lived
 * in `phase2-misc-editors.tsx`.
 *
 * Anatomy mirrors Fabric's SJD item editor (docs/fiab/parity/spark-job-definition.md):
 *
 *   Ribbon (Home): Run · Cancel active run · Refresh runs · Save
 *   Tabs:
 *     • Definition    — Language, Main definition file (upload OR abfss://),
 *                       Main class (Scala/Java), Reference files (.py/.jar/.files),
 *                       Command-line arguments, Spark pool, Environment.
 *     • Spark Compute — driver/executor memory + cores, executor count, and the
 *                       per-job Spark conf key/value grid.
 *     • Optimization  — retry policy (count + interval) with an idempotency note.
 *     • Runs          — live runs-history grid; per-run Cancel + driver-log viewer.
 *
 * Every control hits a real backend:
 *   - Save / load spec   → Cosmos via /api/items/spark-job-definition/[id]
 *   - File upload        → ADLS Gen2 via /api/items/spark-job-definition/[id]/files
 *   - Submit batch       → Synapse Livy via .../submit
 *   - Runs list          → Synapse Livy via .../runs
 *   - Run detail + logs  → Synapse Livy via .../runs/[runId]
 *   - Cancel run         → Synapse Livy via .../runs/[runId]/cancel
 *
 * No mock data. Errors surface verbatim in a MessageBar. Works against
 * Azure-native Synapse with LOOM_DEFAULT_FABRIC_WORKSPACE unset — no Fabric.
 */

import {
  Subtitle2, Caption1, Body1Strong, Input, Dropdown, Option, Button, Badge, Textarea,
  MessageBar, MessageBarBody, MessageBarTitle, Spinner, SkeletonItem, Switch, Tooltip,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  Tab, TabList, Accordion, AccordionHeader, AccordionItem, AccordionPanel,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  ArrowUpload16Regular, Dismiss16Regular,
  DocumentText20Regular, Server20Regular, Rocket20Regular, History20Regular,
  DocumentMultiple20Regular, FolderSearch20Regular,
} from '@fluentui/react-icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ItemEditorChrome } from './item-editor-chrome';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import type { RibbonTab } from '@/lib/components/ribbon';
import { KeyValueGrid } from '@/lib/components/ui/key-value-grid';
import { EmptyState } from '@/lib/components/empty-state';
import { useSharedEditorStyles } from './shared-styles';
// UX-baseline shared components (SC-6 teaching banner + SC-9 ribbon
// command-search) — additive over the real, unchanged Livy batch backend.
import { TeachingBanner } from '@/lib/components/shared/teaching-toast';
import { useRegisterRibbonCommands } from '@/lib/components/shared/ribbon-commands';
// #2625 — the LU-8 lineage-harvest receipt the run route has always returned,
// finally rendered, with the inline Fix-it that resolves it.
import { LineageHarvestBar } from '@/lib/components/lineage/lineage-harvest-bar';
import type { LineageHarvestReceipt } from '@/lib/components/lineage/harvest-receipt';
import { SparkLineageFixitDialog } from '@/lib/components/lineage/spark-lineage-fixit-dialog';
import { AdlsPathPicker, AdlsBrowseDialog } from '@/lib/components/storage/adls-path-picker';

const useLocalStyles = makeStyles({
  tabBody: { padding: tokens.spacingVerticalXL, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, maxWidth: '900px' },
  sectionHeader: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, color: tokens.colorBrandForeground1 },
  skeletonStack: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, marginTop: tokens.spacingVerticalS },
  row: { display: 'flex', gap: tokens.spacingHorizontalM, flexWrap: 'wrap' },
  field: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  fileRow: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'flex-end', flexWrap: 'wrap' },
  refList: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS },
  refItem: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center' },
  refUri: {
    flex: 1, minWidth: 0, fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: tokens.fontSizeBase200,
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`, borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground3,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  toolbar: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', flexWrap: 'wrap', marginTop: tokens.spacingVerticalS },
  resultBox: { marginTop: tokens.spacingVerticalS, borderTop: `1px solid ${tokens.colorNeutralStroke2}`, paddingTop: tokens.spacingVerticalM, minWidth: 0 },
  tableScroll: { overflowX: 'auto', maxWidth: '100%' },
  mono: { fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: tokens.fontSizeBase200, overflowWrap: 'anywhere', wordBreak: 'break-word' },
  logPre: {
    margin: 0, minHeight: '120px', maxHeight: '320px', overflow: 'auto', resize: 'vertical', boxSizing: 'border-box',
    padding: tokens.spacingVerticalS,
    fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: tokens.fontSizeBase200, lineHeight: tokens.lineHeightBase200,
    backgroundColor: tokens.colorNeutralBackground3, color: tokens.colorNeutralForeground1,
    borderRadius: tokens.borderRadiusMedium, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
  },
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

// ---- types -----------------------------------------------------------------

type SparkLanguage = 'PySpark' | 'Spark' | 'SparkR';

interface SparkBatchRun {
  id: number;
  name?: string;
  state?: string;
  result?: string;
  submittedAt?: string;
  appId?: string | null;
}

interface PoolDTO { name: string; properties?: { sparkVersion?: string; nodeSize?: string } }
interface ItemLite { id: string; displayName: string }
interface ItemDTO { id: string; workspaceId: string; displayName: string; state?: Record<string, any> }

/**
 * The COMPLETENESS ENVELOPE the runs routes return alongside `sessions`
 * (`lib/azure/livy-batch-paging.ts`). #3731 — this grid used to keep `sessions`
 * and drop the rest, which converts a walk that DISCLOSED it was cut short back
 * into a silent wrong answer: a pool past the page ceiling returns the newest
 * rows it could REACH, not the newest rows that exist.
 */
interface RunsWindow {
  /** Non-null when a ceiling cut the walk short — the window is INCOMPLETE. */
  truncatedBy?: 'pages' | 'time' | null;
  /** Distinct rows the walk actually looked at. */
  scanned?: number;
  /** The batch count the walk can stand behind. */
  total?: number;
}

const LANGUAGES: { value: SparkLanguage; label: string; accept: string }[] = [
  { value: 'PySpark', label: 'PySpark (Python)', accept: '.py' },
  { value: 'Spark',   label: 'Spark (Scala/Java)', accept: '.jar' },
  { value: 'SparkR',  label: 'SparkR (R)', accept: '.r,.R' },
];

const ACTIVE_STATES = new Set(['starting', 'running', 'busy', 'not_started', 'recovering']);

// ---- helpers ---------------------------------------------------------------

function ErrBar({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <MessageBar intent="error">
      <MessageBarBody>
        <MessageBarTitle>Operation failed</MessageBarTitle>
        {error}
      </MessageBarBody>
    </MessageBar>
  );
}

/**
 * #3731 — SURFACE THE INCOMPLETE WINDOW. `walkRecentBatches` is
 * "correct OR disclosed-incomplete", and the disclosure IS the mechanism: past
 * `LIVY_MAX_WALK_PAGES` (10 x 20 = 200 rows) it returns the newest rows it could
 * REACH, which on a 1000-batch pool are not the newest rows that exist. A grid
 * that renders `sessions` and drops `truncatedBy` turns that into a silent wrong
 * answer — the `no-vaporware.md` failure mode, relocated one layer up.
 *
 * Renders NOTHING when the window is complete, so a healthy pool gains no noise.
 * Deliberately does not say "there ARE older runs" — the walk did not establish
 * that either (deploy-integrity R7); it says the list was cut short and absence
 * below is therefore not evidence of absence.
 */
function RunsWindowBar({ window: w }: { window: RunsWindow | null }) {
  if (!w || !w.truncatedBy) return null;
  const ceiling = w.truncatedBy === 'time' ? 'the time budget' : 'the page ceiling';
  const scanned = Number.isFinite(w.scanned) ? `${w.scanned}` : 'an unrecorded number of';
  const total = Number.isFinite(w.total) ? ` of ${w.total} the pool reported` : '';
  return (
    <MessageBar intent="warning">
      <MessageBarBody>
        <MessageBarTitle>This run list is incomplete</MessageBarTitle>
        {`The pool's run history was cut short by ${ceiling} after ${scanned} run(s)${total}, `}
        {'so these are the most recent runs this window could reach — not necessarily the most '}
        {'recent that exist. A run missing below has not been shown to be absent.'}
      </MessageBarBody>
    </MessageBar>
  );
}

function RunsSkeleton({ rows = 4 }: { rows?: number }) {
  const styles = useStyles();
  return (
    <div className={styles.skeletonStack} aria-hidden>
      {Array.from({ length: rows }).map((_, i) => (
        <SkeletonItem key={i} size={24} />
      ))}
    </div>
  );
}

function fmtTs(ts?: string | number): string {
  if (!ts) return '—';
  const d = typeof ts === 'number' ? new Date(ts) : new Date(ts);
  return Number.isNaN(d.getTime()) ? String(ts) : d.toLocaleString();
}

function usePoolList() {
  const [pools, setPools] = useState<PoolDTO[]>([]);
  const [poolErr, setPoolErr] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      try {
        const r = await clientFetch('/api/items/synapse-spark-pool/list');
        const j = await r.json();
        if (j.ok) setPools(j.pools || []);
        else setPoolErr(j.error || 'failed to list Spark pools');
      } catch (e: any) { setPoolErr(e?.message || String(e)); }
    })();
  }, []);
  return { pools, poolErr };
}

function useEnvironments() {
  const [envs, setEnvs] = useState<ItemLite[]>([]);
  useEffect(() => {
    (async () => {
      try {
        const r = await clientFetch('/api/items/environment');
        const j = await r.json();
        if (j.ok) setEnvs((j.items || []).map((i: any) => ({ id: i.id, displayName: i.displayName })));
      } catch { /* environment is optional; ignore */ }
    })();
  }, []);
  return envs;
}

function useItem(itemType: string, id: string) {
  const [item, setItem] = useState<ItemDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const reload = useCallback(async () => {
    if (!id || id === 'new') return;
    setLoading(true); setError(null);
    try {
      const r = await clientFetch(`/api/items/${itemType}/${encodeURIComponent(id)}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'load failed');
      setItem(j.item);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setLoading(false); }
  }, [itemType, id]);
  useEffect(() => { reload(); }, [reload]);
  return { item, error, loading, reload };
}

async function saveItemState(itemType: string, id: string, state: Record<string, any>): Promise<void> {
  const r = await clientFetch(`/api/items/${itemType}/${encodeURIComponent(id)}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'save failed');
}

function linesToArr(s: string): string[] {
  return s.split('\n').map((x) => x.trim()).filter(Boolean);
}

/**
 * A LIST of lake locations, browsed rather than typed (#4201).
 *
 * The three reference-file fields were newline-delimited Textareas whose
 * placeholder spelled an `abfss://` URI — a hand-typed infrastructure locator,
 * which `auto-bind-by-default.md` §5 and `loom_no_freeform_config` forbid when
 * the platform can enumerate the value. It can: `AdlsBrowseDialog` already
 * walks account → container → path against the real ADLS data plane on the
 * Console identity, and is what `AdlsPathPicker` (the single-value sibling)
 * embeds.
 *
 * The STORED SHAPE IS UNCHANGED — still newline-joined text — so `linesToArr`
 * and the submit path at :44x are untouched by this. That is deliberate: a
 * picker swap that also changes the persisted shape would make a regression in
 * either half look like a regression in the other.
 *
 * A URI already stored is never dropped, only listed and removable. Values
 * saved before this change (or by the REST API) can point at a container the
 * caller cannot browse today; blanking those on open is how a Save silently
 * erases a binding, which is the defect the picker's own header records.
 */
export function LakeUriList({
  label, hint, value, mode = 'file', onChange,
}: {
  label: string;
  hint?: string;
  /** Newline-delimited URIs — the same string the editor state holds. */
  value: string;
  mode?: 'file' | 'folder' | 'any';
  onChange: (next: string) => void;
}) {
  const s = useLocalStyles();
  const [open, setOpen] = useState(false);
  const uris = useMemo(() => linesToArr(value), [value]);

  const add = useCallback(
    (uri: string) => {
      // De-duplicated: the same file added twice becomes two `--py-files`
      // entries, which Spark accepts and then stages twice.
      if (uris.includes(uri)) { setOpen(false); return; }
      onChange([...uris, uri].join('\n'));
      setOpen(false);
    },
    [uris, onChange],
  );

  return (
    <div className={s.field}>
      <Caption1>{label}</Caption1>
      {hint && <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>{hint}</Caption1>}
      <div className={s.refList}>
        {uris.length === 0 && (
          <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>None — browse the lake to add one.</Caption1>
        )}
        {uris.map((u) => (
          <div key={u} className={s.refItem}>
            <span className={s.refUri} title={u}>{u}</span>
            <Button
              size="small"
              appearance="subtle"
              icon={<Dismiss16Regular />}
              aria-label={`Remove ${u}`}
              onClick={() => onChange(uris.filter((x) => x !== u).join('\n'))}
            />
          </div>
        ))}
      </div>
      <div>
        <Button size="small" icon={<FolderSearch20Regular />} onClick={() => setOpen(true)}>Browse the lake…</Button>
      </div>
      <AdlsBrowseDialog
        open={open}
        mode={mode}
        initialUri={uris[uris.length - 1]}
        onClose={() => setOpen(false)}
        onPick={(loc) => add(loc.uri)}
      />
    </div>
  );
}

// ============================================================================

export function SparkJobDefinitionEditor({ item, id }: { item: FabricItemType; id: string }) {
  const styles = useStyles();
  const { pools, poolErr } = usePoolList();
  const environments = useEnvironments();
  const { item: cosmosItem, error: loadError, loading, reload } = useItem('spark-job-definition', id);

  const [tab, setTab] = useState('definition');

  // Definition
  const [language, setLanguage] = useState<SparkLanguage>('PySpark');
  const [file, setFile] = useState('');
  const [className, setClassName] = useState('');
  const [argsText, setArgsText] = useState('');
  const [refPyText, setRefPyText] = useState('');
  const [refJarText, setRefJarText] = useState('');
  const [refFilesText, setRefFilesText] = useState('');
  const [pool, setPool] = useState('');
  // Mirrors `pool` for `loadRuns`, which must read the CURRENT selection without
  // taking `pool` as a dependency — see the note at the persistedPool fallback.
  const poolRef = useRef('');
  useEffect(() => { poolRef.current = pool; }, [pool]);
  const [environmentId, setEnvironmentId] = useState('');

  // Spark compute
  const [driverMemory, setDriverMemory] = useState('');
  const [driverCores, setDriverCores] = useState('');
  const [executorMemory, setExecutorMemory] = useState('');
  const [executorCores, setExecutorCores] = useState('');
  const [numExecutors, setNumExecutors] = useState('');
  const [confText, setConfText] = useState('{}');

  // Optimization
  const [retryEnabled, setRetryEnabled] = useState(false);
  const [retryCount, setRetryCount] = useState('1');
  const [retryInterval, setRetryInterval] = useState('30');

  // Runs / status
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [runs, setRuns] = useState<SparkBatchRun[]>([]);
  // #3731 — the completeness envelope that came back WITH those rows.
  const [runsWindow, setRunsWindow] = useState<RunsWindow | null>(null);
  const [lastSubmit, setLastSubmit] = useState<any>(null);
  const [dirty, setDirty] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  // log viewer state: runId -> { loading, text, error }
  const [logs, setLogs] = useState<Record<number, { loading: boolean; text?: string; error?: string }>>({});
  // #2625 — the LU-8 harvest receipt the run-detail route returns per run.
  const [lineage, setLineage] = useState<Record<number, LineageHarvestReceipt>>({});
  const [fixitOpen, setFixitOpen] = useState(false);

  const mainFileInput = useRef<HTMLInputElement | null>(null);

  const langDef = LANGUAGES.find((l) => l.value === language) || LANGUAGES[0];

  useEffect(() => {
    const spec = (cosmosItem?.state as any)?.spec;
    if (!spec) return;
    if (dirty) return;
    setLanguage((spec.language as SparkLanguage) || 'PySpark');
    setFile(spec.file || '');
    setClassName(spec.className || '');
    setArgsText((spec.args || []).join('\n'));
    setRefPyText((spec.pyFiles || []).join('\n'));
    setRefJarText((spec.jars || []).join('\n'));
    setRefFilesText((spec.files || []).join('\n'));
    setPool(spec.pool || '');
    setEnvironmentId(spec.environmentId || '');
    setDriverMemory(spec.driverMemory || '');
    setDriverCores(spec.driverCores != null ? String(spec.driverCores) : '');
    setExecutorMemory(spec.executorMemory || '');
    setExecutorCores(spec.executorCores != null ? String(spec.executorCores) : '');
    setNumExecutors(spec.numExecutors != null ? String(spec.numExecutors) : '');
    setConfText(JSON.stringify(spec.conf || {}, null, 2));
    setRetryEnabled(!!spec.retryPolicy);
    setRetryCount(spec.retryPolicy?.retryCount != null ? String(spec.retryPolicy.retryCount) : '1');
    setRetryInterval(spec.retryPolicy?.intervalBetweenRetriesInSeconds != null
      ? String(spec.retryPolicy.intervalBetweenRetriesInSeconds) : '30');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cosmosItem]);

  const loadRuns = useCallback(async () => {
    if (id === 'new') return;
    // #3570 — A FRESHLY CREATED ITEM HAS NO POOL YET, AND THAT IS NOT A FAILURE.
    // The runs route answers 400 `spec.pool is not configured` when the persisted
    // spec carries no pool, and this callback used to funnel that straight into
    // the red "Operation failed" bar — on FIRST OPEN, before the user had touched
    // anything. `ux-baseline.md` is explicit: no error banners on a freshly
    // created item; unconfigured states are guided, never red. So the
    // unconfigured case is detected from the PERSISTED spec and skips the fetch
    // entirely: nothing to list, nothing to report, the "No runs yet" guided
    // empty state below is the correct surface. Read off `cosmosItem` rather than
    // the `pool` field state because the hydrating effect and this one race.
    // …FALLING BACK TO THE LIVE FIELD when the persisted copy has not caught up.
    // Without that fallback this skip breaks the PRIMARY FLOW on a fresh item:
    // `submit()` persists the spec and then `setTimeout(loadRuns, 1500)`, but it
    // does not `reload()`, so `cosmosItem` still carries no `spec.pool`, the
    // fetch is skipped, the just-submitted batch never appears, `anyActive`
    // stays false so the 5s auto-refresh never starts, and "Refresh runs" calls
    // this same closure and is equally dead. Only a page reload recovered it.
    //
    // `await reload()` in submit() does NOT fix this on its own: the timeout has
    // already captured THIS closure, so a refreshed `cosmosItem` never reaches
    // the call that matters. Reading the field is what actually works.
    //
    // It does not reopen the race the comment above describes. During hydration
    // BOTH are empty — persisted is not loaded and the field is not populated —
    // so the skip still fires and the first open stays guided rather than red.
    // The fallback can only be reached after the user has chosen a pool, which
    // is exactly when a fetch is correct. If the spec genuinely has no pool the
    // route's 400 `spec.pool is not configured` arm below absorbs it.
    //
    // A REF, not the `pool` state, and that is deliberate. Putting `pool` in this
    // callback's dependency array would change `loadRuns`'s identity on every
    // selection, and the effect below (`[cosmosItem, loadRuns]`) would then fire
    // a fetch on each pool change — against a route that reads the PERSISTED
    // spec, so it would answer for the OLD pool or 400. The ref reads the live
    // value without re-keying the callback, which is what this needs.
    const persistedPool = (cosmosItem?.state as any)?.spec?.pool || poolRef.current;
    if (!persistedPool) { setRuns([]); setRunsWindow(null); return; }
    try {
      const r = await clientFetch(`/api/items/spark-job-definition/${encodeURIComponent(id)}/runs?size=25`);
      const j = await r.json();
      if (j.ok) {
        setRuns(j.sessions || []);
        // #3731 — keep the envelope, not just the rows. Dropping it converts a
        // walk that DISCLOSED it was cut short into a silent wrong answer.
        setRunsWindow({ truncatedBy: j.truncatedBy ?? null, scanned: j.scanned, total: j.total });
      } else if (/spec\.pool is not configured/i.test(String(j.error || ''))) {
        // Belt-and-braces for the same #3570 state reached by any other path.
        setRuns([]); setRunsWindow(null);
      } else if (j.error) setErr(j.error);
    } catch (e: any) { setErr(e?.message || String(e)); }
  }, [id, cosmosItem]);

  useEffect(() => { if (cosmosItem) loadRuns(); }, [cosmosItem, loadRuns]);

  // Auto-refresh the runs grid while any run is still active so the user sees
  // the status transition to Succeeded/Failed without clicking Refresh.
  const anyActive = runs.some((r) => ACTIVE_STATES.has((r.state || '').toLowerCase()));
  useEffect(() => {
    if (id === 'new' || !anyActive) return;
    const t = setInterval(loadRuns, 5000);
    return () => clearInterval(t);
  }, [id, anyActive, loadRuns]);

  const numOrUndef = (s: string): number | undefined => {
    const n = Number(s);
    return s.trim() && Number.isFinite(n) ? n : undefined;
  };

  const buildSpec = (confOverride?: Record<string, string>) => {
    let conf: Record<string, string> = {};
    if (confOverride) conf = confOverride;
    else {
      try { conf = JSON.parse(confText || '{}'); }
      catch { throw new Error('Spark conf must be valid JSON'); }
    }
    if (retryEnabled) {
      const rc = Number(retryCount);
      const ri = Number(retryInterval);
      if (!Number.isInteger(rc) || (rc < 1 && rc !== -1)) {
        throw new Error('Retry count must be an integer ≥ 1 (or -1 for unlimited)');
      }
      if (!Number.isInteger(ri) || ri < 0 || ri > 86400) {
        throw new Error('Retry interval must be 0–86400 seconds');
      }
    }
    return {
      language,
      file: file.trim(),
      className: language === 'Spark' ? (className.trim() || undefined) : undefined,
      args: linesToArr(argsText),
      pyFiles: linesToArr(refPyText),
      jars: linesToArr(refJarText),
      files: linesToArr(refFilesText),
      conf,
      pool,
      environmentId: environmentId || undefined,
      driverMemory: driverMemory.trim() || undefined,
      driverCores: numOrUndef(driverCores),
      executorMemory: executorMemory.trim() || undefined,
      executorCores: numOrUndef(executorCores),
      numExecutors: numOrUndef(numExecutors),
      retryPolicy: retryEnabled
        ? { retryCount: Number(retryCount), intervalBetweenRetriesInSeconds: Number(retryInterval) }
        : undefined,
    };
  };

  const save = async () => {
    setBusy(true); setErr(null); setSaveMsg('Saving spec…');
    try {
      const spec = buildSpec();
      await saveItemState('spark-job-definition', id, { ...(cosmosItem?.state || {}), spec });
      setDirty(false);
      setSaveMsg(`Saved at ${new Date().toLocaleTimeString()}`);
      await reload();
    } catch (e: any) { setErr(e?.message || String(e)); setSaveMsg(null); }
    finally { setBusy(false); }
  };

  /** The job's CURRENT Spark conf, for the lineage Fix-it wizard's initial
   *  selection. Invalid JSON in the conf editor yields `{}` here rather than
   *  throwing — the wizard must still open (it is how you recover). */
  const currentConf: Record<string, string> = useMemo(() => {
    try {
      const parsed = JSON.parse(confText || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }, [confText]);

  /**
   * #2625 Fix-it apply: persist the picked `spark.loom.lineage.inputs/outputs`
   * onto the job spec through the SAME item PUT the Save button uses. The conf
   * is passed EXPLICITLY rather than round-tripped through `confText` state,
   * because `setConfText` has not committed yet at this point and `buildSpec`
   * would otherwise save the pre-Fix-it conf.
   *
   * Throws on failure so the dialog can surface the real error verbatim.
   */
  const applyLineageDeclaration = async (nextConf: Record<string, string>) => {
    const spec = buildSpec(nextConf);
    await saveItemState('spark-job-definition', id, { ...(cosmosItem?.state || {}), spec });
    setConfText(JSON.stringify(nextConf, null, 2));
    setDirty(false);
    setSaveMsg(`Lineage declaration saved at ${new Date().toLocaleTimeString()}`);
    await reload();
  };

  const submit = async () => {
    setBusy(true); setErr(null); setLastSubmit(null);
    try {
      const spec = buildSpec();
      // Persist before submit so /submit reads the freshest spec.
      await saveItemState('spark-job-definition', id, { ...(cosmosItem?.state || {}), spec });
      setDirty(false);
      const r = await clientFetch(`/api/items/spark-job-definition/${encodeURIComponent(id)}/submit`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'submit failed');
      setLastSubmit(j.job);
      setTab('runs');
      setTimeout(loadRuns, 1500);
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  const uploadMain = async (chosen: File) => {
    setUploading(true); setErr(null);
    try {
      const fd = new FormData();
      fd.append('kind', 'main');
      fd.append('file', chosen);
      const r = await clientFetch(`/api/items/spark-job-definition/${encodeURIComponent(id)}/files`, {
        method: 'POST', body: fd,
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'upload failed');
      setFile(j.abfssPath);
      setDirty(true);
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setUploading(false); }
  };

  const cancelRun = async (runId: number) => {
    setBusy(true); setErr(null);
    try {
      const r = await clientFetch(`/api/items/spark-job-definition/${encodeURIComponent(id)}/runs/${runId}/cancel`, {
        method: 'POST',
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'cancel failed');
      setTimeout(loadRuns, 1000);
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  /**
   * Fetch ONE run's detail: the driver-log tail AND the LU-8 lineage-harvest
   * receipt. The route has always returned both; before #2625 the editor read
   * only `job` and dropped `lineage` on the floor, so an honest remediation
   * ("this batch declared no storage input+output …") reached the browser and
   * was rendered by nothing.
   */
  const loadRunDetail = useCallback(async (runId: number) => {
    setLogs((m) => ({ ...m, [runId]: { loading: true } }));
    try {
      const r = await clientFetch(`/api/items/spark-job-definition/${encodeURIComponent(id)}/runs/${runId}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'log fetch failed');
      if (j.lineage) setLineage((m) => ({ ...m, [runId]: j.lineage as LineageHarvestReceipt }));
      const log: string[] = j.job?.log || [];
      const errInfo: any[] = j.job?.errorInfo || [];
      // Honest gate: an unattributed pool-scoped Livy batch comes back as a
      // status-only projection (see the route's redactUnattributedBatch) — say
      // WHY the log is empty instead of implying the job produced none.
      const text = j.job?.redacted
        ? String(j.job.redactedReason || 'driver log withheld — this batch was not submitted by this item')
        : [
            ...log,
            ...(errInfo.length ? ['', '--- errorInfo ---', JSON.stringify(errInfo, null, 2)] : []),
          ].join('\n') || '(no driver log lines returned yet — the job may still be starting)';
      setLogs((m) => ({ ...m, [runId]: { loading: false, text } }));
    } catch (e: any) {
      setLogs((m) => ({ ...m, [runId]: { loading: false, error: e?.message || String(e) } }));
    }
  }, [id]);

  // The newest run that has REACHED a terminal state — the only one whose
  // lineage receipt is final, and therefore the one worth surfacing at the top
  // of the Runs tab without waiting for the operator to expand a log.
  //
  // Chosen by MAX Livy batch id, not by array position: the Livy `batches`
  // listing does not document an order, and "first settled row" would silently
  // pin the bar to the OLDEST run whenever the pool returns ascending ids.
  const latestSettledRun = useMemo(() => {
    let best: SparkBatchRun | undefined;
    for (const r of runs) {
      if (ACTIVE_STATES.has((r.state || '').toLowerCase())) continue;
      if (!best || r.id > best.id) best = r;
    }
    return best;
  }, [runs]);

  // Fetch that run's detail ONCE (keyed on id+state, so a run settling triggers
  // exactly one extra call — no new polling loop on top of the 5s runs refresh).
  // Gated on the Runs tab so simply opening the editor costs nothing extra.
  const settledKey = latestSettledRun ? `${latestSettledRun.id}:${latestSettledRun.state || ''}` : '';
  const fetchedDetailFor = useRef<string>('');
  useEffect(() => {
    if (tab !== 'runs' || !settledKey || fetchedDetailFor.current === settledKey || !latestSettledRun) return;
    fetchedDetailFor.current = settledKey;
    void loadRunDetail(latestSettledRun.id);
  }, [tab, settledKey, latestSettledRun, loadRunDetail]);

  // Ctrl+S / Cmd+S → Save.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (id !== 'new' && dirty && !busy) save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, dirty, busy]);

  const canSubmit = !busy && !!file && !!pool;
  const canSave = !busy && dirty;
  const activeRun = runs.find((r) => ACTIVE_STATES.has((r.state || '').toLowerCase()));

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Run', actions: [
        { label: busy ? 'Submitting…' : 'Submit', icon: undefined, appearance: 'primary',
          onClick: canSubmit ? submit : undefined, disabled: !canSubmit },
        { label: 'Cancel active run',
          onClick: activeRun && !busy ? () => cancelRun(activeRun.id) : undefined,
          disabled: !activeRun || busy },
        { label: 'Refresh runs', onClick: busy ? undefined : loadRuns, disabled: busy },
      ]},
      { label: 'Edit', actions: [
        { label: dirty ? 'Save' : 'Saved', onClick: canSave ? save : undefined, disabled: !canSave },
      ]},
    ]},
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [busy, canSubmit, canSave, dirty, loadRuns, activeRun]);

  // SC-9 — publish the ribbon actions (Submit, Cancel active run, Refresh runs,
  // Save) to the shared command registry so the in-ribbon Ctrl+Q / Alt+Q
  // CommandSearch can run them. Called unconditionally (before the `new` early
  // return) so hook order is stable.
  useRegisterRibbonCommands(ribbon, 'spark-job-definition');

  if (id === 'new') {
    return (
      <ItemEditorChrome item={item} id={id} ribbon={ribbon} commandSearch main={
        <div className={styles.tabBody}>
          <MessageBar intent="info">
            <MessageBarBody>Create this Spark Job Definition from the workspace catalog,
              then return here to configure the job spec and submit batches.</MessageBarBody>
          </MessageBar>
        </div>
      } />
    );
  }

  const markDirty = () => setDirty(true);

  return (
    <ItemEditorChrome item={item} id={id} ribbon={ribbon} dirty={dirty} commandSearch main={
      <>
        {/* SC-6 — teaching banner explaining the Spark Job Definition concept,
            keyed per surface with a persistent dismiss. */}
        <div className={styles.teachWrap}>
          <TeachingBanner
            surfaceKey="spark-job-definition-teach"
            title="Submit batch Spark jobs"
            message="A Spark Job Definition packages a main file (PySpark / Scala / R), reference files, arguments, compute sizing, and retry policy — then Submit launches it as a Synapse Livy batch and the Runs tab tracks live status with driver logs. Azure-native; no Fabric capacity required."
            learnMoreHref="https://learn.microsoft.com/azure/synapse-analytics/spark/apache-spark-job-definitions"
          />
        </div>
        <div className={styles.tabBar}>
          <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as string)}>
            <Tab value="definition">Definition</Tab>
            <Tab value="compute">Spark Compute</Tab>
            <Tab value="optimization">Optimization</Tab>
            <Tab value="runs">Runs</Tab>
          </TabList>
        </div>
        <div className={styles.tabBody}>
          <ErrBar error={err || loadError} />
          {loading && <Spinner size="small" label="Loading spec…" labelPosition="after" />}
          {poolErr && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>Spark pools unavailable</MessageBarTitle>
                {poolErr} — ensure <code>LOOM_SYNAPSE_WORKSPACE</code> is set and the Console UAMI has
                Synapse Administrator on the workspace (provisioned by
                <code> platform/fiab/bicep/modules/landing-zone/synapse.bicep</code>).
              </MessageBarBody>
            </MessageBar>
          )}

          {/* ---------------- Definition ---------------- */}
          {tab === 'definition' && (
            <>
              <Subtitle2 className={styles.sectionHeader}><DocumentText20Regular />Definition</Subtitle2>
              <div className={styles.row}>
                <div className={styles.field}>
                  <Caption1>Language</Caption1>
                  <Dropdown value={langDef.label} selectedOptions={[language]}
                    onOptionSelect={(_, d) => { setLanguage((d.optionValue as SparkLanguage) || 'PySpark'); markDirty(); }}>
                    {LANGUAGES.map((l) => <Option key={l.value} value={l.value}>{l.label}</Option>)}
                  </Dropdown>
                </div>
                <div className={styles.field}>
                  <Caption1>Spark pool</Caption1>
                  <Dropdown value={pool} selectedOptions={pool ? [pool] : []}
                    placeholder={pools.length ? 'Select a Spark pool' : '(no pools — check workspace)'}
                    onOptionSelect={(_, d) => { setPool(d.optionValue || ''); markDirty(); }}>
                    {pools.map((p) => (
                      <Option key={p.name} value={p.name}>
                        {p.properties?.sparkVersion ? `${p.name} (Spark ${p.properties.sparkVersion})` : p.name}
                      </Option>
                    ))}
                  </Dropdown>
                </div>
              </div>

              <div className={styles.field}>
                <div className={styles.fileRow}>
                  <div className={styles.field}>
                    {/* The label lives ON the picker, not in a sibling Caption1
                        with `label=""` — an empty Field label rendered an empty
                        label element AND gave the readonly Input an
                        `aria-label` of " (selected)" (re-review 2026-09-07,
                        nit 3). The Upload button beside it carries its own
                        text, so nothing else depended on the caption. */}
                    <AdlsPathPicker
                      label="Main definition file"
                      hint={`${langDef.accept} — browse the lake, or upload from local with the button beside it`}
                      mode="file"
                      value={file}
                      onChange={(loc) => { setFile(loc?.uri || ''); markDirty(); }}
                    />
                  </div>
                  <input ref={mainFileInput} type="file" accept={langDef.accept} style={{ display: 'none' }}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadMain(f); e.target.value = ''; }} />
                  <Button icon={<ArrowUpload16Regular />} disabled={uploading}
                    onClick={() => mainFileInput.current?.click()}>
                    {uploading ? 'Uploading…' : 'Upload'}
                  </Button>
                </div>
              </div>

              {language === 'Spark' && (
                <div className={styles.field}>
                  <Caption1>Main class (FQCN, required for Scala/Java jars)</Caption1>
                  <Input value={className} onChange={(_, d) => { setClassName(d.value); markDirty(); }}
                    placeholder="com.example.Main" />
                </div>
              )}

              <div className={styles.field}>
                <Caption1>Command-line arguments (one per line → argv[])</Caption1>
                <Textarea value={argsText} onChange={(_, d) => { setArgsText(d.value); markDirty(); }} rows={3}
                  placeholder={'--input gold/sales\n--output gold/sales_agg'} />
              </div>

              <Subtitle2 className={styles.sectionHeader} style={{ marginTop: tokens.spacingVerticalS }}>
                <DocumentMultiple20Regular />Reference files
              </Subtitle2>
              <Caption1>Optional additional files staged with the job. Browse the lake to add them.</Caption1>
              <div className={styles.row}>
                <LakeUriList
                  label="Python modules (.py / .zip / .egg → --py-files)"
                  value={refPyText}
                  onChange={(v) => { setRefPyText(v); markDirty(); }}
                />
                <LakeUriList
                  label="JARs (.jar → --jars)"
                  value={refJarText}
                  onChange={(v) => { setRefJarText(v); markDirty(); }}
                />
              </div>
              <LakeUriList
                label="Other files (data / config → --files)"
                value={refFilesText}
                onChange={(v) => { setRefFilesText(v); markDirty(); }}
              />

              <div className={styles.field}>
                <Caption1>Environment (optional — merges its Spark conf + JARs at submit)</Caption1>
                <Dropdown value={environments.find((e) => e.id === environmentId)?.displayName || ''}
                  selectedOptions={environmentId ? [environmentId] : ['']}
                  placeholder="Workspace default (none)"
                  onOptionSelect={(_, d) => { setEnvironmentId(d.optionValue || ''); markDirty(); }}>
                  <Option value="">Workspace default (none)</Option>
                  {environments.map((e) => <Option key={e.id} value={e.id}>{e.displayName}</Option>)}
                </Dropdown>
              </div>
            </>
          )}

          {/* ---------------- Spark Compute ---------------- */}
          {tab === 'compute' && (
            <>
              <Subtitle2 className={styles.sectionHeader}><Server20Regular />Spark compute</Subtitle2>
              <Caption1>Resource sizing for the batch driver and executors. Leave blank to inherit the pool defaults.</Caption1>
              <div className={styles.row}>
                <div className={styles.field}>
                  <Caption1>Driver memory (e.g. 4g, 8g)</Caption1>
                  <Input value={driverMemory} onChange={(_, d) => { setDriverMemory(d.value); markDirty(); }} placeholder="4g" />
                </div>
                <div className={styles.field}>
                  <Caption1>Driver cores</Caption1>
                  <Input type="number" value={driverCores} onChange={(_, d) => { setDriverCores(d.value); markDirty(); }} placeholder="4" />
                </div>
              </div>
              <div className={styles.row}>
                <div className={styles.field}>
                  <Caption1>Executor memory</Caption1>
                  <Input value={executorMemory} onChange={(_, d) => { setExecutorMemory(d.value); markDirty(); }} placeholder="8g" />
                </div>
                <div className={styles.field}>
                  <Caption1>Executor cores</Caption1>
                  <Input type="number" value={executorCores} onChange={(_, d) => { setExecutorCores(d.value); markDirty(); }} placeholder="4" />
                </div>
                <div className={styles.field}>
                  <Caption1>Number of executors</Caption1>
                  <Input type="number" value={numExecutors} onChange={(_, d) => { setNumExecutors(d.value); markDirty(); }} placeholder="2" />
                </div>
              </div>
              <div className={styles.field}>
                <Caption1>Spark configuration (per-job overrides)</Caption1>
                <KeyValueGrid value={confText} onChange={(v) => { setConfText(v); markDirty(); }}
                  keyLabel="Conf key" valueLabel="Value"
                  keyPlaceholder="spark.sql.shuffle.partitions" valuePlaceholder="200" addLabel="Add Spark conf" />
              </div>
            </>
          )}

          {/* ---------------- Optimization ---------------- */}
          {tab === 'optimization' && (
            <>
              <Subtitle2 className={styles.sectionHeader}><Rocket20Regular />Optimization</Subtitle2>
              <Switch checked={retryEnabled} label="Retry policy"
                onChange={(_, d) => { setRetryEnabled(d.checked); markDirty(); }} />
              {retryEnabled && (
                <>
                  <MessageBar intent="warning">
                    <MessageBarBody>Make sure the job is idempotent — a retried run re-executes the
                      whole batch and can duplicate side-effects if writes are not idempotent.</MessageBarBody>
                  </MessageBar>
                  <div className={styles.row}>
                    <div className={styles.field}>
                      <Caption1>Retry count (≥ 1, or -1 for unlimited)</Caption1>
                      <Input type="number" value={retryCount} onChange={(_, d) => { setRetryCount(d.value); markDirty(); }} />
                    </div>
                    <div className={styles.field}>
                      <Caption1>Interval between retries (seconds, 0–86400)</Caption1>
                      <Input type="number" value={retryInterval} onChange={(_, d) => { setRetryInterval(d.value); markDirty(); }} />
                    </div>
                  </div>
                  <Caption1>
                    Persisted on the SJD spec and re-applied on every submit. Synapse Livy has no native
                    per-batch retry; Loom re-submits a failed batch up to the configured count via the
                    run-orchestrator. Until that worker is enabled in a deployment, the policy is stored
                    and surfaced but not auto-enforced — re-submit manually from the Runs tab.
                  </Caption1>
                </>
              )}
            </>
          )}

          {/* ---------------- Runs ---------------- */}
          {tab === 'runs' && (
            <>
              {lastSubmit && (
                <MessageBar intent="success">
                  <MessageBarBody>
                    <MessageBarTitle>Submitted batch #{lastSubmit.id}</MessageBarTitle>
                    State: {lastSubmit.state || lastSubmit.livyInfo?.currentState || '—'}
                    {lastSubmit.appId && ` · appId ${lastSubmit.appId}`}
                  </MessageBarBody>
                </MessageBar>
              )}
              {/* #2625 — the LU-8 harvest receipt for the newest settled run.
                  Warning + inline Fix-it when the job declares no datasets;
                  a neutral note (or a success chip) otherwise; nothing at all
                  when the receipt carries no news. */}
              {latestSettledRun && (
                <LineageHarvestBar
                  receipt={lineage[latestSettledRun.id]}
                  onFixit={() => setFixitOpen(true)}
                  onRefresh={() => loadRunDetail(latestSettledRun.id)}
                />
              )}
              <div className={styles.toolbar}>
                <Button appearance="primary" onClick={submit} disabled={!canSubmit}>
                  {busy ? 'Submitting…' : 'Submit batch'}
                </Button>
                <Button onClick={loadRuns} disabled={busy}>Refresh runs</Button>
                {busy && <Spinner size="tiny" />}
                {anyActive && <Badge appearance="outline" color="informative">live — auto-refreshing</Badge>}
              </div>

              <div className={styles.resultBox}>
                <Subtitle2 className={styles.sectionHeader}><History20Regular />Run history</Subtitle2>
                <RunsWindowBar window={runsWindow} />
                {loading && runs.length === 0 ? (
                  <RunsSkeleton rows={4} />
                ) : runs.length === 0 ? (
                  <EmptyState
                    icon={<History20Regular />}
                    title="No runs yet"
                    body="Configure the Definition tab, then submit a batch to launch a Synapse Livy run. Submitted runs appear here with live status, results, and driver logs."
                    primaryAction={{ label: busy ? 'Submitting…' : 'Submit batch', onClick: canSubmit ? submit : undefined }}
                  />
                ) : (
                  <div className={styles.tableScroll}>
                  <Table size="small" aria-label="Spark batch runs">
                    <TableHeader>
                      <TableRow>
                        <TableHeaderCell>ID</TableHeaderCell>
                        <TableHeaderCell>Application name</TableHeaderCell>
                        <TableHeaderCell>State</TableHeaderCell>
                        <TableHeaderCell>Result</TableHeaderCell>
                        <TableHeaderCell>Submitted</TableHeaderCell>
                        <TableHeaderCell>Spark app ID</TableHeaderCell>
                        <TableHeaderCell>Actions</TableHeaderCell>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {runs.map((r) => {
                        const active = ACTIVE_STATES.has((r.state || '').toLowerCase());
                        return (
                          <TableRow key={r.id}>
                            <TableCell className={styles.mono}>{r.id}</TableCell>
                            <TableCell>{r.name || '—'}</TableCell>
                            <TableCell><Badge appearance="outline">{r.state || '—'}</Badge></TableCell>
                            <TableCell>
                              <Badge appearance="outline" color={r.result === 'Succeeded' ? 'success' : r.result === 'Failed' ? 'danger' : 'informative'}>
                                {r.result || '—'}
                              </Badge>
                            </TableCell>
                            <TableCell>{fmtTs(r.submittedAt)}</TableCell>
                            <TableCell className={styles.mono}>{r.appId || '—'}</TableCell>
                            <TableCell>
                              {active && (
                                <Tooltip content="Cancel this run" relationship="label">
                                  <Button size="small" icon={<Dismiss16Regular />} disabled={busy}
                                    onClick={() => cancelRun(r.id)}>Cancel</Button>
                                </Tooltip>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                  </div>
                )}

                {runs.length > 0 && (
                  <div style={{ marginTop: tokens.spacingVerticalM }}>
                    <Body1Strong>Driver logs</Body1Strong>
                    <Accordion multiple collapsible
                      onToggle={(_, d) => {
                        const opened = (d.openItems as (string | number)[]) || [];
                        for (const v of opened) {
                          const rid = Number(v);
                          if (Number.isFinite(rid) && !logs[rid]) loadRunDetail(rid);
                        }
                      }}>
                      {runs.map((r) => (
                        <AccordionItem key={r.id} value={r.id}>
                          <AccordionHeader>Batch #{r.id} · {r.name || '—'} · {r.state || '—'}</AccordionHeader>
                          <AccordionPanel>
                            {/* The receipt for THIS run. Skipped for the newest
                                settled run, whose bar is already at the top. */}
                            {r.id !== latestSettledRun?.id && (
                              <LineageHarvestBar
                                receipt={lineage[r.id]}
                                onFixit={() => setFixitOpen(true)}
                                onRefresh={() => loadRunDetail(r.id)}
                              />
                            )}
                            {logs[r.id]?.loading && <Spinner size="tiny" label="Loading log…" labelPosition="after" />}
                            {logs[r.id]?.error && <ErrBar error={logs[r.id]!.error!} />}
                            {logs[r.id]?.text !== undefined && (
                              <>
                                <Button size="small" appearance="subtle" onClick={() => loadRunDetail(r.id)} style={{ marginBottom: tokens.spacingVerticalXS }}>
                                  Reload log
                                </Button>
                                <pre className={styles.logPre}>{logs[r.id]!.text}</pre>
                              </>
                            )}
                            {!logs[r.id] && <Caption1>Expand to fetch the driver log tail.</Caption1>}
                          </AccordionPanel>
                        </AccordionItem>
                      ))}
                    </Accordion>
                  </div>
                )}
              </div>
            </>
          )}

          {saveMsg && <MessageBar intent="success"><MessageBarBody>{saveMsg}</MessageBarBody></MessageBar>}
          {dirty && (
            <div className={styles.toolbar}>
              <Button appearance="primary" onClick={save} disabled={!canSave}>Save spec</Button>
              <Badge appearance="outline" color="warning">unsaved changes</Badge>
            </div>
          )}
          {/* #2625 — the inline Fix-it wizard behind the lineage gate. */}
          <SparkLineageFixitDialog
            open={fixitOpen}
            onClose={() => setFixitOpen(false)}
            itemId={id}
            conf={currentConf}
            onApply={applyLineageDeclaration}
          />
        </div>
      </>
    } />
  );
}
