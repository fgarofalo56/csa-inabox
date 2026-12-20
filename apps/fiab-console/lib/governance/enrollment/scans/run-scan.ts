/**
 * runScanForBinding(binding, deps) - W4 scan orchestration (DESIGN s5.5).
 *
 *   gate    : desired.scan, scannable kind, pause contract (paused => ZERO plane calls), S scopes
 *   source  : ensure registered, READ BACK (never success on an unverified write)
 *   scan    : one per workspace (scanNameFor), create/repair, READ BACK kind/ruleset/collection
 *   trigger : weekly incremental schedule on the scan itself, READ BACK
 *   run     : Full the first time (daily-cap guarded), bounded poll, asset count read from the run
 *   failure : classified (classify.ts), transient retried with bounded backoff, exhaustion = failed
 *
 * The returned binding is NOT persisted; the caller writes it (upsertBinding). GES never resumes
 * paused compute (D6): a paused source is skipped with a visible reason.
 */
import { scanNameFor } from '../enroll';
import type { BindingBackingKind, BindingErrorClass, BindingScan, GovernanceBinding } from '../types';
import { classifyScanError } from './classify';
import { dailyFullCapFromEnv, sharedScanSemaphore, type DailyScanLedger, type Semaphore } from './cost-guard';
import { withRetry, type RetryOptions } from './retry';
import type {
  BindingScanOutcome, RunView, ScanFailure, ScanLevel, ScanPlane, ScanResult, ScanSchedule, ScanSkipReason,
} from './types';

interface KindSpec { sourceKind: string; scanKind: string; ruleset: string; compute: boolean }

/**
 * Purview kind strings. adls/azure-sql/adx scan kinds follow the `<Source>Msi` convention in
 * purview-client.ts; ruleset names are the system ruleset per source type. Both are UNVERIFIED
 * against a live account for synapse/adx (live receipt owed): a wrong string surfaces as a `config`
 * failure with Purview's verbatim message, never a silent pass.
 */
export const KIND_SPECS: Partial<Record<BindingBackingKind, KindSpec>> = {
  adls: { sourceKind: 'AdlsGen2', scanKind: 'AdlsGen2Msi', ruleset: 'AdlsGen2', compute: false },
  'azure-sql': { sourceKind: 'AzureSqlDatabase', scanKind: 'AzureSqlDatabaseMsi', ruleset: 'AzureSqlDatabase', compute: false },
  'synapse-sql': { sourceKind: 'AzureSynapseWorkspace', scanKind: 'AzureSynapseWorkspaceMsi', ruleset: 'AzureSynapseSQL', compute: true },
  adx: { sourceKind: 'AzureDataExplorer', scanKind: 'AzureDataExplorerMsi', ruleset: 'AzureDataExplorer', compute: true },
};

export const DEFAULT_SCHEDULE: ScanSchedule = { frequency: 'Week', interval: 1, weekDays: ['Sunday'], hour: 2, minute: 0 };

export type PauseReading = 'running' | 'paused' | 'unknown';

export interface ScanDeps {
  plane: ScanPlane;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  retry?: RetryOptions;
  /** Live compute power reading (estate-power contract); `observed.computePaused` is also honoured. */
  pause?: (b: GovernanceBinding) => Promise<PauseReading>;
  semaphore?: Semaphore;
  ledger?: DailyScanLedger;
  dailyFullCap?: number;
  poll?: { maxPolls: number; intervalMs: number };
  schedule?: ScanSchedule;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Typed throw carrying an already-classified failure (read by classifyScanError). */
class ScanStepError extends Error {
  constructor(public scanFailure: ScanFailure) { super(scanFailure.message); }
}
const defect = (message: string): ScanStepError => new ScanStepError({
  class: 'defect', message, retryable: false,
  remediation: 'Purview accepted the write but the read-back did not match; the scan is NOT reported as configured. File an issue with this message.',
});

/** Pure: scope properties for a scan. Throws a `config` ScanStepError when the scopes cannot be expressed. */
export function buildScope(kind: BindingBackingKind, backingResourceId: string, scopes: string[]): Record<string, unknown> {
  const real = scopes.filter(Boolean);
  if (real.length === 0) return {};
  if (kind === 'adls') {
    if (!/^https?:\/\//i.test(backingResourceId)) return {}; // ARM-keyed source: whole-account scan, no scope to express
    return { includeUriPrefixes: real.map((s) => `${backingResourceId.replace(/\/$/, '')}/${s}`) };
  }
  if (real.length > 1) {
    throw new ScanStepError({
      class: 'config', retryable: false,
      message: `workspace has ${real.length} database scopes on one ${kind} source`,
      remediation: 'One Purview scan covers one database for this source type; split the workspace scopes into one scan per database (not yet supported), or keep one database per workspace.',
    });
  }
  return { databaseName: real[0] };
}

function skipped(binding: GovernanceBinding, reason: ScanSkipReason, detail: string, now: Date): BindingScanOutcome {
  const paused = reason === 'paused';
  return {
    status: 'skipped', reason, detail, results: [],
    binding: paused
      ? {
        ...binding,
        observed: { ...binding.observed, computePaused: true },
        drift: 'paused',
        error: { class: 'paused', detail, remediation: 'Resume the paused compute from the estate power page; GES never resumes it for a scan. The scan runs on the first sweep after resume.', since: binding.error?.class === 'paused' ? binding.error.since : now.toISOString() },
      }
      : binding,
  };
}

export async function runScanForBinding(binding: GovernanceBinding, deps: ScanDeps): Promise<BindingScanOutcome> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const { plane } = deps;
  if (!binding.desired.scan) return skipped(binding, 'not-desired', 'no member of this binding has treatment S', now());
  const spec = KIND_SPECS[binding.backingKind];
  if (!spec) return skipped(binding, 'not-scannable', `${binding.backingKind} is not orchestrated as a Data Map scan source in W4`, now());

  // Pause contract FIRST: nothing below this line may touch the plane for a paused source.
  const reading = deps.pause ? await deps.pause(binding) : 'running';
  if (binding.observed.computePaused === true || (spec.compute && reading === 'paused')) {
    return skipped(binding, 'paused', 'Skipped: the source compute is paused (resume it to scan)', now());
  }

  const sByWs = new Map<string, string[]>();
  for (const s of binding.scanScopes) {
    if (!s.itemIds.some((i) => binding.itemTreatments[i] === 'S')) continue;
    sByWs.set(s.workspaceId, [...(sByWs.get(s.workspaceId) ?? []), s.scope]);
  }
  if (sByWs.size === 0) return skipped(binding, 'no-scopes', 'no workspace scope contains an S member', now());

  const api = { binding, origin: 'api' as const };
  const retry = { ...deps.retry, sleep: deps.retry?.sleep ?? sleep };
  const results: ScanResult[] = [];
  const failResult = (scanName: string, e: unknown, created = false): ScanResult => ({
    scanName, status: 'failed', created, failure: classifyScanError(e, api),
  });

  // --- source: register, then READ BACK ---
  try {
    let src = await withRetry(() => plane.getSource(binding.purviewSourceName), api, retry);
    if (!src) {
      await withRetry(() => plane.upsertSource({
        name: binding.purviewSourceName, kind: spec.sourceKind, backingResourceId: binding.backingResourceId, collection: binding.purviewCollection,
      }), api, retry);
      src = await withRetry(() => plane.getSource(binding.purviewSourceName), api, retry);
      if (!src) throw defect(`source ${binding.purviewSourceName} was registered but cannot be read back`);
    }
  } catch (e) {
    const names = [...sByWs.keys()].sort().map((ws) => scanNameFor(binding, ws));
    for (const n of names) results.push(failResult(n, e));
    return finish(binding, results, now());
  }

  const ledger = deps.ledger;
  const cap = deps.dailyFullCap ?? dailyFullCapFromEnv();
  let fullStarted = ledger ? await ledger.startedToday(binding.tenantKey, now()) : 0;
  const sem = deps.semaphore ?? sharedScanSemaphore();

  const one = async (ws: string, scopes: string[]): Promise<ScanResult> => {
    const scanName = scanNameFor(binding, ws);
    let created = false;
    try {
      const scope = buildScope(binding.backingKind, binding.backingResourceId, [...scopes].sort());
      const want = { kind: spec.scanKind, rulesetName: spec.ruleset, collection: binding.purviewCollection };
      const existing = await withRetry(() => plane.getScan(binding.purviewSourceName, scanName), api, retry);
      created = !existing;
      const matches = existing && existing.kind === want.kind && existing.rulesetName === want.rulesetName && existing.collection === want.collection;
      if (!matches) {
        await withRetry(() => plane.upsertScan({ sourceName: binding.purviewSourceName, scanName, ...want, scope }), api, retry);
        const back = await withRetry(() => plane.getScan(binding.purviewSourceName, scanName), api, retry);
        if (!back) throw defect(`scan ${scanName} was written but cannot be read back`);
        if (back.kind !== want.kind || back.rulesetName !== want.rulesetName || back.collection !== want.collection) {
          throw defect(`scan ${scanName} read back as kind=${back.kind} ruleset=${back.rulesetName} collection=${back.collection}, expected kind=${want.kind} ruleset=${want.rulesetName} collection=${want.collection}`);
        }
        for (const [k, v] of Object.entries(scope)) {
          const echoed = back.properties[k];
          if (echoed !== undefined && JSON.stringify(echoed) !== JSON.stringify(v)) {
            throw defect(`scan ${scanName} scope ${k} read back as ${JSON.stringify(echoed)}, expected ${JSON.stringify(v)}`);
          }
        }
      }
      if (binding.desired.schedule) {
        const sched = deps.schedule ?? DEFAULT_SCHEDULE;
        const have = await withRetry(() => plane.getTrigger(binding.purviewSourceName, scanName), api, retry);
        if (!have || have.frequency !== sched.frequency || have.interval !== sched.interval) {
          await withRetry(() => plane.upsertTrigger({ sourceName: binding.purviewSourceName, scanName, schedule: sched }), api, retry);
          const back = await withRetry(() => plane.getTrigger(binding.purviewSourceName, scanName), api, retry);
          if (!back || back.frequency !== sched.frequency || back.interval !== sched.interval) {
            throw defect(`schedule on ${scanName} read back as ${back ? `${back.frequency}/${back.interval}` : 'missing'}, expected ${sched.frequency}/${sched.interval}`);
          }
        }
      }
      const prior = binding.scans.find((s) => s.scanName === scanName);
      const level: ScanLevel = created || !prior?.lastRun ? 'Full' : 'Incremental';
      if (level === 'Full') {
        if (ledger && fullStarted >= cap) {
          return { scanName, created, status: 'skipped', skipReason: 'daily-cap', detail: `queued: ${fullStarted} scan runs already started today (cap ${cap}, LOOM_GOV_SCAN_DAILY_FULL_CAP)` };
        }
        fullStarted++;
      }
      return await sem.run(() => runAndRead(scanName, created, level));
    } catch (e) {
      return failResult(scanName, e, created);
    }
  };

  const runAndRead = async (scanName: string, created: boolean, level: ScanLevel): Promise<ScanResult> => {
    const poll = deps.poll ?? { maxPolls: 6, intervalMs: 10_000 };
    const runCtx = { binding, origin: 'run' as const };
    let runId = '';
    const seen: { run: RunView | null } = { run: null };
    await withRetry(async () => {
      runId = (await plane.startRun({ sourceName: binding.purviewSourceName, scanName, level })).runId;
      for (let i = 0; i < poll.maxPolls; i++) {
        const last = seen.run = await plane.getRun({ sourceName: binding.purviewSourceName, scanName, runId });
        const st = last?.status;
        if (st === 'Succeeded') return;
        if (st === 'Failed' || st === 'Canceled' || st === 'TransientFailure') {
          const msg = last?.errorMessage || `scan run ${st}`;
          const f = st === 'TransientFailure'
            ? { class: 'transient' as const, message: msg, retryable: true, remediation: 'Purview reported a transient run failure; retried with backoff.' }
            : classifyScanError(new Error(msg), runCtx);
          throw new ScanStepError(f);
        }
        await sleep(poll.intervalMs);
      }
    }, runCtx, { ...retry });
    if (seen.run?.status === 'Succeeded') {
      const r = seen.run;
      const measured = typeof r.discovered === 'number';
      return {
        scanName, created, runId,
        status: measured && r.discovered === 0 ? 'completed-empty' : 'succeeded',
        discoveredAssets: r.discovered, classifiedAssets: r.classified,
        ...(measured ? {} : { assetCountNote: 'not measured: the run reported no discoveryExecutionDetails.statistics.assets' }),
      };
    }
    return { scanName, created, runId, status: 'running', assetCountNote: 'not measured: the run had not finished within this poll budget; the next sweep reads it back' };
  };

  const entries = [...sByWs].sort(([a], [b]) => a.localeCompare(b));
  results.push(...await Promise.all(entries.map(([ws, scopes]) => one(ws, scopes))));
  return finish(binding, results, now());
}

const ERR_CLASS: Record<ScanFailure['class'], BindingErrorClass> = {
  transient: 'transient', config: 'config', permission: 'permission', quota: 'quota', defect: 'defect',
};

/** Fold the per-scan results into the (unpersisted) binding. */
function finish(binding: GovernanceBinding, results: ScanResult[], now: Date): BindingScanOutcome {
  const scans: BindingScan[] = [...binding.scans];
  for (const r of results) {
    const i = scans.findIndex((s) => s.scanName === r.scanName);
    const prev: BindingScan = i >= 0 ? scans[i]! : { scanName: r.scanName, scopes: [], state: 'planned' };
    const ran = r.runId !== undefined;
    const next: BindingScan = {
      ...prev,
      state: r.status === 'failed' ? 'failed' : r.status === 'running' ? 'running' : r.status === 'skipped' ? (r.created ? 'created' : prev.state) : 'scanned',
      ...(ran ? { lastRun: { id: r.runId!, status: r.status === 'running' ? 'InProgress' : 'Succeeded', startedAt: now.toISOString(), ...(r.status === 'running' ? {} : { endedAt: now.toISOString() }), discoveredAssets: r.discoveredAssets, classifiedAssets: r.classifiedAssets } } : {}),
    };
    if (i >= 0) scans[i] = next; else scans.push(next);
  }
  const firstFail = results.find((r) => r.failure)?.failure;
  const allOk = results.length > 0 && results.every((r) => r.status === 'succeeded' || r.status === 'completed-empty' || r.status === 'running' || r.status === 'skipped');
  const { error: _drop, ...rest } = binding;
  return {
    status: 'done',
    results,
    binding: {
      ...rest,
      scans,
      observed: { ...binding.observed, sourceExists: firstFail ? binding.observed.sourceExists : true, scanExists: allOk ? true : binding.observed.scanExists, computePaused: false, lastReconciled: now.toISOString() },
      drift: allOk ? 'none' : binding.drift === 'paused' ? 'none' : binding.drift,
      ...(firstFail
        ? { error: { class: ERR_CLASS[firstFail.class], detail: firstFail.message, remediation: firstFail.remediation, since: binding.error?.class === ERR_CLASS[firstFail.class] ? binding.error.since : now.toISOString() } }
        : {}),
    },
  };
}
