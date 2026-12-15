/**
 * ESTATE PAUSE - the native Container App `stop` fallback (#5348, #5691).
 *
 * WHY THIS EXISTS (measured 2026-12-15). A Container App in SINGLE revision mode keeps its
 * old revision active until the replacement is READY. The estate pause scales an app to zero
 * by PATCHing minReplicas 0, which creates that replacement. If the app's image cannot start
 * (an `ActivationFailed` / `Failed` revision), the replacement never becomes ready, the old
 * revision keeps its replicas, and the app reads "min 0 but replicas live" (`scaling`) for
 * ever: the estate sticks in PAUSING and the app bills. Deactivating the revision does not hold
 * (Azure reactivates it on the return to Single mode). The native verb does:
 * `POST .../containerApps/<name>/stop` -> `properties.runningStatus = Stopped`, 0 replicas
 * within ~20 s; `POST .../start` restores the previous state.
 *
 * WHERE IT LIVES: the state POLL (`settleAcaApps`, called from the PAUSING branch of the state
 * read), not the pause verb. The verb sees an app BEFORE its PATCH, when "still draining" and
 * "will never drain" look identical; the poll sees it after, with the revision states in hand.
 * An estate that is already stuck in PAUSING cannot be re-paused (the handler refuses a second
 * pause over an in-flight one), so only a poll-side step can unstick it.
 *
 * THE ONLY CASE IT ACTS ON (`nativeStopDecision`), all of which must hold:
 *   - the app was running before the pause (a pre-stopped app is never touched);
 *   - its range is already min 0 (scale-to-zero is the first verb for every app and was applied);
 *   - it still has live replicas and does NOT read Stopped;
 *   - it has at least one active revision and EVERY active revision is `Failed`/`ActivationFailed`.
 *     A healthy, running or still-provisioning revision means a slow drain: never stopped;
 *   - the failure has lasted STUCK_MIN_AGE_MS (its oldest failed active revision is at least that old);
 *   - Loom has not already sent a stop in the last NATIVE_STOP_RETRY_MS.
 * The console and the never-pause apps are never in the snapshot (the guards held them out) and
 * the actuator re-checks the same guard against fresh tags at act time.
 *
 * Pure of Azure SDKs: the actuator and the persistence function are injected.
 */
import { isRunningState, type EstatePauseSnapshot, type PausedResourceSnapshot } from './pause-state';
import type { EstateActuator } from './pause-actuator';
import { confirmPausingEntry, updatePausingEntry, type CasResult, type SnapshotIO } from './pause-snapshot-cas';

export const ACA_TYPE = 'microsoft.app/containerapps';

/** A stop that was accepted but did not take effect is re-sent after this long, not before. */
export const NATIVE_STOP_RETRY_MS = 10 * 60_000;

/** The failure must have lasted this long (since its oldest failed active revision) before a stop is warranted. */
export const STUCK_MIN_AGE_MS = 10 * 60_000;

const FAILED_RUNNING_STATES: ReadonlySet<string> = new Set(['failed', 'activationfailed']);

/** One revision, reduced to what the stop decision reads. */
export interface AcaRevisionFact {
  name: string;
  active: boolean;
  replicas: number;
  runningState?: string;
  provisioningState?: string;
  createdTime?: string;
}

/** What a Container App read established about power, beyond min/max. */
export interface AcaFacts {
  /** `properties.runningStatus` (Running | Stopped | ...), verbatim; absent when ARM did not return it. */
  runningStatus?: string;
  minReplicas?: number;
  /** Replicas live across all revisions. */
  live: number;
  /** True only when there is >=1 active revision and every active one is Failed/ActivationFailed. */
  stuck: boolean;
  /** Names of the active revisions in a failed state. */
  failedRevisions: string[];
  /** createdTime of the oldest failed active revision: when it started failing, at the latest. */
  failingSince?: string;
}

export function isAcaStopped(runningStatus: string | undefined): boolean {
  return String(runningStatus ?? '').trim().toLowerCase() === 'stopped';
}

/**
 * The Container App power word. `Stopped` with 0 live replicas is paused whatever minReplicas
 * says (an operator-stopped app keeps its range, so min 1 used to read `online`). Stopped with
 * replicas still live is NOT paused: the ordinary min/live rules apply. An unreadable
 * status changes nothing.
 */
export function acaPowerWord(minReplicas: number | undefined, liveReplicas: number, runningStatus?: string): string {
  if (isAcaStopped(runningStatus) && liveReplicas === 0) return 'stopped';
  if (typeof minReplicas !== 'number') return '';
  if (minReplicas > 0) return 'online';
  return liveReplicas === 0 ? 'paused' : 'scaling';
}

/** Reduce the ARM revisions list. Pure. */
export function summariseAcaRevisions(
  raw: ReadonlyArray<{ name?: string; properties?: Record<string, unknown> }>,
): Pick<AcaFacts, 'live' | 'stuck' | 'failedRevisions' | 'failingSince'> & { revisions: AcaRevisionFact[] } {
  const revisions: AcaRevisionFact[] = raw.map((r) => {
    const p = r?.properties ?? {};
    return {
      name: String(r?.name ?? ''),
      active: p.active === true,
      replicas: typeof p.replicas === 'number' ? p.replicas : 0,
      ...(typeof p.runningState === 'string' ? { runningState: p.runningState } : {}),
      ...(typeof p.provisioningState === 'string' ? { provisioningState: p.provisioningState } : {}),
      ...(typeof p.createdTime === 'string' ? { createdTime: p.createdTime } : {}),
    };
  });
  // A revision that reports runningState Running is NOT failed, whatever its provisioningState says.
  const isFailed = (r: AcaRevisionFact) =>
    String(r.runningState ?? '').toLowerCase() !== 'running'
    && (FAILED_RUNNING_STATES.has(String(r.runningState ?? '').toLowerCase())
      || String(r.provisioningState ?? '').toLowerCase() === 'failed');
  const active = revisions.filter((r) => r.active);
  const failed = active.filter(isFailed);
  const times = failed.map((r) => r.createdTime).filter((t): t is string => !!t && Number.isFinite(Date.parse(t)));
  times.sort((a, b) => Date.parse(a) - Date.parse(b));
  return {
    revisions,
    live: revisions.reduce((n, r) => n + r.replicas, 0),
    stuck: active.length > 0 && failed.length === active.length,
    failedRevisions: failed.map((r) => r.name),
    ...(times.length > 0 ? { failingSince: times[0] } : {}),
  };
}

/** "3d 4h", "5h 10m", "12m". Truthful about a clock that is not parseable. */
export function formatFailingFor(since: string | undefined, nowMs: number): string {
  const t = Date.parse(String(since ?? ''));
  if (!Number.isFinite(t) || t > nowMs) return 'for an unknown time';
  const mins = Math.floor((nowMs - t) / 60_000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  const text = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  return `for ${text} (since ${since})`;
}

/** The one place that decides whether the native stop is warranted. Pure. */
export function nativeStopDecision(
  entry: Pick<PausedResourceSnapshot, 'resourceType' | 'prePausePowerState' | 'nativeStoppedAt' | 'name'>,
  facts: AcaFacts | undefined,
  nowMs: number,
): { stop: boolean; reason: string } {
  const no = (reason: string) => ({ stop: false, reason });
  if (entry.resourceType.toLowerCase() !== ACA_TYPE) return no('not a Container App');
  if (!facts) return no(`no Container App facts were read for ${entry.name}`);
  if (!isRunningState(entry.prePausePowerState)) return no(`${entry.name} was ${entry.prePausePowerState} before the pause; Loom never stops what it did not find running`);
  if (isAcaStopped(facts.runningStatus)) return no(`${entry.name} already reads Stopped`);
  if (facts.minReplicas !== 0) return no(`${entry.name} is not at minReplicas 0 (reads ${String(facts.minReplicas)}); the scale-to-zero comes first`);
  if (facts.live <= 0) return no(`${entry.name} has no live replicas`);
  if (!facts.stuck) return no(`${entry.name} has an active revision that is not Failed/ActivationFailed, so its replicas are still draining or starting: not stopped`);
  const since = Date.parse(String(facts.failingSince ?? ''));
  if (!Number.isFinite(since) || nowMs - since < STUCK_MIN_AGE_MS) {
    return no(`${entry.name} has not been failing for ${STUCK_MIN_AGE_MS / 60_000} minutes yet (failing since ${facts.failingSince ?? 'unknown'}), so it may still be starting`);
  }
  const sent = Date.parse(String(entry.nativeStoppedAt ?? ''));
  if (Number.isFinite(sent) && nowMs - sent < NATIVE_STOP_RETRY_MS) {
    return no(`Loom sent a stop to ${entry.name} at ${entry.nativeStoppedAt}; waiting for it to take effect`);
  }
  return { stop: true, reason: `${entry.name} is at minReplicas 0 with ${facts.live} live replica(s) and every active revision (${facts.failedRevisions.join(', ')}) is failed` };
}

export interface NativeStopResult {
  resourceId: string;
  name: string;
  outcome: 'stop-sent' | 'held' | 'failed' | 'ambiguous' | 'operator-stopped';
  detail: string;
}

export interface SettleResult {
  /** The freshest stored snapshot this step saw or wrote; the input when nothing was written. */
  snapshot: EstatePauseSnapshot;
  results: NativeStopResult[];
  /** True when a stored entry was changed (a stop recorded, or an operator-stopped app re-recorded). */
  changed: boolean;
}

/** The conditional-write seam (./pause-snapshot-cas). Every write re-reads the FRESH document. */
export interface EntryStore {
  update(resourceId: string, fn: (fresh: PausedResourceSnapshot) => PausedResourceSnapshot | null): Promise<CasResult>;
  confirm(resourceId: string, holds: (fresh: PausedResourceSnapshot) => boolean): Promise<CasResult>;
}

export function entryStoreFor(io: SnapshotIO, snapshotId: string): EntryStore {
  return {
    update: (rid, fn) => updatePausingEntry(io, snapshotId, rid, fn),
    confirm: (rid, holds) => confirmPausingEntry(io, snapshotId, rid, holds),
  };
}

/** Drop the Loom-stopped record from an entry. */
const unstamped = (e: PausedResourceSnapshot): PausedResourceSnapshot => {
  const { nativeStoppedAt: _stamp, ...rest } = e;
  return rest;
};

/**
 * The PAUSING-poll step. `facts` come from the SAME power reads the poll just took (no extra
 * ARM traffic); the actuator re-reads and re-decides at act time. Never throws.
 *
 * EVERY write goes through `store`, which re-reads the stored document and changes only the one
 * entry, only while the stored snapshot is still this PAUSING one (a concurrent resume or another
 * poll wins; a lost race means "do nothing, the next poll retries" and NO verb is sent after it).
 *
 *  - Stop: the stamp is stored first, confirmed on a fresh read, then the verb is sent. The stamp is
 *    taken back off ONLY when the verb was definitely not sent (`held` / `notSent`). Any ambiguous
 *    outcome (lost response, 5xx, timeout) KEEPS it: the stop may have been accepted, and a missing
 *    stamp on a Stopped app would make resume treat it as operator-stopped and never start it.
 *  - Operator-stopped: an app recorded Online that reads Stopped is re-recorded as pre-pause Stopped
 *    (`restoreRangeOnly`) only when the FRESH stored entry carries no stamp: positive evidence that
 *    Loom never sent a stop.
 */
export async function settleAcaApps(
  snapshot: EstatePauseSnapshot,
  factsById: ReadonlyMap<string, AcaFacts>,
  actuator: Pick<EstateActuator, 'stop'>,
  store: EntryStore,
  opts: { armed: boolean; nowMs?: number } = { armed: false },
): Promise<SettleResult> {
  const nowMs = opts.nowMs ?? Date.now();
  let latest = snapshot;
  let changed = false;
  const results: NativeStopResult[] = [];

  for (const entry of snapshot.resources) {
    if (entry.resourceType.toLowerCase() !== ACA_TYPE) continue;
    const facts = factsById.get(entry.resourceId.toLowerCase());
    if (!facts) continue;

    if (isRunningState(entry.prePausePowerState) && !entry.nativeStoppedAt && isAcaStopped(facts.runningStatus) && facts.live === 0) {
      const w = await store.update(entry.resourceId, (fresh) =>
        isRunningState(fresh.prePausePowerState) && !fresh.nativeStoppedAt
          ? { ...fresh, prePausePowerState: 'Stopped', restoreRangeOnly: true }
          : null);
      if (w.ok) {
        latest = w.snapshot;
        changed = true;
        results.push({
          resourceId: entry.resourceId,
          name: entry.name,
          outcome: 'operator-stopped',
          detail: `${entry.name} reads Stopped and the stored record shows Loom never sent a stop, so it was stopped outside Loom. It is re-recorded as stopped: resume restores its recorded range and leaves it stopped.`,
        });
      }
      continue;
    }

    const decision = nativeStopDecision(entry, facts, nowMs);
    if (!decision.stop) continue;
    if (!opts.armed || typeof actuator.stop !== 'function') {
      results.push({ resourceId: entry.resourceId, name: entry.name, outcome: 'held', detail: `${decision.reason}, but no stop was sent: the estate pause is not armed on this console.` });
      continue;
    }

    const stamp = new Date(nowMs).toISOString();
    // A retry stamps over an EARLIER stamp whose stop WAS sent: keep that value so an undo can put it back.
    let previous: string | undefined;
    const stored = await store.update(entry.resourceId, (fresh) => {
      if (!nativeStopDecision(fresh, facts, nowMs).stop) return null;
      previous = fresh.nativeStoppedAt;
      return { ...fresh, nativeStoppedAt: stamp };
    });
    if (!stored.ok) {
      results.push({ resourceId: entry.resourceId, name: entry.name, outcome: 'held', detail: `${entry.name} was NOT stopped: the record that Loom is stopping it could not be stored (${stored.reason}: ${stored.detail}). Nothing was sent; the next poll retries.` });
      continue;
    }
    latest = stored.snapshot;
    changed = true;
    // The resume may have started between the write and now: confirm on a fresh read, immediately before the verb.
    const still = await store.confirm(entry.resourceId, (fresh) => fresh.nativeStoppedAt === stamp);
    if (!still.ok) {
      results.push({ resourceId: entry.resourceId, name: entry.name, outcome: 'held', detail: `${entry.name} was NOT stopped: the stored snapshot changed after the record was written (${still.reason}). Nothing was sent.` });
      continue;
    }

    let r: Awaited<ReturnType<NonNullable<EstateActuator['stop']>>>;
    try {
      r = await actuator.stop!({ ...entry, nativeStoppedAt: stamp });
    } catch (e) {
      r = { ok: false, detail: `The stop of ${entry.name} threw: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}; ARM may have accepted it.`, error: 'aca-stop-threw' };
    }
    if (r.ok && !r.held) {
      results.push({ resourceId: entry.resourceId, name: entry.name, outcome: 'stop-sent', detail: r.detail });
      continue;
    }
    if (r.held || r.notSent) {
      // Definitely not sent: take the record back off, but only our own stamp.
      // Restore the PREVIOUS stamp (that stop was sent); remove the field only when there was none.
      const undone = await store.update(entry.resourceId, (fresh) =>
        fresh.nativeStoppedAt !== stamp ? null : previous ? { ...fresh, nativeStoppedAt: previous } : unstamped(fresh));
      if (undone.ok) latest = undone.snapshot;
      results.push({ resourceId: entry.resourceId, name: entry.name, outcome: r.held ? 'held' : 'failed', detail: r.detail });
      continue;
    }
    results.push({ resourceId: entry.resourceId, name: entry.name, outcome: 'ambiguous', detail: r.detail });
  }
  return { snapshot: latest, results, changed };
}

/**
 * The visibility sentence for a Container App read, appended to its poll detail (#5691: five apps
 * ran ~$505/month on failed revisions with nothing naming them). An operator-stopped app reads
 * as stopped, never as failing. Empty when there is nothing to add.
 */
export function acaStateSuffix(
  name: string,
  facts: AcaFacts | undefined,
  nowMs: number,
  nativeStoppedAt?: string,
): string {
  if (!facts) return '';
  if (isAcaStopped(facts.runningStatus)) {
    return facts.live === 0
      ? ` runningStatus Stopped (${nativeStoppedAt ? `stopped by Loom at ${nativeStoppedAt}` : 'stopped, not by this pause'}).`
      : ` runningStatus Stopped but ${facts.live} replica(s) are still live: not counted paused.`;
  }
  if (facts.stuck && facts.live > 0) {
    return ` FAILING: every active revision of ${name} (${facts.failedRevisions.join(', ')}) is Failed/ActivationFailed ${formatFailingFor(facts.failingSince, nowMs)}, so it holds ${facts.live} replica(s) that a scale-to-zero cannot remove.`
      + (nativeStoppedAt ? ` Loom sent a native stop at ${nativeStoppedAt}.` : '');
  }
  return '';
}
