// What a stalled rollout looks like from inside the cluster (#5555). The probe runs 47282xxx / 47289458754 ended with "the archive
// was still not ready after 420 s" and nothing else: nobody outside the control plane holds Kubernetes RBAC on the stamp AKS, so the
// evidence has to be read by the control plane itself. When a rollout wait ends incomplete or failed, ONE more bounded runCommand
// reads the pods, their Conditions and Events, and the tail of every container log (plus --previous after a restart), and the
// result is folded into the job error as a digest.
//
// R7: the digest only repeats what the cluster printed (a phase, a restart count, a probe-failure message, a warning event, a log
// line). It names no cause. If the capture itself cannot run, it says "diagnostics unavailable" and the original stall message is
// kept: a failing diagnostic never replaces the failure it was meant to explain.

import type { AksRunCommand, AksTarget } from './aks-run-command.js';

/** Per container, the bytes of log kept. The END of a log explains a failure. */
export const DIAG_LOG_TAIL_BYTES = 4096;
/** Per container, the bytes of the START of the log kept as well: the tail alone hid what a slow boot was waiting on (#5555). */
export const DIAG_LOG_HEAD_BYTES = 3072;
/** For the ONE container a caller names as the subject (the archive `arc`): a post-boot ERROR stack trace is several KB and the 4 KB tail cut it off (#5555). */
export const DIAG_DEEP_LOG_TAIL_BYTES = 16384;
const DEEP_TAIL_LINES = 1000;
/** Bound on the response body kept from the in-pod HTTP probe (the body of an unready archive's 500). */
export const DIAG_PROBE_BODY_BYTES = 2048;

/** Optional deepening of the capture for the workload's subject container. */
export interface DiagnosticsFocus {
  /** Container whose log tail is DIAG_DEEP_LOG_TAIL_BYTES and which is probed over HTTP from inside its own pod. */
  container: string;
  /** Absolute http://localhost:<port>/<path> URL curl is run against INSIDE that container (kubectl exec). A validated constant, never user text. */
  probeUrl: string;
}
/** Per container, the characters of log tail carried into the job message (the full tail goes to the log event). */
const DIGEST_LOG_CHARS = 300;
const PROBE_DIGEST_CHARS = 400;
const DIGEST_MAX_ERROR_LINES = 3;
const DIGEST_MAX_WARNINGS = 3;
/** The log event carries the whole redacted capture (arc tail 16 KB + heads + probe); App Insights truncates a message at 32 KB. */
const EVENT_DETAIL_CHARS = 30000;
const DESCRIBE_TAIL_BYTES = 6000;
const SECTION = /^=== SECTION (\w+) (\S+)(?: (\S+))?\s*$/;

/** Logs flattened for a log field or error message with credential shapes masked (the scripts never print the token; this is the belt). */
export function redactTail(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '<jwt>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>')
    .replace(/("?(?:access_token|client_assertion|id_token|refresh_token)"?\s*[=:]\s*"?)[A-Za-z0-9._~+/=%-]{8,}/gi, '$1<redacted>')
    // A JDBC / connection string or property that echoes a secret: password=, pwd=, token=, accessToken=, sig=, secret=, accountkey=.
    .replace(/((?:^|[\s?&;,"'(])(?:password|pwd|token|accesstoken|sig|client_secret|secret|accountkey|sharedaccesskey)\s*[=:]\s*)[^\s&;,"')|]+/gim, '$1<redacted>')
    .replace(/(dcmProperty: credential=|rootpass=|password=)\S+/gi, '$1<redacted>')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]+/g, ' ')
    .replace(/\n+/g, ' | ')
    .trim();
}

/**
 * One shell script, sent as ONE runCommand. No `set -e`: a command that fails prints LOOM_CMD_FAILED for its own section and the
 * rest still run. stderr is merged into the output (never discarded) so a refusal is readable. Output is bounded per section.
 * `app` and `ns` are validated names, never user text.
 */
export function diagnosticsCommand(ns: string, app: string, focus?: DiagnosticsFocus): string {
  const sel = `-n ${ns} -l app=${app}`;
  if (focus && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(focus.container)) throw new Error('diagnostics focus container is not a plain DNS label');
  if (focus && !/^http:\/\/localhost:\d{2,5}\/[A-Za-z0-9._~\/-]*$/.test(focus.probeUrl)) throw new Error('diagnostics focus probe URL is not a plain localhost URL');
  return [
    `echo "=== SECTION pods ${app}"`,
    `kubectl get pods ${sel} -o wide 2>&1 || echo LOOM_CMD_FAILED`,
    `echo "=== SECTION status ${app}"`,
    `kubectl get pods ${sel} -o jsonpath='{range .items[*]}POD={.metadata.name} PHASE={.status.phase} RESTARTS={.status.containerStatuses[*].restartCount} WAITING={.status.containerStatuses[*].state.waiting.reason} INITWAITING={.status.initContainerStatuses[*].state.waiting.reason}{"\\n"}{end}' 2>&1 || echo LOOM_CMD_FAILED`,
    `for p in $(kubectl get pods ${sel} -o jsonpath='{.items[*].metadata.name}'); do`,
    // Conditions + per-container state/last-termination via kubectl's own jsonpath: the aks-command image has NO sed (the first live
    // capture failed with "sed: not found" on the old `kubectl describe | sed`). Warning events are the next section.
    `  echo "=== SECTION conditions $p"`,
    `  kubectl get pod/$p -n ${ns} -o jsonpath='{range .status.conditions[*]}COND {.type}={.status} reason={.reason} msg={.message}{"\\n"}{end}{range .status.initContainerStatuses[*]}INIT {.name} ready={.ready} restarts={.restartCount} waiting={.state.waiting.reason} lastExit={.lastState.terminated.exitCode} lastReason={.lastState.terminated.reason}{"\\n"}{end}{range .status.containerStatuses[*]}CTR {.name} ready={.ready} restarts={.restartCount} waiting={.state.waiting.reason} lastExit={.lastState.terminated.exitCode} lastReason={.lastState.terminated.reason}{"\\n"}{end}' 2>&1 | tail -c ${DESCRIBE_TAIL_BYTES}`,
    `  echo "=== SECTION events $p"`,
    `  kubectl get events -n ${ns} --field-selector involvedObject.name=$p --sort-by=.lastTimestamp 2>&1 | tail -n 40`,
    `  R=$(kubectl get pod/$p -n ${ns} -o jsonpath='{.status.containerStatuses[*].restartCount}')`,
    `  for c in $(kubectl get pod/$p -n ${ns} -o jsonpath='{.spec.initContainers[*].name} {.spec.containers[*].name}'); do`,
    `    echo "=== SECTION head $p $c"`,
    `    kubectl logs pod/$p -n ${ns} -c $c --prefix --timestamps --limit-bytes=${DIAG_LOG_HEAD_BYTES} 2>&1`,
    `    echo "=== SECTION log $p $c"`,
    `    TB=${DIAG_LOG_TAIL_BYTES}; TL=200`,
    ...(focus ? [`    if [ "$c" = "${focus.container}" ]; then TB=${DIAG_DEEP_LOG_TAIL_BYTES}; TL=${DEEP_TAIL_LINES}; fi`] : []),
    `    kubectl logs pod/$p -n ${ns} -c $c --prefix --timestamps --tail=$TL 2>&1 | tail -c $TB`,
    ...(focus
      ? [
          // The body of the 500 is the only place the archive says WHICH query failed. curl runs inside the container (no port-forward, no new
          // network path); -m bounds it, tail -c bounds the output, stderr is merged. A container without curl prints that, and nothing is hidden.
          `    if [ "$c" = "${focus.container}" ]; then`,
          `      echo "=== SECTION probe $p $c"`,
          `      kubectl exec pod/$p -n ${ns} -c $c --request-timeout=20s -- curl -sS -m 8 -w '\\nLOOM_HTTP=%{http_code}\\n' ${focus.probeUrl} 2>&1 | tail -c ${DIAG_PROBE_BODY_BYTES}`,
          '    fi',
        ]
      : []),
    `    if [ -n "$R" ] && [ "$R" != "0" ]; then`,
    `      echo "=== SECTION previous $p $c"`,
    `      kubectl logs pod/$p -n ${ns} -c $c --prefix --previous --tail=200 2>&1 | tail -c ${DIAG_LOG_TAIL_BYTES}`,
    '    fi',
    '  done',
    'done',
  ].join('\n');
}

interface Section {
  kind: string;
  pod: string;
  container?: string;
  text: string;
}

export function parseSections(out: string): Section[] {
  const sections: Section[] = [];
  let cur: Section | undefined;
  for (const line of out.split('\n')) {
    const m = SECTION.exec(line);
    if (m) {
      cur = { kind: m[1] as string, pod: m[2] as string, ...(m[3] ? { container: m[3] } : {}), text: '' };
      sections.push(cur);
    } else if (cur) cur.text += `${line}\n`;
  }
  return sections;
}

export interface RolloutDigest {
  /** Compact, redacted, single-line statement of what was observed; goes into the job error. */
  digest: string;
  /** Redacted full capture; goes to the log event only. */
  full: string;
}

/** Observations only. Every clause is something the cluster printed; none says why. */
export function buildDigest(out: string, redact: (s: string) => string = redactTail): RolloutDigest {
  const sections = parseSections(out);
  const statusLines = (sections.find((s) => s.kind === 'status')?.text ?? '').split('\n').filter((l) => l.startsWith('POD='));
  const pods = statusLines.map((l) => {
    const f = (k: string): string => new RegExp(`${k}=(\\S*)`).exec(l)?.[1] ?? '';
    return { name: f('POD'), phase: f('PHASE'), restarts: f('RESTARTS'), waiting: f('WAITING'), initWaiting: f('INITWAITING') };
  });
  if (pods.length === 0) {
    const reason = /No resources found/i.test(out) ? 'no pods matched the workload selector' : 'the pod list was empty or unreadable';
    return { digest: `Diagnostics: ${reason} (observed, no cause inferred).`, full: redact(out) };
  }
  const parts: string[] = [];
  for (const p of pods) {
    const bits = [`phase ${p.phase || '?'}`, `restartCount ${p.restarts || '?'}`];
    if (p.waiting) bits.push(`waiting reason ${p.waiting}`);
    if (p.initWaiting) bits.push(`init container waiting reason ${p.initWaiting}`);
    const events = (sections.find((s) => s.kind === 'events' && s.pod === p.name)?.text ?? '').split('\n').filter((l) => l.trim());
    const probe = [...events].reverse().find((l) => /(?:Readiness|Liveness|Startup) probe failed/i.test(l));
    if (probe) bits.push(`last probe failure event: "${redact(probe.replace(/^.*?(?=(?:Readiness|Liveness|Startup) probe failed)/i, '')).slice(0, 240)}"`);
    const warnings = events.filter((l) => /\bWarning\b/.test(l)).slice(-DIGEST_MAX_WARNINGS);
    if (warnings.length > 0) bits.push(`last ${warnings.length} warning event(s): ${warnings.map((w) => `"${redact(w).slice(0, 200)}"`).join('; ')}`);
    const logs = sections.filter((s) => (s.kind === 'log' || s.kind === 'previous') && s.pod === p.name);
    const logBits = logs.map((s) => `${s.kind === 'previous' ? 'previous ' : ''}log tail [${s.container}]: ${redact(s.text).slice(-DIGEST_LOG_CHARS) || 'empty'}`);
    // A post-boot failure sits above the last 300 characters: keep the last few lines that name an error, as printed.
    for (const s of logs.filter((x) => x.kind === 'log')) {
      const errs = s.text.split('\n').filter((l) => /\b(ERROR|SEVERE|Exception|Caused by)\b/.test(l)).slice(-DIGEST_MAX_ERROR_LINES);
      if (errs.length > 0) logBits.push(`last ${errs.length} error line(s) [${s.container}]: ${errs.map((l) => `"${redact(l).slice(0, 240)}"`).join('; ')}`);
    }
    for (const h of sections.filter((x) => x.kind === 'head' && x.pod === p.name)) logBits.push(`log head [${h.container}]: ${redact(h.text).slice(0, DIGEST_LOG_CHARS) || 'empty'}`);
    // The in-pod HTTP probe: the status line and the start of the body, as printed (a 500 body names the failing query).
    for (const pr of sections.filter((x) => x.kind === 'probe' && x.pod === p.name)) logBits.push(`in-pod probe [${pr.container}]: ${redact(pr.text).slice(0, PROBE_DIGEST_CHARS) || 'empty'}`);
    if (logBits.length === 0) logBits.push('no container log was returned');
    parts.push(`pod ${p.name}: ${bits.join(', ')}; ${logBits.join('; ')}`);
  }
  return { digest: `Diagnostics read from the cluster after the stall (observations only, no cause inferred): ${parts.join(' // ')}`, full: redact(out) };
}

export interface CaptureOptions {
  run: AksRunCommand;
  target: AksTarget;
  namespace: string;
  /** `deployment/<name>` or `statefulset/<name>`; the pods carry the label app=<name>. */
  resource: string;
  /** Log event for the full capture, e.g. `dicom_engine.rollout_stalled_detail`. */
  event: string;
  log: (event: string, fields: Record<string, string | number>) => void;
  redact?: (s: string) => string;
  /** Deepen the capture for the subject container (larger log tail, in-pod HTTP probe). */
  focus?: DiagnosticsFocus;
}

/**
 * ONE bounded runCommand. Never throws: a failure of the capture is reported as "diagnostics unavailable" with what was observed
 * about the capture itself, and the caller keeps its original stall message.
 */
export async function captureRolloutDiagnostics(o: CaptureOptions): Promise<string> {
  const redact = o.redact ?? redactTail;
  const app = o.resource.split('/')[1] ?? '';
  try {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(app)) return 'Diagnostics unavailable: the workload name was not a plain DNS label, so no command was sent.';
    const r = await o.run.run(o.target, diagnosticsCommand(o.namespace, app, o.focus), { timeoutSeconds: 60 });
    if (r.exitCode !== 0 && parseSections(r.logs).length === 0) {
      return `Diagnostics unavailable: the capture command exited ${r.exitCode} with ${redact(r.logs).slice(0, 200) || 'no output'}.`;
    }
    const built = buildDigest(r.logs, redact);
    o.log(o.event, { resource: o.resource, exit: r.exitCode, detail: built.full.slice(-EVENT_DETAIL_CHARS) });
    return built.digest;
  } catch (e) {
    const code = (e as { code?: string }).code ?? 'error';
    return `Diagnostics unavailable: the capture command could not be run (${code}).`;
  }
}
