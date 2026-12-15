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
 *   - Loom has not already sent a stop in the last NATIVE_STOP_RETRY_MS.
 * The console and the never-pause apps are never in the snapshot (the guards held them out) and
 * the actuator re-checks the same guard against fresh tags at act time.
 *
 * Pure of Azure SDKs: the actuator and the persistence function are injected.
 */
import { isRunningState, type EstatePauseSnapshot, type PausedResourceSnapshot } from './pause-state';
import type { EstateActuator } from './pause-actuator';

export const ACA_TYPE = 'microsoft.app/containerapps';

/** A stop that was accepted but did not take effect is re-sent after this long, not before. */
export const NATIVE_STOP_RETRY_MS = 10 * 60_000;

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
  const isFailed = (r: AcaRevisionFact) =>
    FAILED_RUNNING_STATES.has(String(r.runningState ?? '').toLowerCase())
    || String(r.provisioningState ?? '').toLowerCase() === 'failed';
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
  const sent = Date.parse(String(entry.nativeStoppedAt ?? ''));
  if (Number.isFinite(sent) && nowMs - sent < NATIVE_STOP_RETRY_MS) {
    return no(`Loom sent a stop to ${entry.name} at ${entry.nativeStoppedAt}; waiting for it to take effect`);
  }
  return { stop: true, reason: `${entry.name} is at minReplicas 0 with ${facts.live} live replica(s) and every active revision (${facts.failedRevisions.join(', ')}) is failed` };
}

export interface NativeStopResult {
  resourceId: string;
  name: string;
  outcome: 'stop-sent' | 'held' | 'failed' | 'operator-stopped';
  detail: string;
}

export interface SettleResult {
  snapshot: EstatePauseSnapshot;
  results: NativeStopResult[];
  /** True when the snapshot was changed (a stop recorded, or an operator-stopped app re-recorded). */
  changed: boolean;
}

/**
 * The PAUSING-poll step. `facts` come from the SAME power reads the poll just took (no extra
 * ARM traffic); the actuator re-reads and re-decides at act time. Never throws.
 *
 *  - An app that reads Stopped with 0 replicas, which Loom did not stop (no `nativeStoppedAt`),
 *    was stopped by someone else after the snapshot recorded it Online. Re-record it as
 *    pre-pause Stopped, so resume leaves it stopped instead of failing to "restore" it.
 *  - A stuck app is stopped: the snapshot (with `nativeStoppedAt`) is persisted FIRST; if that
 *    write fails the verb is not sent; if the verb fails the stamp is taken back off.
 */
export async function settleAcaApps(
  snapshot: EstatePauseSnapshot,
  factsById: ReadonlyMap<string, AcaFacts>,
  actuator: Pick<EstateActuator, 'stop'>,
  save: (s: EstatePauseSnapshot) => Promise<void>,
  opts: { armed: boolean; nowMs?: number } = { armed: false },
): Promise<SettleResult> {
  const nowMs = opts.nowMs ?? Date.now();
  let current = snapshot;
  let changed = false;
  const results: NativeStopResult[] = [];
  const replace = (e: PausedResourceSnapshot) => ({
    ...current,
    resources: current.resources.map((r) => (r.resourceId === e.resourceId ? e : r)),
  });

  for (const entry of snapshot.resources) {
    if (entry.resourceType.toLowerCase() !== ACA_TYPE) continue;
    const facts = factsById.get(entry.resourceId.toLowerCase());
    if (!facts) continue;

    if (isRunningState(entry.prePausePowerState) && !entry.nativeStoppedAt && isAcaStopped(facts.runningStatus) && facts.live === 0) {
      const next = { ...entry, prePausePowerState: 'Stopped' as const };
      current = replace(next);
      changed = true;
      results.push({
        resourceId: entry.resourceId,
        name: entry.name,
        outcome: 'operator-stopped',
        detail: `${entry.name} reads Stopped and Loom did not stop it, so it was stopped outside Loom. It is re-recorded as stopped before the pause: resume will leave it stopped.`,
      });
      continue;
    }

    const decision = nativeStopDecision(entry, facts, nowMs);
    if (!decision.stop) continue;
    if (!opts.armed || typeof actuator.stop !== 'function') {
      results.push({ resourceId: entry.resourceId, name: entry.name, outcome: 'held', detail: `${decision.reason}, but no stop was sent: the estate pause is not armed on this console.` });
      continue;
    }

    const stamped: PausedResourceSnapshot = { ...entry, nativeStoppedAt: new Date(nowMs).toISOString() };
    const before = current;
    current = replace(stamped);
    try {
      await save(current);
    } catch (e) {
      current = before;
      results.push({
        resourceId: entry.resourceId,
        name: entry.name,
        outcome: 'held',
        detail: `${entry.name} was NOT stopped: the record that Loom stopped it could not be persisted (${e instanceof Error ? e.message.slice(0, 160) : String(e)}), and resume must know.`,
      });
      continue;
    }
    changed = true;
    let r: Awaited<ReturnType<NonNullable<EstateActuator['stop']>>>;
    try {
      r = await actuator.stop!(stamped);
    } catch (e) {
      r = { ok: false, detail: `The stop of ${entry.name} threw: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`, error: 'aca-stop-threw' };
    }
    if (r.ok && !r.held) {
      results.push({ resourceId: entry.resourceId, name: entry.name, outcome: 'stop-sent', detail: r.detail });
      continue;
    }
    // Not stopped: take the stamp back off so resume does not try to `start` an app Loom did not stop.
    current = replace(entry);
    await save(current).catch(() => { /* resume only starts an app that reads Stopped, so a stale stamp is inert */ });
    results.push({ resourceId: entry.resourceId, name: entry.name, outcome: r.held ? 'held' : 'failed', detail: r.detail });
  }
  return { snapshot: current, results, changed };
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
