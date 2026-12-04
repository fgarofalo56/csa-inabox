// A rollout wait split into bounded runCommands (#5555, run 47251417420). One `kubectl rollout status --timeout=420s` inside a
// single ARM runCommand outlived the client's 300 s poll budget, so a slow-but-healthy first dcm4chee JVM boot was reported as
// "runCommand still not finished". Here every runCommand waits at most ROLLOUT_CHUNK_SECONDS and is told so (the client derives
// its own poll budget from that, aks-run-command.ts), and the total is a bounded loop of such chunks.
//
// Each chunk is idempotent and re-sendable (`rollout status` only reads). The loop is bounded by construction: ceil(total / chunk)
// sends, then it stops. It distinguishes the two ways a chunk can end non-zero, because they mean different things:
//   - kubectl's own wait timer expired ("timed out waiting for the condition"): Kubernetes has NOT reported a failure, the rollout
//     simply was not complete yet. The loop sends the next chunk.
//   - anything else (progress deadline exceeded, forbidden, not found): an answer. The loop stops and returns it.

import type { AksRunCommand, AksTarget, RunCommandResult } from './aks-run-command.js';

/** Longest single `kubectl rollout status --timeout` one runCommand is asked to hold: well inside the client's default 300 s poll budget. */
export const ROLLOUT_CHUNK_SECONDS = 120;

/** kubectl's own wait-timer expiry. A progress-deadline failure ("exceeded its progress deadline") deliberately does not match. */
const KUBECTL_WAIT_TIMED_OUT = /timed out waiting for the condition/i;

export type RolloutWaitResult =
  | { state: 'ready'; chunks: number }
  /** Every chunk ended on kubectl's own timer: Kubernetes never reported a failure, the rollout was still incomplete when the budget ran out. */
  | { state: 'incomplete'; chunks: number; waitedSeconds: number; last: RunCommandResult }
  /** A chunk ended non-zero for a reason other than the wait timer; `last` carries kubectl's answer. */
  | { state: 'failed'; chunks: number; last: RunCommandResult };

/** `kubectl rollout status <resource>` command for one chunk. */
export function rolloutStatusCommand(resource: string, namespace: string, seconds: number): string {
  return `kubectl rollout status ${resource} -n ${namespace} --timeout=${seconds}s`;
}

/** True when a non-zero `kubectl rollout status` ended on its own wait timer (not a reported failure). */
export function endedOnWaitTimer(r: RunCommandResult): boolean {
  return r.exitCode !== 0 && KUBECTL_WAIT_TIMED_OUT.test(r.logs);
}

/**
 * What a non-ready outcome establishes, in words that claim no more than was measured (R7): "incomplete" is NOT "failed", and neither
 * says WHY. Returns the clause that follows "<resource> ".
 */
export function describeRolloutOutcome(res: Exclude<RolloutWaitResult, { state: 'ready' }>, totalSeconds: number): string {
  if (res.state === 'incomplete') {
    return `was still not ready after ${res.waitedSeconds} s of ${totalSeconds} s in ${res.chunks} bounded wait(s); Kubernetes did not report the rollout as failed, so it was still incomplete (a slow first boot or an image pull is possible), not proven broken`;
  }
  return `reported a failed rollout wait on attempt ${res.chunks} (kubectl exit ${res.last.exitCode}), before the ${totalSeconds} s budget was spent`;
}

/**
 * Wait for `resource` (e.g. `deployment/x`, `statefulset/y`) for at most `totalSeconds`, in chunks of at most `chunkSeconds`.
 * Sends at most ceil(totalSeconds / chunkSeconds) runCommands.
 */
export async function waitForRollout(
  run: AksRunCommand,
  target: AksTarget,
  resource: string,
  namespace: string,
  totalSeconds: number,
  chunkSeconds: number = ROLLOUT_CHUNK_SECONDS,
): Promise<RolloutWaitResult> {
  const chunk = Math.max(1, Math.floor(chunkSeconds));
  const maxChunks = Math.max(1, Math.ceil(totalSeconds / chunk));
  let waited = 0;
  let last: RunCommandResult = { exitCode: 1, logs: '' };
  for (let i = 1; i <= maxChunks; i++) {
    const secs = Math.max(1, Math.min(chunk, Math.ceil(totalSeconds - waited)));
    last = await run.run(target, rolloutStatusCommand(resource, namespace, secs), { timeoutSeconds: secs });
    if (last.exitCode === 0) return { state: 'ready', chunks: i };
    if (!endedOnWaitTimer(last)) return { state: 'failed', chunks: i, last };
    waited += secs;
  }
  return { state: 'incomplete', chunks: maxChunks, waitedSeconds: waited, last };
}
