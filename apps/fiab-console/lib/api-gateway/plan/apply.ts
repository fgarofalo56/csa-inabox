/**
 * apply(): the only code path that writes a gateway on behalf of a plan (ADR-002). See plan.ts for the
 * module contract, order of checks and mutation table.
 */
import type { ApiplaneRepo, PlanDoc, RunDoc, StepResult, PlanStep, ApiplaneDoc } from '../types';
import type { GatewayDoc } from '../registry/types';
import { plan as planFn, resourceKey } from './plan';
import { acquireWriteLock, releaseWriteLock, renewWriteLock, type LockRepo } from './lease';
import { boundError, observeResources, type ApimClientLike, type ObservedResource, type StepRegistry } from './registry';
import { rollback } from './rollback';

export interface EngineDeps {
  /** The `apiplane-plans` container (plans and runs). */
  repo: ApiplaneRepo<ApiplaneDoc>;
  /** Write locks (same container) through a repo with atomic create and holder-conditional replace; no fallback exists. */
  locks: LockRepo;
  gateways: { get(tenantId: string, id: string): Promise<GatewayDoc | undefined> };
  clientFor(gateway: GatewayDoc): ApimClientLike;
  registry: StepRegistry;
  /** Current environment fingerprint + applied-state version for the plan's gateway/owner. */
  context(gateway: GatewayDoc, plan: PlanDoc): Promise<{ environmentFingerprint: string; appliedVersion: number }>;
  now(): number;
  newId(): string;
  sleep(ms: number): Promise<void>;
  env?: Record<string, string | undefined>;
  /** Write-lock lease, renewed before every step. Default 10 min. */
  leaseTtlMs?: number;
  /** Pause between the two post-write read-backs. Default 2 s. */
  settleMs?: number;
}

export interface ApplyRequest {
  tenantId: string;
  /** Required: apply never plans implicitly. */
  planId?: string;
  /** Digest the reviewer saw; when given it must equal the stored plan digest. */
  reviewedDigest?: string;
  actor: string;
}

export type ApplyErrorCode =
  | 'disabled' | 'planRequired' | 'planNotFound' | 'planConsumed' | 'gatewayNotFound' | 'observeMode' | 'noWriteAccess'
  | 'locked' | 'stalePlan' | 'existsRefused' | 'stepFailed' | 'lockLost';

export type ApplyOutcome =
  | { ok: true; run: RunDoc }
  | { ok: false; status: number; code: ApplyErrorCode; message: string; run?: RunDoc; interrupted?: boolean };

const fail = (status: number, code: ApplyErrorCode, message: string, extra: Partial<Extract<ApplyOutcome, { ok: false }>> = {}): ApplyOutcome =>
  ({ ok: false, status, code, message, ...extra });

class StepRefusal extends Error {
  constructor(public readonly code: 'existsRefused' | 'stepFailed', message: string) {
    super(message);
  }
}

const plansRepo = (d: EngineDeps) => d.repo as ApiplaneRepo<PlanDoc>;
const runsRepo = (d: EngineDeps) => d.repo as ApiplaneRepo<RunDoc>;
const locksRepo = (d: EngineDeps) => d.locks;

export const planeEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  (env.LOOM_APIPLANE_ENABLED ?? 'true').toLowerCase() !== 'false';

/** Expected state of a written resource: it exists, and (XML-bearing types) holds the digest the plan promised. */
function matches(step: PlanStep, r: ObservedResource): boolean {
  if (!r.exists) return false;
  const want = step.facets['contentSha256'];
  return typeof want !== 'string' || r.contentSha256 === want;
}

/**
 * Never trust a write's status code. A policy fragment PUT can answer 201 and the fragment then 404s
 * (async drop, W0-RECEIPT section 2): read back, wait, read back again. Both reads must show the
 * resource, with the promised content digest where there is one.
 */
async function readBack(deps: EngineDeps, c: ApimClientLike, step: PlanStep): Promise<void> {
  const h = deps.registry.stepType(step.resourceType).handler;
  const key = resourceKey(step.resourceType, step.name);
  const first = await h.read(c, step.name);
  if (!matches(step, first)) {
    throw new StepRefusal('stepFailed', `${key} was not readable with the expected content after the write (the gateway did not keep it).`);
  }
  await deps.sleep(deps.settleMs ?? 2000);
  const second = await h.read(c, step.name);
  if (!matches(step, second)) {
    throw new StepRefusal('stepFailed', `${key} was readable right after the write but not after ${deps.settleMs ?? 2000} ms (the gateway dropped it).`);
  }
}

async function executeStep(
  deps: EngineDeps, c: ApimClientLike, step: PlanStep, plan: PlanDoc, runId: string,
): Promise<StepResult> {
  const h = deps.registry.stepType(step.resourceType).handler;
  const key = resourceKey(step.resourceType, step.name);
  const base = { stepId: step.id, resourceId: key, resourceType: step.resourceType, name: step.name, runId };
  const ctx = deps.registry.handlerContext();
  // Existence re-read for EVERY step: the plan is a review artifact, the gateway is the truth at write time.
  const cur = await h.read(c, step.name);

  if (step.action === 'noop') {
    if (step.found && !cur.exists) throw new StepRefusal('stepFailed', `${key} existed when the plan was made and is gone now.`);
    return { ...base, outcome: step.found ? 'found' : 'skipped' };
  }
  if (step.action === 'create') {
    if (cur.exists) {
      throw new StepRefusal('existsRefused', `${key} was planned as a create but already exists on the gateway; it was not overwritten. Re-plan to review it.`);
    }
    try {
      // create-only PUT (If-None-Match: *): a foreign object that appeared after the read above answers 412.
      await c.createOnly(() => h.write(c, step, ctx));
      await readBack(deps, c, step);
    } catch (e) {
      if ((e as { status?: unknown } | null)?.status === 412) {
        // Someone else created it between our read and our PUT. It is NOT ours: never recorded as created, so rollback cannot delete it.
        throw new StepRefusal('existsRefused', `${key} was created by someone else while this run was writing (the create-only PUT was refused, 412); it was not overwritten. Re-plan to review it.`);
      }
      // The create may have landed before the failure; this run held the lock and saw it absent, so it is this run's.
      const landed = await h.read(c, step.name).catch(() => ({ exists: false }) as ObservedResource);
      if (landed.exists) throw Object.assign(e instanceof Error ? e : new Error(String(e)), { createdBeforeFailure: true });
      throw e;
    }
    return { ...base, outcome: 'created' };
  }
  if (step.action === 'update') {
    if (!cur.exists) throw new StepRefusal('stepFailed', `${key} was planned as an update but no longer exists.`);
    if (!plan.priorOwnership.includes(key)) throw new StepRefusal('stepFailed', `${key} is not owned by this plane and will not be modified.`);
    await h.write(c, step, ctx);
    await readBack(deps, c, step);
    return { ...base, outcome: 'updated' };
  }
  // delete
  if (!plan.priorOwnership.includes(key)) throw new StepRefusal('stepFailed', `${key} is not owned by this plane and will not be deleted.`);
  if (!cur.exists) return { ...base, outcome: 'skipped' };
  await h.remove(c, step.name);
  const after = await h.read(c, step.name);
  if (after.exists) throw new StepRefusal('stepFailed', `${key} was deleted but is still readable on the gateway.`);
  return { ...base, outcome: 'deleted' };
}

function ownershipOf(prior: string[], results: StepResult[], rolledBack: Set<string> = new Set()): string[] {
  const set = new Set(prior);
  for (const r of results) {
    if (r.outcome === 'created' && !rolledBack.has(r.resourceId)) set.add(r.resourceId);
    if (r.outcome === 'deleted') set.delete(r.resourceId);
  }
  return [...set].sort();
}

export async function apply(deps: EngineDeps, req: ApplyRequest): Promise<ApplyOutcome> {
  if (!planeEnabled(deps.env)) return fail(503, 'disabled', 'The API Gateway Plane is switched off (LOOM_APIPLANE_ENABLED=false).');
  if (!req.planId) return fail(409, 'planRequired', 'Apply needs a reviewed plan id; it never plans implicitly.');

  const plan = await plansRepo(deps).get(req.tenantId, req.planId);
  if (!plan || !['publishPlan', 'unpublishPlan', 'deploymentPlan'].includes(plan.docType)) return fail(404, 'planNotFound', `Plan ${req.planId} was not found.`);
  if (plan.status !== 'planned') return fail(409, 'planConsumed', `Plan ${plan.id} was already used (${plan.status}); create a new plan.`);
  if (req.reviewedDigest !== undefined && req.reviewedDigest !== plan.digest) {
    return fail(409, 'stalePlan', 'The plan changed after it was reviewed. Review the current plan.');
  }

  const gateway = await deps.gateways.get(req.tenantId, plan.gatewayId);
  if (!gateway) return fail(404, 'gatewayNotFound', `Gateway ${plan.gatewayId} is not registered.`);
  if (gateway.managementMode !== 'manage') {
    return fail(409, 'observeMode', `Gateway ${gateway.displayName} is in observe mode; switch it to manage before applying changes.`);
  }
  if (!gateway.access.canWrite) {
    return fail(403, 'noWriteAccess', `The Console identity cannot write to ${gateway.displayName}; see the gateway record for the role to grant.`);
  }

  const runId = `run-${deps.newId()}`;
  const ttlMs = deps.leaseTtlMs ?? 10 * 60_000;
  const lease = { tenantId: req.tenantId, gatewayId: gateway.id, runId, holder: req.actor, ttlMs, now: deps.now };
  const got = await acquireWriteLock(locksRepo(deps), lease);
  if (!got.ok) {
    return fail(409, 'locked', got.reason === 'interrupted'
      ? `A previous run (${got.lock.runId}) on this gateway was interrupted and still holds the write lock. Confirm its worker has stopped and run recovery.`
      : `Another run (${got.lock.runId}) holds the write lock on this gateway until ${got.lock.expiresAt}.`,
    { interrupted: got.reason === 'interrupted' });
  }

  const client = deps.clientFor(gateway);
  // From here the lock is released on every normal exit. An unexpected throw leaves it held (interrupted) on purpose.

  // --- digest check: re-read the gateway, re-plan from the stored desired state, compare ---
  const cx = await deps.context(gateway, plan);
  const observed = await observeResources(client, deps.registry, plan.desired);
  const fresh = planFn({
    gatewayId: plan.gatewayId, kind: plan.kind, ownerKey: plan.ownerKey, desired: plan.desired, observed,
    priorOwnership: plan.priorOwnership, environmentFingerprint: cx.environmentFingerprint, appliedVersion: cx.appliedVersion,
  }, deps.registry);
  if (fresh.digest !== plan.digest) {
    await releaseWriteLock(locksRepo(deps), req.tenantId, gateway.id, runId);
    return fail(409, 'stalePlan', 'The gateway or its environment changed since this plan was reviewed. Nothing was written; re-plan and review again.');
  }

  const startedAt = new Date(deps.now()).toISOString();
  const run: RunDoc = {
    id: runId, tenantId: req.tenantId, docType: plan.kind === 'deployment' ? 'deploymentRun' : 'publishRun',
    planId: plan.id, gatewayId: gateway.id, ownerKey: plan.ownerKey, state: 'running', results: [],
    ownership: [...plan.priorOwnership].sort(), startedAt, startedBy: req.actor,
  };
  await runsRepo(deps).upsert(run);

  let failure: { status: number; code: ApplyErrorCode; message: string } | undefined;
  for (const step of plan.steps) {
    if (!(await renewWriteLock(locksRepo(deps), lease))) {
      failure = { status: 409, code: 'lockLost', message: 'The write lock was lost during the run; stopping before the next step.' };
      break;
    }
    try {
      run.results.push(await executeStep(deps, client, step, plan, runId));
    } catch (e) {
      const key = resourceKey(step.resourceType, step.name);
      const landed = (e as { createdBeforeFailure?: boolean }).createdBeforeFailure === true;
      run.results.push({
        stepId: step.id, resourceId: key, resourceType: step.resourceType, name: step.name, runId,
        outcome: landed ? 'created' : 'failed', error: boundError(e),
      });
      const refusal = e instanceof StepRefusal ? e : undefined;
      failure = {
        status: refusal?.code === 'existsRefused' ? 409 : 502,
        code: refusal?.code ?? 'stepFailed',
        message: `Step ${key} failed: ${boundError(e)}`,
      };
    }
    run.ownership = ownershipOf(plan.priorOwnership, run.results);
    await runsRepo(deps).upsert(run);
    if (failure) break;
  }

  if (!failure) {
    run.state = 'succeeded';
    run.finishedAt = new Date(deps.now()).toISOString();
    await runsRepo(deps).upsert(run);
    await plansRepo(deps).upsert({ ...plan, status: 'applied' });
    await releaseWriteLock(locksRepo(deps), req.tenantId, gateway.id, runId);
    return { ok: true, run };
  }

  // Failure: reverse what THIS run created, report what remains.
  const report = await rollback({ client, registry: deps.registry }, run);
  const gone = new Set(report.deleted);
  run.rollback = report;
  run.error = failure.message;
  run.ownership = ownershipOf(plan.priorOwnership, run.results, gone);
  const created = run.results.some((r) => r.outcome === 'created');
  run.state = !created ? 'failed' : report.remaining.length === 0 ? 'rolledBack' : 'rollbackPartial';
  run.finishedAt = new Date(deps.now()).toISOString();
  await runsRepo(deps).upsert(run);
  await plansRepo(deps).upsert({ ...plan, status: 'failed' });
  await releaseWriteLock(locksRepo(deps), req.tenantId, gateway.id, runId);
  return fail(failure.status, failure.code, failure.message, { run });
}
