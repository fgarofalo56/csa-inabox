'use client';

/**
 * EstatePausedBanner - the shared-shell banner shown ONLY while part of the
 * estate is paused (operator decision 2026-10-22).
 *
 *   PAUSED          "N services are paused" + which + when/by whom + [Resume]
 *                   (tenant admins) or "ask an administrator" (everyone else).
 *                   Which services are paused, still running or unconfirmed is
 *                   the server's re-check, not the record of the pause run.
 *   PAUSING         informative, no button
 *   RESUMING        spinner, no button; promoted by the admin estate state route
 *   RESUME_FAILED   error intent, the failure text, and the button KEPT as Retry
 *   RUNNING / none  renders nothing (a fresh, never-paused estate shows no banner)
 *
 * Data: GET /api/estate/paused (the pause snapshot; in PAUSED also a cached,
 * read-only ARM re-check). While a transition
 * is in flight an admin's tab also reads /api/admin/estate/state, the route that
 * PROMOTES the snapshot (RESUMING -> RUNNING); without that read a finished
 * resume would stay "resuming" forever. Polling pauses while the tab is hidden,
 * stops once the state settles, and both routes are excluded from the
 * idle-activity signal so this banner cannot keep the estate awake.
 *
 * A failed banner read renders nothing: the banner is advisory, and a Cosmos blip
 * must not paint an alarm on every page. The Admin estate power panel remains the
 * place that states a read failure.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle, Spinner, makeStyles, tokens } from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';
import { useShellSession } from './session-context';
import { BASE_POLL_MS, isTabHidden, isThrottledResponse, nextPollDelayMs } from '@/lib/components/admin-scaling/estate-power-poll';

interface PausedBannerData {
  paused: boolean;
  state?: 'PAUSING' | 'PAUSED' | 'RESUMING' | 'RESUME_FAILED';
  count?: number;
  names?: string[];
  failedToPause?: string[];
  /** PAUSED only: what the server read back (cached briefly). */
  check?: { checkedAt: string; down: string[]; running: string[]; unconfirmed: string[] };
  pausedAt?: string | null;
  pausedBy?: string | null;
  pausedByKind?: 'person' | 'automation' | 'unknown';
  failure?: string | null;
  canResume?: boolean;
}

const useStyles = makeStyles({
  wrap: { marginBottom: tokens.spacingVerticalM, minWidth: 0 },
  names: { overflowWrap: 'anywhere' },
  meta: { color: tokens.colorNeutralForeground3, display: 'block', marginTop: tokens.spacingVerticalXXS },
});

/** Base poll cadence while a transition is in flight (backs off while ARM throttles, like the panel). */
export const BANNER_POLL_MS = BASE_POLL_MS;
/** Automatic refresh stops after this long in one in-flight state; the banner then says so. */
export const PAUSING_POLL_BUDGET_MS = 10 * 60_000;
export const RESUMING_POLL_BUDGET_MS = 20 * 60_000;
const MAX_NAMES = 5;

/** "a, b, c and 2 more". Pure, exported for the test. */
export function nameList(names: readonly string[]): string {
  if (names.length <= MAX_NAMES) return names.join(', ');
  return `${names.slice(0, MAX_NAMES).join(', ')} and ${names.length - MAX_NAMES} more`;
}

function who(d: PausedBannerData): string {
  if (d.pausedBy) return d.pausedBy;
  if (d.pausedByKind === 'automation') return 'automation (the idle auto-pause or the estate-power workflow)';
  if (d.pausedByKind === 'person') return 'an administrator';
  return 'an unrecorded actor';
}

export function EstatePausedBanner() {
  const s = useStyles();
  const session = useShellSession();
  const [data, setData] = useState<PausedBannerData | null>(null);
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const cancelled = useRef(false);

  const load = useCallback(async () => {
    try {
      const r = await clientFetch('/api/estate/paused');
      if (!r.ok) return;
      const j = (await r.json()) as PausedBannerData & { ok?: boolean };
      if (!cancelled.current && j.ok !== false) setData(j);
    } catch { /* advisory surface: stay as we were */ }
  }, []);

  // An admin read of the state route is what PROMOTES an in-flight snapshot
  // (RESUMING -> RUNNING). Its body is not used: the banner re-reads the cheap view.
  const promote = useCallback(async (): Promise<boolean> => {
    try {
      const r = await clientFetch('/api/admin/estate/state');
      return isThrottledResponse(await r.json().catch(() => null));
    } catch { return false; /* the next tick retries */ }
  }, []);

  useEffect(() => {
    cancelled.current = false;
    if (!session.authenticated) return () => { cancelled.current = true; };
    void load();
    return () => { cancelled.current = true; };
  }, [session.authenticated, load]);

  const inFlight = data?.state === 'PAUSING' || data?.state === 'RESUMING';
  const streak = useRef(0);
  const flightSince = useRef<{ state: string; at: number } | null>(null);
  const [gaveUp, setGaveUp] = useState<string | null>(null);
  const [pollNonce, setPollNonce] = useState(0);
  const flightState = data?.state;
  useEffect(() => {
    if (!session.authenticated || !(inFlight || resuming)) {
      flightSince.current = null;
      streak.current = 0;
      setGaveUp(null);
      return;
    }
    const key = flightState ?? 'RESUMING';
    if (!flightSince.current || flightSince.current.state !== key) flightSince.current = { state: key, at: Date.now() };
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { timer = setTimeout(tick, nextPollDelayMs(streak.current)); };
    const tick = async () => {
      if (cancelled) return;
      const budget = key === 'PAUSING' ? PAUSING_POLL_BUDGET_MS : RESUMING_POLL_BUDGET_MS;
      if (flightSince.current && Date.now() - flightSince.current.at > budget) {
        setGaveUp(key);
        return;
      }
      if (!isTabHidden()) {
        streak.current = session.isTenantAdmin && (await promote()) ? streak.current + 1 : 0;
        await load();
      }
      if (!cancelled) schedule();
    };
    schedule();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [session.authenticated, session.isTenantAdmin, inFlight, resuming, flightState, pollNonce, load, promote]);

  // Once the server reports a state other than the one we asked for, stop "resuming".
  useEffect(() => {
    if (resuming && data && (data.state === 'RESUMING' || data.state === 'RESUME_FAILED' || !data.paused)) setResuming(false);
  }, [resuming, data]);

  async function resume() {
    setResuming(true);
    setResumeError(null);
    try {
      const r = await clientFetch('/api/admin/estate/resume', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j?.ok === false) throw new Error(j?.error || `Resume failed (${r.status})`);
      await load();
    } catch (e: unknown) {
      setResuming(false);
      setResumeError(e instanceof Error ? e.message : String(e));
    }
  }

  if (!session.authenticated || !data || !data.paused || !data.state) return null;

  const names = nameList(data.names ?? []);
  const count = data.count ?? 0;
  // PAUSED: the re-check decides what is paused now. Without one, only the record's own list is shown.
  const check = data.state === 'PAUSED' ? data.check : undefined;
  const downNames = check ? check.down : data.names ?? [];
  const downCount = check ? check.down.length : count;
  const running = check?.running ?? [];
  const unconfirmed = check?.unconfirmed ?? [];
  const when = data.pausedAt ? new Date(data.pausedAt).toLocaleString() : 'at an unrecorded time';
  const canResume = data.canResume === true;
  const failed = data.state === 'RESUME_FAILED';
  const busy = resuming || data.state === 'RESUMING';

  const failedPause = data.failedToPause ?? [];
  const intent = failed ? 'error' : failedPause.length > 0 || data.state === 'PAUSED' ? 'warning' : 'info';
  // A pause that stalled (rejected verbs, or a crash mid-run) can only be recovered by resuming the record.
  const canRecoverPause = data.state === 'PAUSING' && (failedPause.length > 0 || gaveUp === 'PAUSING');

  return (
    <div className={s.wrap} data-testid="estate-paused-banner" data-intent={intent}>
      <MessageBar intent={intent}>
        <MessageBarBody>
          {data.state === 'PAUSING' && count > 0 && (
            <>
              <MessageBarTitle>Pausing {count} {count === 1 ? 'service' : 'services'}</MessageBarTitle>
              <span className={s.names}>{names}</span>
            </>
          )}
          {data.state === 'PAUSING' && count === 0 && (
            <MessageBarTitle>The pause did not stop any service</MessageBarTitle>
          )}
          {gaveUp && (
            <span className={s.meta} role="status">
              Still {gaveUp === 'PAUSING' ? 'pausing' : 'resuming'} after {gaveUp === 'PAUSING' ? PAUSING_POLL_BUDGET_MS / 60_000 : RESUMING_POLL_BUDGET_MS / 60_000} minutes; automatic refresh has stopped. Open Admin &gt; Scaling for per-service status.{' '}
              <Button size="small" appearance="subtle" onClick={() => { flightSince.current = null; setGaveUp(null); setPollNonce((n) => n + 1); }}>Check again</Button>
            </span>
          )}
          {data.state === 'PAUSED' && (
            <>
              <MessageBarTitle>
                {downCount === 0 ? 'No service is confirmed paused' : `${downCount} ${downCount === 1 ? 'service is' : 'services are'} paused to save cost`}
              </MessageBarTitle>
              {downCount > 0 && (
                <span className={s.names}>{nameList(downNames)}. {downCount === 1 ? 'It' : 'They'} may be unavailable until resumed. </span>
              )}
              {running.length > 0 && (
                <span className={s.names} role="status">
                  {running.length} {running.length === 1 ? 'service is' : 'services are'} still running now: {nameList(running)}.{' '}
                </span>
              )}
              {unconfirmed.length > 0 && (
                <span className={s.names} role="status">
                  Not confirmed: Loom could not check whether {nameList(unconfirmed)} {unconfirmed.length === 1 ? 'is' : 'are'} running.{' '}
                </span>
              )}
            </>
          )}
          {failedPause.length > 0 && !failed && !check && (
            <span className={s.meta} role="status">
              {failedPause.length} {failedPause.length === 1 ? 'service' : 'services'} did not pause at {when}: {nameList(failedPause)}.
              {data.state === 'PAUSED' && !check && ' Their current state is not confirmed.'}
            </span>
          )}
          {busy && !failed && (
            <>
              <MessageBarTitle>Resuming {count} {count === 1 ? 'service' : 'services'}</MessageBarTitle>
              <Spinner size="tiny" label="This takes a few minutes" labelPosition="after" />
            </>
          )}
          {failed && (
            <>
              <MessageBarTitle>Resume did not complete</MessageBarTitle>
              <span className={s.names}>{data.failure ?? 'At least one service is not confirmed back up.'}</span>
            </>
          )}
          <span className={s.meta}>
            Paused {when} by {who(data)}.
            {check && ` State checked ${new Date(check.checkedAt).toLocaleString()}.`}
            {!canResume && data.state === 'PAUSED' && ' An administrator can resume them.'}
          </span>
          {resumeError && (
            <span role="alert" className={s.meta}>Resume was not started: {resumeError}</span>
          )}
        </MessageBarBody>
        {canResume && (data.state === 'PAUSED' || failed || canRecoverPause) && (
          <MessageBarActions>
            <Button size="small" appearance="primary" disabled={busy} onClick={() => { void resume(); }}>
              {busy ? 'Resuming…' : failed ? 'Retry resume' : canRecoverPause ? 'Resume (undo the partial pause)' : 'Resume'}
            </Button>
          </MessageBarActions>
        )}
      </MessageBar>
    </div>
  );
}
