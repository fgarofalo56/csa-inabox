/**
 * `governance-scan` scheduler job: loads a binding by id (ScheduleDoc.itemRef.id) for the schedule's
 * tenant, runs it, persists the folded binding with the etag lease, and maps the outcome onto the
 * scheduler's TriggerResult. Dependencies are injectable; the defaults are the real Cosmos store and
 * the real Purview scan plane.
 */
import { bindingId, defaultBindingStore, upsertBinding, type BindingDocStore } from '../binding-store';
import { bindingLedger } from './cost-guard';
import { createRealScanPlane } from './scan-rest';
import { runScanForBinding, type ScanDeps } from './run-scan';
import type { GovernanceBinding } from '../types';

export interface GovernanceScanJobResult {
  status: 'running' | 'succeeded' | 'failed';
  runId?: string;
  exitValue?: string;
  error?: string;
}

/** Merge ONLY what a scan run owns onto the freshly-read doc, so a concurrent enroll edit is not clobbered. */
function foldScanState(result: GovernanceBinding) {
  return (cur: GovernanceBinding | null): GovernanceBinding => {
    if (!cur) return result;
    const { error: _e, ...rest } = cur;
    return { ...rest, scans: result.scans, observed: result.observed, drift: result.drift, ...(result.error ? { error: result.error } : {}) };
  };
}

export async function runGovernanceScanJob(
  tenantId: string,
  bindingRef: string,
  deps: { store?: BindingDocStore; scan?: Partial<ScanDeps> } = {},
): Promise<GovernanceScanJobResult> {
  if (!bindingRef) return { status: 'failed', error: 'itemRef.id (the binding id) is required for a governance-scan job' };
  const store = deps.store ?? await defaultBindingStore();
  const current = await store.read(bindingRef.startsWith('gb-') ? bindingRef : bindingId(tenantId, bindingRef), tenantId);
  if (!current) return { status: 'failed', error: `binding ${bindingRef} not found for this tenant` };
  const out = await runScanForBinding(current, { plane: createRealScanPlane(), ledger: bindingLedger(store), ...deps.scan });
  if (out.status === 'skipped') {
    if (out.reason === 'paused') await upsertBinding(store, tenantId, current.backingResourceId, foldScanState(out.binding));
    // A skip is not a failure and not a success: the exit value says why (never a green "scanned").
    return { status: 'succeeded', exitValue: `skipped: ${out.reason} (${out.detail})` };
  }
  await upsertBinding(store, tenantId, current.backingResourceId, foldScanState(out.binding));
  const failed = out.results.filter((r) => r.status === 'failed');
  const summary = out.results.map((r) => `${r.scanName}=${r.status}${r.discoveredAssets !== undefined ? `(${r.discoveredAssets} assets)` : r.assetCountNote ? `(${r.assetCountNote})` : ''}`).join('; ');
  if (failed.length) {
    return { status: 'failed', error: failed.map((r) => `${r.scanName}: [${r.failure?.class}] ${r.failure?.remediation}`).join(' | ').slice(0, 400), exitValue: summary };
  }
  const running = out.results.find((r) => r.status === 'running');
  return { status: running ? 'running' : 'succeeded', runId: running?.runId ?? out.results.find((r) => r.runId)?.runId, exitValue: summary };
}
