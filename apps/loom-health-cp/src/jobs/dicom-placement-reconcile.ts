// DICOM placement reconciler (#5627). The DICOM workloads (LDAP, archive, refresher, gateway) have no config revision, so a deploy
// that only adds or changes the engines node pool left every existing tenant engine where it was: on the single system node, with
// runCommand Unschedulable again. This pass closes that: each tenant's gateway Deployment (applied LAST by ensure-engine) carries
// `loom.health/placement`; a tenant whose value differs from the placement this control plane renders gets one
// `dicom-tenant.ensure-engine`, which is idempotent and re-applies every DICOM workload with the current placement.
//
// Runs at startup and on the same timer as the FHIR reconciler (main.ts). Bounded like it: at most RECONCILE_MAX_INFLIGHT new jobs
// per pass, one idempotency key per (desired, running, day), a failed job is retried up to RECONCILE_MAX_ATTEMPTS.

import { HttpError } from '../http/errors.js';
import type { StampDoc, TenantDoc } from '../registry/types.js';
import type { Collection } from '../store/types.js';
import { ENSURE_ENGINE_KIND } from './dicom-tenant-engine.js';
import { placementTerm, type EnginePlacement } from './engine-placement.js';
import { RECONCILE_MAX_ATTEMPTS, RECONCILE_MAX_INFLIGHT } from './fhir-engine-reconcile.js';
import type { JobRunner } from './runner.js';
import { JobFailure } from './types.js';

export const DICOM_RECONCILE_REQUESTED_BY = 'system:dicom-placement-reconciler';

export interface DicomPlacementReconcileDeps {
  stamps: Collection<StampDoc>;
  tenants: Collection<TenantDoc>;
  jobs: Pick<JobRunner, 'submit' | 'retry' | 'list'>;
  engine: {
    readonly enginePlacement?: EnginePlacement;
    listGatewayPlacements(stampId: string): Promise<Array<{ tenantId: string; placement: string }>>;
  };
  log: (event: string, fields: Record<string, string | number>) => void;
  now: () => Date;
  maxInflight?: number;
  maxAttempts?: number;
}

export interface DicomPlacementPass {
  current: string[];
  submitted: string[];
  retried: string[];
  pending: string[];
  deferred: string[];
  stuck: string[];
  skipped: Array<{ tenantId: string; reason: string }>;
  unlisted: Array<{ stampId: string; reason: string }>;
}

/** `plc:<desired 16>:<running 16>:<yyyymmdd>`, inside the runner's 80-char key limit. A missing annotation is keyed as `none`. */
export function placementReconcileKey(desired: string, running: string, now: Date): string {
  return `plc:${desired.slice(0, 16)}:${(running || 'none').slice(0, 16)}:${now.toISOString().slice(0, 10).replaceAll('-', '')}`;
}

function codeOf(e: unknown): string {
  if (e instanceof JobFailure) return e.code;
  if (e instanceof HttpError) return `http_${e.status}`;
  return e instanceof Error ? e.name : 'unknown';
}

export async function reconcileDicomPlacementOnce(d: DicomPlacementReconcileDeps): Promise<DicomPlacementPass> {
  const max = d.maxInflight ?? RECONCILE_MAX_INFLIGHT;
  const maxAttempts = d.maxAttempts ?? RECONCILE_MAX_ATTEMPTS;
  const desired = placementTerm(d.engine.enginePlacement);
  const out: DicomPlacementPass = { current: [], submitted: [], retried: [], pending: [], deferred: [], stuck: [], skipped: [], unlisted: [] };
  let inflight = (await d.jobs.list()).filter((j) => j.kind === ENSURE_ENGINE_KIND && j.requestedBy === DICOM_RECONCILE_REQUESTED_BY && (j.state === 'queued' || j.state === 'running')).length;
  const tenants = await d.tenants.list(500);
  for (const stamp of await d.stamps.list(500)) {
    const onStamp = tenants.filter((t) => t.stampId === stamp.id);
    if (onStamp.length === 0) continue;
    if (stamp.status !== 'healthy') {
      out.unlisted.push({ stampId: stamp.id, reason: `stamp_${stamp.status}` });
      continue;
    }
    let listed;
    try {
      listed = await d.engine.listGatewayPlacements(stamp.id);
    } catch (e) {
      out.unlisted.push({ stampId: stamp.id, reason: codeOf(e) });
      d.log('dicom_placement.list_failed', { stamp: stamp.id, code: codeOf(e) });
      continue;
    }
    const byTenant = new Map(listed.map((l) => [l.tenantId, l.placement]));
    for (const t of onStamp) {
      const running = byTenant.get(t.id);
      if (running === undefined) continue; // no DICOM gateway: delivering one is tenant.create / ensure-engine's job, not a reconcile's
      if (t.status !== 'active') {
        out.skipped.push({ tenantId: t.id, reason: `tenant_${t.status}` });
        continue;
      }
      if ((running || 'none') === desired) {
        out.current.push(t.id);
        continue;
      }
      try {
        if (inflight >= max) {
          out.deferred.push(t.id);
          continue;
        }
        const { job, created } = await d.jobs.submit({
          kind: ENSURE_ENGINE_KIND,
          subjectType: 'tenant',
          subjectId: t.id,
          idempotencyKey: placementReconcileKey(desired, running, d.now()),
          input: {},
          requestedBy: DICOM_RECONCILE_REQUESTED_BY,
        });
        if (created) {
          inflight++;
          out.submitted.push(t.id);
          d.log('dicom_placement.submitted', { tenant: t.id, jobId: job.id, desired: desired.slice(0, 12), running: (running || 'none').slice(0, 12) });
        } else if (job.state === 'queued' || job.state === 'running') {
          out.pending.push(t.id);
        } else if (job.state === 'failed' && job.attempts < maxAttempts) {
          try {
            await d.jobs.retry(job.id);
            inflight++;
            out.retried.push(t.id);
          } catch (e) {
            if (!(e instanceof HttpError && e.status === 409)) throw e;
            out.pending.push(t.id);
          }
        } else {
          out.stuck.push(t.id);
          d.log('dicom_placement.stuck', { tenant: t.id, jobId: job.id, state: job.state, attempts: job.attempts });
        }
      } catch (e) {
        out.skipped.push({ tenantId: t.id, reason: codeOf(e) });
        d.log('dicom_placement.skipped', { tenant: t.id, reason: codeOf(e) });
      }
    }
  }
  d.log('dicom_placement.pass', { current: out.current.length, submitted: out.submitted.length, retried: out.retried.length, pending: out.pending.length, deferred: out.deferred.length, stuck: out.stuck.length, skipped: out.skipped.length, unlisted: out.unlisted.length });
  return out;
}
