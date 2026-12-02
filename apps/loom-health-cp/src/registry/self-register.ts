// Stamp self-registration (#5377). The control plane writes its own stamp into its own registry on start:
// create-if-absent, then `creating` -> `healthy` once the stamp deployment record reads back through ARM.
//
// Why this exists: nothing else calls POST /api/health/stamps, so the registry was empty and the Console
// provisioner stopped at `no-stamp` (it places a tenant only on a `healthy` stamp).
//
// What "healthy" is based on: `TenantArm.getStampManifest` finds the `lhds-stamp-<id>` deployment in the
// stamp resource group WITH its `stamp` outputs. That is the same read tenant.create makes first, so a
// stamp is marked healthy exactly when the next step can resolve it. It is evidence the stamp deployed and
// that this identity can read it. It is NOT a probe of the engines or the ingress; those are the SLO
// service's job. If the read cannot be made (403, 404, no outputs, ARM down) the stamp stays `creating`
// and the failure is logged and retried; nothing is asserted.

import { createHash, randomBytes } from 'node:crypto';
import { ConfigError, type Cloud } from '../config.js';
import type { JobRunner } from '../jobs/runner.js';
import { HttpError } from '../http/errors.js';
import { ArmError, stampResourceGroup, type TenantArm } from '../jobs/tenant-arm.js';
import { authoredMessage, logSafe, publicErrorMessage } from '../safe-error.js';
import type { Registry } from './registry.js';
import type { TenantDoc } from './types.js';
import { SLUG, StampCreateSchema } from './types.js';

export interface StampSelfRegistration {
  id: string;
  cloud: Cloud;
  region: string;
  class: 'S' | 'M' | 'L';
  baseUrl: string;
}

const ACTOR = 'system:self-register';
const VARS = ['LOOM_HEALTH_CP_STAMP_ID', 'LOOM_HEALTH_CP_STAMP_REGION', 'LOOM_HEALTH_CP_STAMP_CLASS', 'LOOM_HEALTH_CP_STAMP_BASE_URL'] as const;

/** undefined = LOOM_HEALTH_CP_STAMP_ID unset (self-registration off). A partial set is a startup error naming the rest. */
export function loadStampSelfRegistration(cloud: Cloud, env: NodeJS.ProcessEnv = process.env): StampSelfRegistration | undefined {
  const v = (n: string): string => (env[n] ?? '').trim();
  if (!v(VARS[0])) {
    const stray = VARS.slice(1).filter((n) => v(n));
    if (stray.length > 0) throw new ConfigError(`${stray.join(', ')} set without LOOM_HEALTH_CP_STAMP_ID`);
    return undefined;
  }
  const missing = VARS.filter((n) => !v(n));
  if (missing.length > 0) throw new ConfigError(`stamp self-registration needs ${missing.join(', ')}`);
  const cfg = {
    id: v(VARS[0]),
    cloud,
    region: v(VARS[1]),
    class: v(VARS[2]).toUpperCase(),
    baseUrl: v(VARS[3]),
  };
  const parsed = StampCreateSchema.safeParse({ ...cfg, displayName: cfg.id });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ConfigError(`LOOM_HEALTH_CP_STAMP_* is invalid at ${first?.path.join('.') || 'body'}`);
  }
  if (!SLUG.test(cfg.id)) throw new ConfigError('LOOM_HEALTH_CP_STAMP_ID is malformed');
  return { id: cfg.id, cloud, region: cfg.region, class: parsed.data.class, baseUrl: cfg.baseUrl };
}

/**
 * Invariant (#5591): the token audience base (LOOM_HEALTH_CP_FHIR_BASE_URL) and the stamp base (LOOM_HEALTH_CP_STAMP_BASE_URL) are
 * ONE value. Tokens carry aud = <FHIR base>/<tenant>/fhir; engines and the PDP bundle carry <stamp base>/<tenant>/fhir; a difference
 * means every token is denied audience-mismatch. This stamp serves the FHIR edge in the same deployment, so refuse to start naming
 * both values rather than mint tokens that cannot validate. Off when self-registration is off (no stamp base to compare).
 */
export function assertStampBaseMatchesTokenAudience(stamp: StampSelfRegistration | undefined, fhirEdgeBase: string): void {
  if (!stamp || sameBase(stamp.baseUrl, fhirEdgeBase)) return;
  throw new ConfigError(
    `LOOM_HEALTH_CP_FHIR_BASE_URL (${fhirEdgeBase}) and LOOM_HEALTH_CP_STAMP_BASE_URL (${stamp.baseUrl}) differ: tokens would carry an audience the engines do not accept (audience-mismatch). Set both to the same FHIR base.`,
  );
}

export type SelfRegisterOutcome = 'created_pending' | 'healthy' | 'already_healthy' | 'left_alone' | 'pending' | 'base_reconciled';
type Log = (event: string, fields: Record<string, string | number>) => void;

export interface SelfRegisterDeps {
  registry: Registry;
  arm: TenantArm;
  log: Log;
  /** Submits the follow-up jobs of a base-URL reconcile. Absent: the registry is still corrected and the skipped follow-up is logged. */
  jobs?: Pick<JobRunner, 'submit'> & Partial<Pick<JobRunner, 'kinds'>>;
}

/** The stamp base the token audience is built from, compared without a trailing slash. */
export function sameBase(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

/**
 * #5591: a stamp's baseUrl is what the engines' HAPI_FHIR_SERVER_ADDRESS and the PDP bundle bases are built from, while the token
 * `aud` comes from this process's env. Create-if-absent left the registry on the first value after the Front Door switch, so every
 * token was denied audience-mismatch. Correct the record, then make it take effect with no operator step: republish routing and
 * re-ensure each tenant engine on THIS stamp through the job system (TENANT_ENGINE_GROUP serialization, never a direct engine call).
 */
async function reconcileBase(d: SelfRegisterDeps, cfg: StampSelfRegistration, before: string, version: string): Promise<boolean> {
  // #5599: DEFER, never write-then-skip. A runner without fhir-tenant.create (engine host off: deploy-health's phase-1 CP revision has no
  // LOOM_HEALTH_CP_FHIR_IMAGE) cannot re-ensure the engines. Writing the base first would make the next revision (engine host on) see equal
  // bases and do nothing, losing the re-ensure for good. So with active tenants and the kind missing, change nothing here: the registry keeps
  // the old base, and so does routing (publishRouting rebuilds from the registry), until the revision that CAN re-ensure performs the whole
  // reconcile. With no active tenants there is nothing to re-ensure, so the write below is safe.
  const kinds = d.jobs?.kinds?.();
  if (d.jobs && kinds && !kinds.includes('fhir-tenant.create')) {
    let active: number | undefined;
    try {
      active = (await d.registry.listTenants()).filter((t) => t.stampId === cfg.id && t.status === 'active').length;
    } catch (e) {
      d.log('stamp.base_reconcile_followup_failed', { stamp: cfg.id, step: 'listTenants', error: logSafe(publicErrorMessage(e, 'unexpected error'), 200) });
    }
    if (active === undefined || active > 0) {
      d.log('stamp.base_reconcile_deferred', { stamp: cfg.id, missingKind: 'fhir-tenant.create', activeTenants: active ?? -1, reason: 'the FHIR engine host is off on this revision; the registry base is NOT written so a revision with the engine host performs the whole reconcile' });
      return false;
    }
  }
  await d.registry.updateStamp(cfg.id, { baseUrl: cfg.baseUrl }, ACTOR);
  d.log('stamp.base_reconciled', { stamp: cfg.id, before: logSafe(before, 200), after: logSafe(cfg.baseUrl, 200) });
  if (!d.jobs) {
    d.log('stamp.base_reconcile_followup_skipped', { stamp: cfg.id, reason: 'no job runner: routing needs a manual publish; the engine drift reconciler re-applies engines' });
    return true;
  }
  // The key names both values AND the stamp record version read before the update, so neither A -> B -> A nor a later repeat of the
  // same A -> B is a replay of an earlier succeeded job. (Routing is republished by every healthy pass, see publishRouting.)
  const key = `base-${createHash('sha256').update(`${before}>${cfg.baseUrl}@${version}`).digest('hex').slice(0, 16)}`;
  let onStamp: TenantDoc[] = [];
  try {
    onStamp = (await d.registry.listTenants()).filter((t) => t.stampId === cfg.id);
  } catch (e) {
    d.log('stamp.base_reconcile_followup_failed', { stamp: cfg.id, step: 'listTenants', error: logSafe(publicErrorMessage(e, 'unexpected error'), 200) });
  }
  const tenants = onStamp.filter((t) => {
    if (t.status === 'active') return true;
    d.log('stamp.base_reconcile_tenant_skipped', { stamp: cfg.id, tenant: t.id, status: t.status });
    return false;
  });
  for (const t of tenants) {
    try {
      const { job, created } = await d.jobs.submit({ kind: 'fhir-tenant.create', subjectType: 'tenant', subjectId: t.id, idempotencyKey: key, requestedBy: ACTOR });
      d.log('stamp.base_reconcile_ensure', { stamp: cfg.id, tenant: t.id, jobId: job.id, created: created ? 1 : 0 });
    } catch (e) {
      // Not fatal: the engine drift reconciler re-applies any engine whose revision (it includes this env) differs.
      d.log('stamp.base_reconcile_followup_failed', { stamp: cfg.id, tenant: t.id, step: 'fhir-tenant.create', error: logSafe(publicErrorMessage(e, 'unexpected error'), 200) });
    }
  }
  return true;
}

/**
 * Routing has no drift reconciler, so a crash between the registry update and the job submits would leave the map stale for good (the next
 * start sees equal bases). Every pass that ends with a healthy stamp therefore republishes it; routing.publish rebuilds from the registries,
 * so it is idempotent. The key is unique per pass so the runner never replays an old job.
 */
async function publishRouting(d: SelfRegisterDeps, cfg: StampSelfRegistration): Promise<void> {
  if (!d.jobs) return;
  try {
    await d.jobs.submit({ kind: 'routing.publish', subjectType: 'routing', subjectId: 'current', idempotencyKey: `selfreg-routing-${Date.now()}-${randomBytes(3).toString('hex')}`, requestedBy: ACTOR });
  } catch (e) {
    d.log('stamp.base_reconcile_followup_failed', { stamp: cfg.id, step: 'routing.publish', error: logSafe(publicErrorMessage(e, 'unexpected error'), 200) });
  }
}

/** One pass. Idempotent; safe on concurrent replicas. Throws only for a failure the caller should log and retry. */
export async function ensureStampRegistered(d: SelfRegisterDeps, cfg: StampSelfRegistration): Promise<SelfRegisterOutcome> {
  const outcome = await registerPass(d, cfg);
  if (outcome === 'healthy' || outcome === 'already_healthy' || outcome === 'base_reconciled') await publishRouting(d, cfg);
  return outcome;
}

async function registerPass(d: SelfRegisterDeps, cfg: StampSelfRegistration): Promise<SelfRegisterOutcome> {
  let created = false;
  let stamp;
  try {
    stamp = await d.registry.getStamp(cfg.id);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
    try {
      stamp = await d.registry.createStamp({ id: cfg.id, displayName: cfg.id, cloud: cfg.cloud, region: cfg.region, class: cfg.class, baseUrl: cfg.baseUrl }, ACTOR);
      created = true;
    } catch (ce) {
      // A concurrent replica created it first: that is success.
      if (!(ce instanceof HttpError && ce.status === 409)) throw ce;
      stamp = await d.registry.getStamp(cfg.id);
    }
  }
  // A paused / draining / evacuated stamp is an operator's: not touched at all.
  let reconciled = false;
  if (!created && (stamp.status === 'healthy' || stamp.status === 'creating') && !sameBase(stamp.baseUrl, cfg.baseUrl)) {
    reconciled = await reconcileBase(d, cfg, stamp.baseUrl, stamp._etag ?? stamp.updatedAt);
  }
  if (stamp.status === 'healthy') return reconciled ? 'base_reconciled' : 'already_healthy';
  if (stamp.status !== 'creating') return 'left_alone';

  const rg = stampResourceGroup(cfg.id, cfg.region);
  const lookup = await d.arm.getStampManifest(rg, cfg.id);
  if (lookup.state !== 'found') {
    d.log('stamp.self_register_unconfirmed', { stamp: cfg.id, rg, state: lookup.state });
    return created ? 'created_pending' : 'pending';
  }
  try {
    await d.registry.updateStamp(cfg.id, { status: 'healthy' }, ACTOR);
  } catch (e) {
    // Another replica (or an operator) moved it first: only a stamp that is no longer `creating` is accepted as done.
    if (!(e instanceof HttpError && e.status === 409)) throw e;
    const now = await d.registry.getStamp(cfg.id);
    if (now.status === 'creating') throw e;
  }
  return 'healthy';
}

/** Run at startup and on a timer until the stamp is confirmed; failures are logged (ids and status codes) and retried, never thrown. */
export function scheduleStampSelfRegistration(
  d: SelfRegisterDeps,
  cfg: StampSelfRegistration,
  intervalMs = 30_000,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const run = async (): Promise<void> => {
    try {
      const outcome = await ensureStampRegistered(d, cfg);
      d.log('stamp.self_register', { stamp: cfg.id, outcome });
      if (outcome !== 'created_pending' && outcome !== 'pending') stop();
    } catch (e) {
      const fields: Record<string, string | number> = { stamp: cfg.id };
      if (e instanceof ArmError) {
        fields.status = e.status;
        fields.code = logSafe(e.code, 80);
        fields.op = logSafe(e.op, 80);
      } else if (e instanceof HttpError) {
        fields.status = e.status;
        fields.error = logSafe(authoredMessage(e));
      } else {
        fields.error = logSafe(publicErrorMessage(e, 'unexpected error'));
      }
      d.log('stamp.self_register_error', fields);
    }
  };
  void run();
  timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  return stop;
}
