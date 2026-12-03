import { createServer } from 'node:http';
import { loadAuthServerConfig } from './auth/config.js';
import { authServerInitFromConfig } from './auth/wire.js';
import { compose } from './compose.js';
import { ConfigError, loadConfig } from './config.js';
import { CollectionBundleSource, FileBundleSource } from './pdp/bundles.js';
import { bundleSignerFromConfig } from './pdp/bundle-key.js';
import { verificationKeyPem } from './pdp/bundle-sign.js';
import { authOptionsFromConfig } from './middleware/auth.js';
import { createCosmosStores } from './store/cosmos.js';
import { authoredMessage } from './safe-error.js';
import { DefaultAzureCredential } from '@azure/identity';
import { loadIngressCertConfig, scheduleIngressCert } from './tls/ingress-cert.js';
import { StampIngressTrust } from './tls/stamp-trust.js';
import { loadTenantArmConfig, tenantArmFromConfig } from './jobs/tenant-arm-config.js';
import { dicomHostsFromConfig } from './jobs/dicom-tenant-storage.js';
import { dicomEngineHostFromConfig, loadDicomEngineConfig } from './jobs/dicom-tenant-host.js';
import { fhirEngineHostFromConfig, loadFhirEngineConfig } from './jobs/fhir-engine-config.js';
import { assertStampBaseMatchesTokenAudience, loadStampSelfRegistration } from './registry/self-register.js';
import { scheduleEngineReconcile } from './jobs/fhir-engine-reconcile.js';

// One JSON line per event. Fields are ids, counts and status codes only: no
// tokens, no request bodies, no clinical data.
function log(event: string, fields: Record<string, string | number>): void {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n');
}

function main(): void {
  let cfg;
  let authCfg;
  let tenantCfg;
  let tlsCfg;
  let stampCfg;
  let engineCfg;
  let dicomCfg;
  try {
    cfg = loadConfig();
    authCfg = loadAuthServerConfig(cfg.cloud);
    tenantCfg = loadTenantArmConfig(cfg.cloud);
    tlsCfg = loadIngressCertConfig(cfg.cloud);
    stampCfg = loadStampSelfRegistration(cfg.cloud);
    assertStampBaseMatchesTokenAudience(stampCfg, authCfg.fhirEdgeBase);
    engineCfg = loadFhirEngineConfig(cfg.cloud);
    dicomCfg = loadDicomEngineConfig(cfg.cloud);
  } catch (e) {
    process.stderr.write(`loom-health-cp: ${e instanceof ConfigError ? authoredMessage(e) : 'invalid configuration'}\n`);
    process.exit(1);
  }
  let bundleSigner;
  try {
    bundleSigner = bundleSignerFromConfig(cfg);
  } catch (e) {
    process.stderr.write(`loom-health-cp: ${e instanceof ConfigError ? authoredMessage(e) : 'invalid configuration'}\n`);
    process.exit(1);
  }
  const stores = createCosmosStores(cfg);
  const tenantArm = tenantArmFromConfig(tenantCfg, cfg.authorityHost);
  // W2-2b B2c: the per-tenant FHIR engine host (ARM runCommand). Off without its images AND the PDP url.
  let fhirEngine;
  let fhirEngineHost;
  if (engineCfg && cfg.pdpUrl) {
    fhirEngineHost = fhirEngineHostFromConfig(engineCfg, tenantCfg, cfg.authorityHost, { stamps: stores.stamps, tenants: stores.tenants, arm: tenantArm });
    fhirEngine = { host: fhirEngineHost, pdpUrl: cfg.pdpUrl };
  } else {
    log('fhir_engine.disabled', { reason: !engineCfg ? 'LOOM_HEALTH_CP_FHIR_IMAGE and LOOM_HEALTH_CP_PG_CLIENT_IMAGE unset' : 'LOOM_HEALTH_CP_PDP_URL unset (an engine without a PDP answers 503)' });
  }
  // W3-4: the per-tenant DICOM engine. OFF unless all three digest-pinned DICOM images are set (and the FHIR host exists: it provides the PG runner
  // and the pg client image). The deploy sets them only once the archive image carries the PostgreSQL Entra datasource plugin.
  let dicomEngineHost;
  if (fhirEngineHost && engineCfg && dicomCfg) {
    dicomEngineHost = dicomEngineHostFromConfig(dicomCfg, engineCfg.pgClientImage, tenantCfg, cfg.authorityHost, cfg.pdpUrl, { stamps: stores.stamps, tenants: stores.tenants, arm: tenantArm }, fhirEngineHost);
  } else {
    log('dicom_engine.disabled', { reason: !dicomCfg ? 'LOOM_HEALTH_CP_DICOM_IMAGE, LOOM_HEALTH_CP_DICOM_LDAP_IMAGE and LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE unset' : 'the FHIR engine host is off, and it provides the PostgreSQL runner' });
  }
  // Interim until #5495 (Front Door + a trusted cert): the AS patient search trusts the self-signed ingress
  // certificate THIS control plane issued, for the stamp ingress origin only (tls/stamp-trust.ts).
  const stampTrust = tlsCfg ? new StampIngressTrust({ fqdn: tlsCfg.fqdn, log }) : undefined;
  if (!stampTrust) {
    log('tls.stamp_trust_disabled', { reason: 'LOOM_HEALTH_CP_TLS_FQDN unset: the CP issues no ingress certificate, so FHIR calls use the default trust' });
  }
  const app = compose({
    stores,
    auth: authOptionsFromConfig(cfg),
    sloAvailabilityTarget: cfg.sloAvailabilityTarget,
    // Cosmos-backed by default (published via PUT .../bundle); a configured dir overrides it (read-only, dev).
    bundles: cfg.pdpBundleDir ? new FileBundleSource(cfg.pdpBundleDir) : new CollectionBundleSource(stores.pdpBundles, undefined, bundleSigner),
    bundleKey: bundleSigner ? () => verificationKeyPem(bundleSigner) : undefined,
    authServer: { ...authServerInitFromConfig(cfg, authCfg), ...(stampTrust ? { fetchFhir: stampTrust.fetch } : {}) },
    tenantArm,
    fhirEngine,
    // W3-2: DICOM storage jobs; the content-hash table needs the PG Job runner, which is the FHIR engine host, so they are on together.
    dicom: fhirEngineHost ? { ...dicomHostsFromConfig(tenantCfg, cfg.authorityHost, fhirEngineHost), engine: dicomEngineHost } : undefined,
    log,
  });
  const server = createServer((req, res) => {
    void app.handler(req, res);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.listen(cfg.port, () => log('server.listening', { port: cfg.port, cloud: cfg.cloud }));

  // #5345: ensure the stamp ingress certificate in Key Vault (startup + timer). Off when the TLS vars are unset.
  if (tlsCfg) {
    const credential = new DefaultAzureCredential({ authorityHost: `https://${cfg.authorityHost}` });
    scheduleIngressCert(
      {
        cfg: tlsCfg,
        getToken: async (scope) => (await credential.getToken(scope)).token,
        // Every run re-reads the certificate, so a rotation re-pins within one timer interval.
        onCertificate: (cer) => stampTrust?.setCertificate(cer),
      },
      log,
    );
  }

  // #5377: register this stamp in our own registry and mark it healthy once its deployment reads back. A failure
  // is logged and retried on a timer; the server is already listening and keeps serving.
  let stopSelfRegister = (): void => {};
  if (stampCfg && app.scheduleSelfRegistration) {
    stopSelfRegister = app.scheduleSelfRegistration(stampCfg);
  } else {
    log('stamp.self_register_disabled', { reason: 'LOOM_HEALTH_CP_STAMP_ID unset' });
  }

  // #5482 item 6: re-apply any engine whose running revision differs from what this control plane renders (startup + timer).
  let stopReconcile = (): void => {};
  if (app.reconcileEngines) {
    stopReconcile = scheduleEngineReconcile(app.reconcileEngines, log);
  } else {
    log('engine_reconcile.disabled', { reason: 'the fhir-tenant job kinds are not registered (see fhir_engine.disabled)' });
  }

  // #5627: re-apply DICOM engines whose gateway carries a different placement than this control plane renders (startup + timer).
  let stopDicomPlacement = (): void => {};
  if (app.reconcileDicomPlacement) {
    stopDicomPlacement = scheduleEngineReconcile(app.reconcileDicomPlacement, log);
  } else {
    log('dicom_placement.disabled', { reason: 'the DICOM engine host is off (see dicom_engine.disabled)' });
  }

  // Pick up queued jobs and fail leases left behind by a crashed replica.
  const sweep = setInterval(() => {
    app.jobs.tick().catch((e: unknown) => log('job.sweep_error', { error: e instanceof Error ? e.name : 'unknown' }));
  }, 30_000);
  sweep.unref();

  const stop = (): void => {
    clearInterval(sweep);
    stopSelfRegister();
    stopReconcile();
    stopDicomPlacement();
    server.close(() => {
      app.jobs.idle().finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main();
