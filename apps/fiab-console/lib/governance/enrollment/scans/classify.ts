/**
 * Failure classifier (DESIGN s5.5 table). One input (an error + where it came from), one
 * `ScanFailure` with a distinct, true remediation per class. Unclassified = `defect` with the raw
 * message kept; it is never reworded into a cause the code did not verify (deploy-integrity R7).
 */
import type { GovernanceBinding } from '../types';
import type { ScanFailure } from './types';

export interface ClassifyContext {
  binding: Pick<GovernanceBinding, 'backingResourceId' | 'backingKind' | 'purviewCollection'>;
  /** `api`: the scanning REST call itself failed. `run`: the scan ran on the source and failed. */
  origin: 'api' | 'run';
}

/** Source-side role the Purview account MSI needs for a scan to read the source (DESIGN s5.6). */
export function sourceRoleFor(kind: GovernanceBinding['backingKind']): string {
  switch (kind) {
    case 'adls': return 'Storage Blob Data Reader';
    case 'synapse-sql': return 'a contained database user with db_datareader and VIEW DEFINITION';
    case 'azure-sql': return 'a contained database user with db_datareader';
    case 'adx': return 'AllDatabasesViewer (or database Viewer)';
    default: return 'read access';
  }
}

const QUOTA_RE = /quota|capacity unit|limit.{0,24}(reached|exceeded)|maximum.{0,24}scans|too many scans|concurrent scan/i;
const NETWORK_RE = /econnreset|econnrefused|etimedout|enotfound|eai_again|fetch failed|socket hang up|timed? ?out|aborted|network/i;

function statusOf(e: unknown): number | undefined {
  const s = (e as { status?: unknown })?.status;
  return typeof s === 'number' ? s : undefined;
}

export function classifyScanError(e: unknown, ctx: ClassifyContext): ScanFailure {
  // A run-level failure thrown by the orchestrator already carries its classification.
  const pre = (e as { scanFailure?: ScanFailure })?.scanFailure;
  if (pre) return pre;
  const message = e instanceof Error ? e.message : String(e ?? 'unknown error');
  const status = statusOf(e);
  const notConfigured = (e as { hint?: { missingEnvVar?: string } })?.hint?.missingEnvVar;
  if (notConfigured) {
    return {
      class: 'config', message, retryable: false,
      remediation: `Set ${notConfigured} to the Purview account short name and redeploy; scans cannot run without it.`,
    };
  }
  const { backingResourceId, backingKind, purviewCollection } = ctx.binding;
  if (status === 401 || status === 403 || (ctx.origin === 'run' && /unauthori[sz]ed|forbidden|authori[sz]ation|permission|access denied|not authenticated|login failed/i.test(message))) {
    return ctx.origin === 'run'
      ? {
        class: 'permission', message, retryable: false, status,
        remediation: `The Purview account managed identity needs ${sourceRoleFor(backingKind)} on ${backingResourceId}; grant it, then re-run the scan.`,
      }
      : {
        class: 'permission', message, retryable: false, status,
        remediation: `The Loom service identity needs the Purview Data Source Administrator role on collection '${purviewCollection}' (Data Map role, not ARM RBAC); the post-deploy bootstrap workflow (csa-loom-post-deploy-bootstrap.yml) grants it; if it is missing, re-run that workflow, then retry.`,
      };
  }
  if (status === 429 || QUOTA_RE.test(message)) {
    // Plain throttling is transient; only a body naming a quota / scan-concurrency limit is `quota`.
    if (QUOTA_RE.test(message)) {
      return {
        class: 'quota', message, retryable: false, status,
        remediation: 'The Purview account hit a scan or capacity quota; the scan is queued for the next sweep. Raise the Data Map capacity units or lower LOOM_GOV_SCAN_CONCURRENCY.',
      };
    }
    return { class: 'transient', message, retryable: true, status, remediation: 'Purview throttled the request (429); retried with backoff.' };
  }
  if (status !== undefined && status >= 500) {
    return { class: 'transient', message, retryable: true, status, remediation: `Purview answered ${status}; retried with backoff, and the next sweep will retry again.` };
  }
  if (status === 400 || status === 404 || status === 409 || status === 422) {
    return {
      class: 'config', message, retryable: false, status,
      remediation: `Purview rejected the request (${status}): fix the source, scan or collection definition named in the message, then re-run; the binding is repaired on the next reconcile.`,
    };
  }
  if (status === undefined && NETWORK_RE.test(message)) {
    return { class: 'transient', message, retryable: true, remediation: 'Purview was unreachable (network or timeout); retried with backoff. If it persists, check private endpoint and DNS from the console.' };
  }
  if (ctx.origin === 'run' && /temporar|try again|throttl|service unavailable|internal server error/i.test(message)) {
    return { class: 'transient', message, retryable: true, remediation: 'The scan run failed with a transient error; retried with backoff.' };
  }
  return {
    class: 'defect', message, retryable: false, status,
    remediation: 'Unclassified failure; the raw message is kept on the binding. File an issue with it (class: defect).',
  };
}
