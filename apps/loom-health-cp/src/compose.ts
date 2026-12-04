// Composition root: wires stores -> registry/jobs/routing/slo -> HTTP app.
// Both main.ts (Cosmos + remote JWKS) and the tests (fakes at the Stores and
// keyResolver seams) go through here, so the tested graph is the shipped graph.

import { reconcileDicomPlacementOnce } from './jobs/dicom-placement-reconcile.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createAuthServer, type AuthServerInit } from './auth/server.js';
import { tenantHandlers } from './jobs/tenant-jobs.js';
import { fhirTenantHandlers, fhirTenantTeardownHandler, type FhirEngineHost } from './jobs/fhir-tenant-jobs.js';
import { dicomTenantHandlers, ENSURE_STORAGE_KIND, type ContentHashHost, type DicomStorageHost } from './jobs/dicom-tenant-storage.js';
import { dicomEngineHandlers, dicomEnsureKind, dicomTenantTeardownHandler, type DicomEngineHost } from './jobs/dicom-tenant-engine.js';
import { reconcileEnginesOnce } from './jobs/fhir-engine-reconcile.js';
import type { TenantArm } from './jobs/tenant-arm.js';
import type { BundleSource } from './pdp/bundles.js';
import { createApp } from './http/app.js';
import { builtinHandlers } from './jobs/builtin.js';
import { JobRunner } from './jobs/runner.js';
import { scheduleStampSelfRegistration, type StampSelfRegistration } from './registry/self-register.js';
import { SubjectLocks } from './jobs/subject-lock.js';
import { postgresRestartHandler, scheduleStampRestarts, type StampPowerDeps } from './jobs/stamp-power.js';
import { createAuthenticator, type AuthOptions } from './middleware/auth.js';
import { Registry } from './registry/registry.js';
import { RoutingPublisher } from './routing/publisher.js';
import { SloService } from './slo/aggregate.js';
import type { Stores } from './store/types.js';

export type Logger = (event: string, fields: Record<string, string | number>) => void;

export interface ComposeInput {
  stores: Stores;
  auth: AuthOptions;
  sloAvailabilityTarget: number;
  log: Logger;
  bundles?: BundleSource;
  /** PEM of the bundle signing key's public half (GET .../verification-key). Absent = 503. */
  bundleKey?: () => Promise<string>;
  now?: () => Date;
  postgresRestart?: Pick<StampPowerDeps, 'power' | 'getStampManifest'>;
  /** Registers tenant.create / tenant.destroy. */
  tenantArm?: TenantArm;
  /**
   * Registers fhir-tenant.create / .configure / .teardown. Needs `tenantArm` too, and a non-empty `pdpUrl`: without a
   * PDP every engine request is answered 503, so the kinds are not registered (they answer "unknown job kind").
   */
  fhirEngine?: { host: FhirEngineHost; pdpUrl: string };
  /** Registers dicom-tenant.ensure-storage and chains it from tenant.create (W3-2). Needs `tenantArm` too. */
  dicom?: { storage: DicomStorageHost; hashes: ContentHashHost; engine?: DicomEngineHost };
  /** Serves the SMART/OAuth routes and /api/health/auth/*. */
  authServer?: AuthServerInit;
}

export function compose(input: ComposeInput) {
  const { stores, log } = input;
  const now = input.now ?? (() => new Date());
  const registry = new Registry(stores.stamps, stores.tenants, now);
  const routing = new RoutingPublisher(stores.stamps, stores.tenants, stores.routing, now);
  const slo = new SloService(stores.stamps, stores.slo, input.sloAvailabilityTarget, now);
  const jobs = new JobRunner(
    stores.jobs,
    async (type, id) => {
      if (type === 'routing') return id === 'current';
      return (await (type === 'stamp' ? stores.stamps : stores.tenants).get(id)) !== undefined;
    },
    log,
    now,
    new SubjectLocks(stores.jobLocks, now),
  );
  for (const h of builtinHandlers({ routing })) jobs.register(h);
  // W1-8: registered only when an ARM adapter is supplied (main.ts does not pass one yet, like the tenant jobs).
  if (input.postgresRestart) {
    jobs.register(postgresRestartHandler({ stamps: stores.stamps, ...input.postgresRestart }));
  }
  const scheduleRestarts = () => scheduleStampRestarts({ stamps: stores.stamps, jobs, now });
  const authenticate = createAuthenticator(input.auth);
  // W2-2b B2c: fail CLOSED. No host, no ARM adapter, or no PDP url = no engine kinds at all.
  const fhirDeps =
    input.tenantArm && input.fhirEngine && input.fhirEngine.pdpUrl.trim() !== ''
      ? { stamps: stores.stamps, tenants: stores.tenants, arm: input.tenantArm, engine: input.fhirEngine.host, pdpUrl: input.fhirEngine.pdpUrl }
      : undefined;
  // W1-2: registered only when an ARM adapter is supplied (main.ts always passes one, #5162); without one the tenant.* kinds answer "unknown job kind".
  // #5442: with the engine configured, tenant.create chains fhir-tenant.create and tenant.destroy runs the teardown first.
  let dicomChain: { kind: string; submitEnsure: (tenantId: string, key: string) => Promise<{ jobId: string; created: boolean; kind: string }> } | undefined;
  if (input.tenantArm) {
    const fhir = fhirDeps && {
      submitCreate: async (tenantId: string, idempotencyKey: string) => {
        const { job, created } = await jobs.submit({ kind: 'fhir-tenant.create', subjectType: 'tenant', subjectId: tenantId, idempotencyKey, requestedBy: 'job:tenant.create' });
        return { jobId: job.id, created };
      },
      teardown: fhirTenantTeardownHandler(fhirDeps).run,
    };
    const dicomKind = dicomEnsureKind(input.dicom?.engine !== undefined);
    const dicom = input.dicom && {
      kind: dicomKind,
      submitEnsure: async (tenantId: string, idempotencyKey: string) => {
        // W3-4: with the engine host, ensure-engine runs the storage body itself and then delivers the engine; without it, storage only.
        const kind = dicomKind;
        const { job, created } = await jobs.submit({ kind, subjectType: 'tenant', subjectId: tenantId, idempotencyKey, requestedBy: 'job:tenant.create' });
        return { jobId: job.id, created, kind };
      },
      teardown: input.dicom?.engine
        ? dicomTenantTeardownHandler({ stamps: stores.stamps, tenants: stores.tenants, engine: input.dicom.engine }).run
        : undefined,
    };
    for (const h of tenantHandlers({ stamps: stores.stamps, tenants: stores.tenants, registry, arm: input.tenantArm, fhir, dicom })) jobs.register(h);
    dicomChain = dicom;
  }
  if (fhirDeps) for (const h of fhirTenantHandlers(fhirDeps)) jobs.register(h);
  if (input.tenantArm && input.dicom) {
    const dicomDeps = { stamps: stores.stamps, tenants: stores.tenants, arm: input.tenantArm, storage: input.dicom.storage, hashes: input.dicom.hashes };
    for (const h of dicomTenantHandlers(dicomDeps)) jobs.register(h);
    if (input.dicom.engine) for (const h of dicomEngineHandlers({ ...dicomDeps, engine: input.dicom.engine })) jobs.register(h);
  }
  // #5482 item 6: the engine drift reconciler (main.ts runs it at startup and on a timer). Absent with the engine kinds.
  const reconcileEngines = fhirDeps ? () => reconcileEnginesOnce({ ...fhirDeps, jobs, log, now }) : undefined;
  // #5627: DICOM workloads have no revision, so a placement-only deploy is detected by the annotation on each gateway (dicom-placement-reconcile.ts).
  const dicomEngine = input.dicom?.engine;
  const reconcileDicomPlacement =
    input.tenantArm && dicomEngine?.listGatewayPlacements
      ? () => reconcileDicomPlacementOnce({ stamps: stores.stamps, tenants: stores.tenants, jobs, log, now, engine: { enginePlacement: dicomEngine.enginePlacement, listGatewayPlacements: (s) => dicomEngine.listGatewayPlacements!(s) } })
      : undefined;
  const app = createApp({ authenticate, registry, jobs, routing, slo, bundles: input.bundles, bundleKey: input.bundleKey, log });
  // W1-4: the Authorization Server answers its own paths and hands everything else to the control-plane app.
  const authServer = input.authServer
    ? createAuthServer({ ...input.authServer, authenticate, tenants: stores.tenants, log, now: input.now })
    : undefined;
  const handler = authServer
    ? async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (!(await authServer.handle(req, res))) await app(req, res);
      }
    : app;
  // #5599: self-registration submits job kinds, so it is only reachable from here, after EVERY handler above is registered. main.ts
  // cannot schedule it against a half-built runner.
  const tenantArm = input.tenantArm;
  const scheduleSelfRegistration = tenantArm
    ? (cfg: StampSelfRegistration, intervalMs?: number) => scheduleStampSelfRegistration({ registry, arm: tenantArm, log, jobs }, cfg, intervalMs)
    : undefined;
  return { handler, registry, jobs, routing, slo, scheduleRestarts, reconcileEngines, reconcileDicomPlacement, scheduleSelfRegistration, dicomChain };
}
