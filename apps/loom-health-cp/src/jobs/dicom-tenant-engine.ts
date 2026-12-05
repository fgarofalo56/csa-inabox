// dicom-tenant.ensure-engine / dicom-tenant.teardown (W3-4, ADR-002): the per-tenant dcm4chee-arc-light engine on the private
// stamp, delivered by the control plane exactly as the FHIR engine is (fhir-engine-host.ts): kubectl through ARM runCommand,
// PostgreSQL work as Jobs under the stamp PG administrator, a NetworkPolicy per engine, auto-bind on tenant.create, teardown on
// tenant.destroy, one exclusive job group per tenant.
//
// This file is the port, the pure renderers and the two job handlers. The production adapter is dicom-tenant-host.ts.
//
// What one ensure does (every step is idempotent and READ BACK; a message states only what was established, R6/R7):
//   1. dicom-tenant.ensure-storage's own body (container, posture, dicom_content_hash), so the table the grant needs exists;
//   2. the PostgreSQL principal for the tenant identity (CONNECT on the tenant database only) and the LEAST-PRIVILEGE grant on
//      dicom_content_hash (SELECT, INSERT, and UPDATE of last_verified_at only); read back from the catalog;
//   2b. the dcm4chee archive SCHEMA (the image ships none; upstream delivers it through the separate postgres-dcm4chee image), applied only
//      when the tenant database holds no archive table, and the identity's DML grant on exactly those tables (archiveSchemaSteps);
//   3. the engine: LDAP config store (StatefulSet), archive (Deployment, hardened by an initContainer before it boots),
//      Services, ServiceAccount (workload identity), NetworkPolicies, and the descriptor refresher CronJob;
//   4. the Blob descriptor, written by the refresher's own pod template run once (ldap/descriptor-sync.sh), read back; the archive
//      restarts ONCE, only when the descriptor was newly created, so it binds the AE to it.
//
// NOT established by this file, owed live (ADR-002 kill criterion): that a RUNNING archive uses a credential rewritten under it
// without a restart (>= 2 token expiries under STOW load, 0 failed STOWs, else Fallback B). Nothing here claims it.

import { z } from 'zod';
import type { Cloud } from '../config.js';
import type { StampDoc, TenantDoc } from '../registry/types.js';
import type { Collection } from '../store/types.js';
import { ARCHIVE_SCHEMA_VERSION, CREATE_CASE_INSENSITIVE_INDEX_SQL, CREATE_FK_INDEX_SQL, CREATE_PSQL_SQL } from './dicom-archive-schema-sql.js';
import { podPlacement, type EnginePlacement } from './engine-placement.js';
import { JDBC_AUTH_PLUGIN, IDENTITY_NAME } from './fhir-tenant-config.js';
import { CONTENT_HASH_TABLE, dicomBlobEndpoint, dicomStoragePathFormat, ENSURE_STORAGE_KIND, ensureStorageHandler, PIXEL_CONTAINER, STORAGE_SUFFIX_BY_CLOUD, type ContentHashHost, type DicomStorageHost } from './dicom-tenant-storage.js';
import { classifyArm, stampResourceGroup, tenantNames, type TenantArm } from './tenant-arm.js';
import { JobFailure, TENANT_ENGINE_GROUP, type JobContext, type JobHandler } from './types.js';

export const ENSURE_ENGINE_KIND = 'dicom-tenant.ensure-engine';
export const TEARDOWN_KIND = 'dicom-tenant.teardown';
/** The pod label key/value pair the W3-3 gateway workload MUST carry (#5340), plus the tenant label below, or the NetworkPolicy drops it. */
export const GATEWAY_NAME_LABEL = { key: 'app.kubernetes.io/name', value: 'loom-health-dicom-gateway' } as const;
export const TENANT_LABEL = 'loom.health/tenant';
export const DESCRIPTOR_STORAGE_ID = 'azure1';
export const ARCHIVE_AE_TITLE = 'DCM4CHEE';
export const ARCHIVE_PORT = 8080;
/** The descriptor refresher Job's own wall-clock limit; the host's status-poll budget is derived from it (dicom-tenant-host.ts runJobToCompletion). */
export const DESCRIPTOR_JOB_DEADLINE_SECONDS = 600;
/** Non-secret placeholder for POSTGRES_PASSWORD; replaces the image default "pacs" (setenv.sh maps empty to it). */
export const ENTRA_PASSWORD_SENTINEL = 'entra-token-only';
/** Token lifetime is ~89 min (W0). Refreshing every 30 min keeps two valid tokens' worth of margin at every instant. */
/** Archive probe: the DICOMweb count endpoint (a real DB round trip). timeoutSeconds 10 outlasts the first Hibernate/JDBC-token call; the K8s default is 1. */
export const ARCHIVE_PROBE_TIMEOUT = 10;
export const ARCHIVE_PROBE_PERIOD = 10;
/** Startup budget = ARCHIVE_STARTUP_FAILURES x ARCHIVE_PROBE_PERIOD = 600 s (W0 measured ~71 s on 8 vCPU; the stamp pod has 1 vCPU request). */
export const ARCHIVE_STARTUP_FAILURES = 60;
/** Added to the startup window by the control plane's rollout wait and the Deployment's progress deadline: the pod may use its whole window and still be judged. */
export const ARCHIVE_ROLLOUT_MARGIN_SECONDS = 120;
export const ARCHIVE_PROBE_PATH = `/dcm4chee-arc/aets/${ARCHIVE_AE_TITLE}/rs/instances/count`;
export const REFRESH_SCHEDULE = '*/30 * * * *';
/** Entra scope for Azure Storage tokens. The resource is the same in every cloud; the AUTHORITY host differs and comes from the pod (AZURE_AUTHORITY_HOST). */
export const STORAGE_TOKEN_SCOPE = 'https://storage.azure.com/.default';

/** The probe the CP's rollout budget is derived from; the renderer uses this same object, and the budget is read back from the RENDERED manifest. */
function archiveStartupProbe(): Record<string, unknown> {
  return { httpGet: { path: ARCHIVE_PROBE_PATH, port: ARCHIVE_PORT }, periodSeconds: ARCHIVE_PROBE_PERIOD, timeoutSeconds: ARCHIVE_PROBE_TIMEOUT, failureThreshold: ARCHIVE_STARTUP_FAILURES };
}

/**
 * The control plane's total wait for the archive rollout, DERIVED from the rendered Deployment's startupProbe (failureThreshold x
 * periodSeconds) plus ARCHIVE_ROLLOUT_MARGIN_SECONDS. A separate constant let the CP give up at 420 s while the pod's own window was 600 s
 * (probe 47468267688): it stopped, and captured diagnostics, before the pod's startup window ended. Throws if the manifest has no such probe.
 */
export function archiveRolloutBudgetSeconds(renderedManifest: string): number {
  const list = JSON.parse(renderedManifest) as { items: Array<{ kind: string; spec?: { template?: { spec?: { containers?: Array<{ name: string; startupProbe?: { failureThreshold?: number; periodSeconds?: number } }> } } } }> };
  const dep = list.items.find((it) => it.kind === 'Deployment' && it.spec?.template?.spec?.containers?.some((c) => c.name === 'arc'));
  const probe = dep?.spec?.template?.spec?.containers?.find((c) => c.name === 'arc')?.startupProbe;
  if (!probe || !Number.isInteger(probe.failureThreshold) || !Number.isInteger(probe.periodSeconds)) {
    throw new JobFailure('archive_probe_missing', 'the rendered archive Deployment has no startupProbe with failureThreshold and periodSeconds, so the rollout budget cannot be derived. Nothing was waited on.');
  }
  return (probe.failureThreshold as number) * (probe.periodSeconds as number) + ARCHIVE_ROLLOUT_MARGIN_SECONDS;
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DicomNames {
  /** archive Deployment, Service, ServiceAccount, NetworkPolicy, PVC base */
  archive: string;
  ldap: string;
  refresher: string;
  /** Suspended CronJob used ONLY as the template of the delivery one-shot (LOOM_DESCRIPTOR_RELOAD=never); its pods carry the refresher's labels. */
  delivery: string;
  /** Per-tenant DICOMweb gateway Deployment, Service and NetworkPolicy (dicom-tenant-gateway.ts). */
  gateway: string;
  /** Secret holding the LDAP admin password (key rootpass). Created once, in the cluster, never rotated under a live LDAP volume. */
  ldapSecret: string;
  storageClaim: string;
}

export function dicomNames(tenantId: string): DicomNames {
  if (!SLUG.test(tenantId)) throw new JobFailure('bad_tenant_id', 'refusing a malformed tenant id; nothing was sent');
  const archive = `dcm-${tenantId}`;
  return { archive, ldap: `${archive}-ldap`, refresher: `${archive}-ref`, delivery: `${archive}-dlv`, gateway: `${archive}-gw`, ldapSecret: `${archive}-ldap`, storageClaim: `${archive}-storage` };
}

/** What the handler establishes about a tenant; the host adds the stamp-level facts (PostgreSQL host, images). */
export interface DicomEngineSpec {
  tenantId: string;
  databaseName: string;
  /** The tenant identity: UAMI name = PostgreSQL principal name; clientId goes on the ServiceAccount annotation. */
  identity: { name: string; clientId: string; principalId: string };
  blob: { account: string; endpoint: string; suffix: string; container: string };
  /** The registry's stamp.baseUrl: the gateway's LOOM_DICOM_GW_PUBLIC_BASE derives from the same value the PDP bundle's bases do. */
  stampBaseUrl: string;
}

export interface DicomEngineImages {
  archive: string;
  ldap: string;
  pgClient: string;
  /** The per-tenant DICOMweb gateway (apps/loom-health-dicom-gateway). */
  gateway: string;
}

export interface RenderInput {
  spec: DicomEngineSpec;
  images: DicomEngineImages;
  namespace: string;
  postgresFqdn: string;
  /** Engines node pool selector and toleration (#5627); undefined on a stamp without the pool. */
  placement?: EnginePlacement;
}

/** Hardened defaults, identical to apps/loom-health-dicom/chart/values.yaml (a test lifts both and compares). */
export const HARDENING = {
  aeEnforce: 'true',
  aeAllowedCalling: 'LOOMGW',
  hl7Auth: 'true',
  hl7AllowedSending: 'LOOMGW|LOOM',
  dimseEnabled: 'false',
  javaOpts: '-Xms256m -Xmx4g -XX:MetaspaceSize=96M -XX:MaxMetaspaceSize=256m -Djava.net.preferIPv4Stack=true -Djboss.modules.system.pkgs=org.jboss.byteman -Djava.awt.headless=true -Duser.timezone=UTC',
} as const;

const baseLabels = (tenantId: string, component: string): Record<string, string> => ({
  'app.kubernetes.io/managed-by': 'loom-health-cp',
  'app.kubernetes.io/part-of': 'loom-health',
  'loom.health/component': component,
  [TENANT_LABEL]: tenantId,
});

const sec = { allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };

/**
 * The shell of the token initContainer: a storage-scope token through the workload-identity federated token (the same request the
 * PG Job makes for PostgreSQL), written to the shared emptyDir. The token is never printed.
 */
export function storageTokenScript(): string {
  return [
    'set -eu',
    'AUTH="${AZURE_AUTHORITY_HOST%/}"',
    'RESP=$(wget -O - --post-data "client_id=${AZURE_CLIENT_ID}&grant_type=client_credentials&scope=${LOOM_STORAGE_SCOPE_ENC}&client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer&client_assertion=$(cat "$AZURE_FEDERATED_TOKEN_FILE")" "$AUTH/$AZURE_TENANT_ID/oauth2/v2.0/token") || { echo "LOOM_ERR=token_request_failed"; exit 11; }',
    "TOKEN=$(printf '%s' \"$RESP\" | sed -n 's/.*\"access_token\":\"\\([^\"]*\\)\".*/\\1/p')",
    '[ -n "$TOKEN" ] || { echo "LOOM_ERR=no_access_token"; exit 12; }',
    'umask 077',
    "printf '%s' \"$TOKEN\" > /work/token",
    'chmod 0444 /work/token',
    'echo LOOM_TOKEN_WRITTEN=1',
  ].join('\n');
}

/**
 * dcm4chee-arc-light 5.35.2 `ArchiveCtrl` (`@Path("/ctrl")`, `@POST @Path("reload")`): re-reads the device configuration from LDAP, so the next
 * store/retrieve session builds its jclouds Storage from the rewritten descriptor. The `unsecure` WAR has no auth on it: the NetworkPolicy
 * (renderArchivePolicy) is the only control.
 */
export function archiveReloadUrl(tenantId: string): string {
  return `http://${dicomNames(tenantId).archive}:${ARCHIVE_PORT}/dcm4chee-arc/ctrl/reload`;
}

/** The pod template shared by the refresher CronJob and the one-shot Job created from it, so the first write and every refresh are the same code path. */
function refresherPodSpec(i: RenderInput, reload: 'always' | 'never'): Record<string, unknown> {
  const n = dicomNames(i.spec.tenantId);
  return {
    ...podPlacement(i.placement),
    serviceAccountName: n.archive,
    restartPolicy: 'Never',
    securityContext: { runAsNonRoot: false, seccompProfile: { type: 'RuntimeDefault' } },
    initContainers: [
      {
        name: 'token',
        image: i.images.pgClient,
        command: ['/bin/sh', '-c'],
        args: [storageTokenScript()],
        env: [{ name: 'LOOM_STORAGE_SCOPE_ENC', value: encodeURIComponent(STORAGE_TOKEN_SCOPE) }],
        securityContext: { ...sec, runAsNonRoot: true, runAsUser: 70, readOnlyRootFilesystem: true },
        resources: { requests: { cpu: '20m', memory: '32Mi' }, limits: { memory: '64Mi' } },
        volumeMounts: [{ name: 'work', mountPath: '/work' }],
      },
    ],
    containers: [
      {
        name: 'sync',
        image: i.images.ldap,
        command: ['sh', '/opt/loom/descriptor-sync.sh'],
        env: [
          { name: 'LDAP_URL', value: `ldap://${n.ldap}:389` },
          { name: 'LDAP_ROOTPASS', valueFrom: { secretKeyRef: { name: n.ldapSecret, key: 'rootpass' } } },
          { name: 'AE_TITLE', value: ARCHIVE_AE_TITLE },
          { name: 'STORAGE_ID', value: DESCRIPTOR_STORAGE_ID },
          { name: 'BLOB_ACCOUNT', value: i.spec.blob.account },
          { name: 'BLOB_ENDPOINT', value: i.spec.blob.endpoint },
          { name: 'STORAGE_SUFFIX', value: i.spec.blob.suffix },
          { name: 'BLOB_CONTAINER', value: i.spec.blob.container },
          { name: 'STORAGE_PATH_FORMAT', value: dicomStoragePathFormat(i.spec.tenantId) },
          { name: 'ARCHIVE_RELOAD_URL', value: archiveReloadUrl(i.spec.tenantId) },
          // Explicit, never inferred from the descriptor mode: a retry of the delivery one-shot reads "refreshed" and must still not reload.
          { name: 'LOOM_DESCRIPTOR_RELOAD', value: reload },
          { name: 'TOKEN_FILE', value: '/work/token' },
        ],
        securityContext: sec,
        resources: { requests: { cpu: '20m', memory: '32Mi' }, limits: { memory: '128Mi' } },
        volumeMounts: [
          { name: 'work', mountPath: '/work' },
          { name: 'tmp', mountPath: '/tmp' },
        ],
      },
    ],
    volumes: [
      { name: 'work', emptyDir: {} },
      { name: 'tmp', emptyDir: {} },
    ],
  };
}

export function renderDicomManifest(i: RenderInput): string {
  const t = i.spec.tenantId;
  const n = dicomNames(t);
  const ns = i.namespace;
  const L = (c: string) => baseLabels(t, c);
  const archivePod = { app: n.archive, [TENANT_LABEL]: t, 'azure.workload.identity/use': 'true' };
  const hardenEnv = [
    { name: 'LDAP_URL', value: `ldap://${n.ldap}:389` },
    { name: 'LDAP_ROOTPASS', valueFrom: { secretKeyRef: { name: n.ldapSecret, key: 'rootpass' } } },
    { name: 'AE_ENFORCE', value: HARDENING.aeEnforce },
    { name: 'AE_TITLE', value: ARCHIVE_AE_TITLE },
    { name: 'AE_ALLOWED_CALLING', value: HARDENING.aeAllowedCalling },
    { name: 'HL7_AUTH', value: HARDENING.hl7Auth },
    { name: 'HL7_ALLOWED_SENDING', value: HARDENING.hl7AllowedSending },
    { name: 'DIMSE_ENABLED', value: HARDENING.dimseEnabled },
  ];
  const list = {
    apiVersion: 'v1',
    kind: 'List',
    items: [
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: n.archive, namespace: ns, labels: L('engine'), annotations: { 'azure.workload.identity/client-id': i.spec.identity.clientId } } },
      { apiVersion: 'v1', kind: 'Service', metadata: { name: n.ldap, namespace: ns, labels: L('ldap') }, spec: { clusterIP: 'None', selector: { app: n.ldap }, ports: [{ name: 'ldap', port: 389 }] } },
      {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata: { name: n.ldap, namespace: ns, labels: L('ldap') },
        spec: {
          serviceName: n.ldap,
          replicas: 1,
          selector: { matchLabels: { app: n.ldap } },
          template: {
            metadata: { labels: { app: n.ldap, [TENANT_LABEL]: t } },
            spec: {
              ...podPlacement(i.placement),
              containers: [
                {
                  name: 'ldap',
                  image: i.images.ldap,
                  imagePullPolicy: 'IfNotPresent',
                  ports: [{ containerPort: 389 }],
                  env: [{ name: 'LDAP_ROOTPASS', valueFrom: { secretKeyRef: { name: n.ldapSecret, key: 'rootpass' } } }],
                  readinessProbe: { tcpSocket: { port: 389 }, periodSeconds: 5 },
                  resources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { memory: '512Mi' } },
                  volumeMounts: [
                    { name: 'data', mountPath: '/var/lib/openldap/openldap-data' },
                    { name: 'conf', mountPath: '/etc/openldap/slapd.d' },
                  ],
                },
              ],
            },
          },
          volumeClaimTemplates: [
            { metadata: { name: 'data', labels: L('ldap') }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '2Gi' } } } },
            { metadata: { name: 'conf', labels: L('ldap') }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } } },
          ],
        },
      },
      { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: n.storageClaim, namespace: ns, labels: L('engine') }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '32Gi' } } } },
      {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: n.archive, namespace: ns, labels: L('engine') },
        spec: {
          replicas: 1,
          strategy: { type: 'Recreate' },
          // The default (600 s) equals the startup window, so a pod that used all of it was already judged failed. Window + margin.
          progressDeadlineSeconds: ARCHIVE_STARTUP_FAILURES * ARCHIVE_PROBE_PERIOD + ARCHIVE_ROLLOUT_MARGIN_SECONDS,
          selector: { matchLabels: { app: n.archive } },
          template: {
            metadata: { labels: archivePod },
            spec: {
              ...podPlacement(i.placement),
              serviceAccountName: n.archive,
              initContainers: [
                {
                  name: 'harden',
                  image: i.images.ldap,
                  imagePullPolicy: 'IfNotPresent',
                  command: ['sh', '/opt/loom/harden.sh'],
                  env: hardenEnv,
                  securityContext: sec,
                  resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { memory: '128Mi' } },
                },
              ],
              containers: [
                {
                  name: 'arc',
                  image: i.images.archive,
                  imagePullPolicy: 'IfNotPresent',
                  ports: [
                    { name: 'http', containerPort: ARCHIVE_PORT },
                    { name: 'hl7', containerPort: 2575 },
                  ],
                  env: [
                    { name: 'POSTGRES_HOST', value: i.postgresFqdn },
                    { name: 'POSTGRES_DB', value: i.spec.databaseName },
                    // Passwordless: the tenant identity authenticates through the datasource plugin (password auth is Disabled on the stamp server).
                    // NO leading "?": the image's setenv.sh prepends one to any non-empty value, so "?sslmode=..." became "??sslmode=..." and
                    // pgjdbc silently dropped sslmode (measured on pgjdbc 42.7.3, #5555). The plugin jars are baked into the archive image.
                    { name: 'POSTGRES_JDBC_PARAMS', value: `sslmode=require&currentSchema=${ARCHIVE_PG_SCHEMA}&authenticationPluginClassName=${JDBC_AUTH_PLUGIN}` },
                    { name: 'POSTGRES_USER', value: i.spec.identity.name },
                    // Not a credential: the image setenv.sh turns an UNSET or EMPTY password into the well-known default "pacs" (measured), which
                    // would sit in this PHI pod's environment. A fixed sentinel replaces it; the Entra plugin supplies the real token, and
                    // password auth is Disabled on the stamp server, so this value cannot authenticate anywhere.
                    { name: 'POSTGRES_PASSWORD', value: ENTRA_PASSWORD_SENTINEL },
                    { name: 'LDAP_URL', value: `ldap://${n.ldap}:389` },
                    { name: 'LDAP_ROOTPASS', valueFrom: { secretKeyRef: { name: n.ldapSecret, key: 'rootpass' } } },
                    { name: 'WILDFLY_CHOWN', value: '/opt/wildfly/standalone /storage' },
                    { name: 'WILDFLY_WAIT_FOR', value: `${n.ldap}:389 ${i.postgresFqdn}:5432` },
                    { name: 'JAVA_OPTS', value: HARDENING.javaOpts },
                  ],
                  // /rs/instances/count runs a DB COUNT over the Entra-token JDBC datasource; the first call also pays token acquisition and
                  // Hibernate init, and the Kubernetes default timeoutSeconds of 1 s failed it ("Client.Timeout exceeded while awaiting headers",
                  // probe 47407995974). startupProbe judges the boot (up to 60 x 10 s = 10 min) so readiness only runs on a started archive.
                  startupProbe: archiveStartupProbe(),
                  readinessProbe: { httpGet: { path: ARCHIVE_PROBE_PATH, port: ARCHIVE_PORT }, periodSeconds: ARCHIVE_PROBE_PERIOD, timeoutSeconds: ARCHIVE_PROBE_TIMEOUT, failureThreshold: 3 },
                  resources: { requests: { cpu: '1', memory: '5Gi' }, limits: { memory: '6Gi' } },
                  volumeMounts: [{ name: 'storage', mountPath: '/storage' }],
                },
              ],
              volumes: [{ name: 'storage', persistentVolumeClaim: { claimName: n.storageClaim } }],
            },
          },
        },
      },
      { apiVersion: 'v1', kind: 'Service', metadata: { name: n.archive, namespace: ns, labels: L('engine') }, spec: { selector: { app: n.archive }, ports: [{ name: 'http', port: ARCHIVE_PORT }] } },
      renderArchivePolicy(t, ns, L('engine')),
      renderLdapPolicy(t, ns, L('ldap')),
      {
        apiVersion: 'batch/v1',
        kind: 'CronJob',
        metadata: { name: n.refresher, namespace: ns, labels: L('refresher') },
        spec: {
          schedule: REFRESH_SCHEDULE,
          concurrencyPolicy: 'Forbid',
          startingDeadlineSeconds: 600,
          successfulJobsHistoryLimit: 1,
          failedJobsHistoryLimit: 3,
          jobTemplate: {
            spec: {
              backoffLimit: 2,
              activeDeadlineSeconds: DESCRIPTOR_JOB_DEADLINE_SECONDS,
              ttlSecondsAfterFinished: 3600,
              template: { metadata: { labels: { app: n.refresher, [TENANT_LABEL]: t, 'azure.workload.identity/use': 'true' } }, spec: refresherPodSpec(i, 'always') },
            },
          },
        },
      },
      {
        // The delivery one-shot's template (syncDescriptor runs `kubectl create job --from=cronjob/<this>`). Suspended: it never fires on
        // a schedule. Same pod template as the refresher except LOOM_DESCRIPTOR_RELOAD=never, because during ensure-engine the archive
        // has not started and a reload can only fail (probe 47407995974: "Connection refused" x5, exit 4).
        apiVersion: 'batch/v1',
        kind: 'CronJob',
        metadata: { name: n.delivery, namespace: ns, labels: L('refresher') },
        spec: {
          schedule: REFRESH_SCHEDULE,
          suspend: true,
          concurrencyPolicy: 'Forbid',
          successfulJobsHistoryLimit: 1,
          failedJobsHistoryLimit: 1,
          jobTemplate: {
            spec: {
              backoffLimit: 2,
              activeDeadlineSeconds: DESCRIPTOR_JOB_DEADLINE_SECONDS,
              ttlSecondsAfterFinished: 3600,
              template: { metadata: { labels: { app: n.refresher, [TENANT_LABEL]: t, 'azure.workload.identity/use': 'true' } }, spec: refresherPodSpec(i, 'never') },
            },
          },
        },
      },
    ],
  };
  return JSON.stringify(list);
}

/**
 * Ingress to the archive: this tenant's gateway pods and its refresher pod (for the bounded config reload), on 8080 only.
 * 2575 (HL7) and 11112 (DIMSE) are admitted to nobody. The refresher peer has the same shape renderLdapPolicy uses.
 */
export function renderArchivePolicy(tenantId: string, ns: string, labels: Record<string, string>): Record<string, unknown> {
  const n = dicomNames(tenantId);
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: n.archive, namespace: ns, labels },
    spec: {
      podSelector: { matchLabels: { app: n.archive, [TENANT_LABEL]: tenantId } },
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [
            { podSelector: { matchLabels: { [GATEWAY_NAME_LABEL.key]: GATEWAY_NAME_LABEL.value, [TENANT_LABEL]: tenantId } } },
            { podSelector: { matchLabels: { app: n.refresher, [TENANT_LABEL]: tenantId } } },
          ],
          ports: [{ protocol: 'TCP', port: ARCHIVE_PORT }],
        },
      ],
    },
  };
}

/** Ingress to the LDAP store: this tenant's archive pod and refresher pod, on 389 only. */
export function renderLdapPolicy(tenantId: string, ns: string, labels: Record<string, string>): Record<string, unknown> {
  const n = dicomNames(tenantId);
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: n.ldap, namespace: ns, labels },
    spec: {
      podSelector: { matchLabels: { app: n.ldap, [TENANT_LABEL]: tenantId } },
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [{ podSelector: { matchLabels: { app: n.archive, [TENANT_LABEL]: tenantId } } }, { podSelector: { matchLabels: { app: n.refresher, [TENANT_LABEL]: tenantId } } }],
          ports: [{ protocol: 'TCP', port: 389 }],
        },
      ],
    },
  };
}

// ── PostgreSQL steps (run by the host as the stamp PG administrator) ─────────

export interface PgStepLike {
  db: string;
  sql: string;
  requireDb?: string;
  /** The SQL travels gzip+base64 and the Job decodes it (too large to send inline). */
  gz?: boolean;
}

const DB_NAME = /^lhds_[a-z0-9_]{1,40}$/;

/**
 * Least privilege on dicom_content_hash for the engine/gateway identity: read, insert, and update of ONE column (last_verified_at).
 * No DELETE and no UPDATE of sha256 or blob_path: a recorded hash is append-only evidence of what was stored (ADR-004).
 */
export function hashGrantSteps(db: string, role: string): PgStepLike[] {
  if (!DB_NAME.test(db)) throw new JobFailure('bad_database_name', 'refusing a malformed tenant database name; nothing was sent');
  if (!IDENTITY_NAME.test(role)) throw new JobFailure('bad_principal_name', 'refusing a malformed PostgreSQL principal name; nothing was sent');
  const tbl = `public.${CONTENT_HASH_TABLE}`;
  return [{ db, sql: `GRANT SELECT, INSERT ON TABLE ${tbl} TO "${role}";\nGRANT UPDATE (last_verified_at) ON TABLE ${tbl} TO "${role}";` }];
}

/** Markers only. LOOM_PRIV=<p> for each table-level privilege held; LOOM_COLUPD=<col> for each column the role may UPDATE. */
export function readHashGrantSteps(db: string, role: string): PgStepLike[] {
  if (!DB_NAME.test(db)) throw new JobFailure('bad_database_name', 'refusing a malformed tenant database name; nothing was sent');
  if (!IDENTITY_NAME.test(role)) throw new JobFailure('bad_principal_name', 'refusing a malformed PostgreSQL principal name; nothing was sent');
  const tbl = `public.${CONTENT_HASH_TABLE}`;
  // has_*_privilege raises on an unknown role, and AND does not fix evaluation order: CASE does. A missing role reads as "no privileges".
  const roleHas = `EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}')`;
  return [
    {
      db,
      // Skipped (LOOM_SKIPPED_n=database_absent, decided through the admin connection) when the tenant database was never created.
      requireDb: db,
      sql: [
        `SELECT 'LOOM_PRIV=' || p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p WHERE CASE WHEN ${roleHas} THEN has_table_privilege('${role}', '${tbl}', p) ELSE false END ORDER BY p;`,
        `SELECT 'LOOM_COLUPD=' || column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${CONTENT_HASH_TABLE}' AND CASE WHEN ${roleHas} THEN has_column_privilege('${role}', '${tbl}', column_name, 'UPDATE') ELSE false END ORDER BY ordinal_position;`,
      ].join('\n'),
    },
  ];
}

// ── the dcm4chee archive schema (vendored upstream SQL, dicom-archive-schema-sql.ts) ─────────────────────────────────────────────

/** postgres-dcm4chee's own order: 10_create-psql, 20_create-fk-index, 30_create-case-insensitive-index. */
export const ARCHIVE_SCHEMA_SQL = [CREATE_PSQL_SQL, CREATE_FK_INDEX_SQL, CREATE_CASE_INSENSITIVE_INDEX_SQL].join('\n');
const namesIn = (re: RegExp): string[] => [...new Set([...CREATE_PSQL_SQL.matchAll(re)].map((m) => (m[1] as string).toLowerCase()))].sort();
/** The tables / sequences the vendored SQL creates, LIFTED from it (never transcribed): the fingerprint of "this schema, this version" and the grant list. */
export const ARCHIVE_TABLES: readonly string[] = namesIn(/^create table (\w+) \(/gim);
export const ARCHIVE_SEQUENCES: readonly string[] = namesIn(/^create sequence (\w+) /gim);
/** What the archive's runtime needs on its tables. No TRUNCATE, REFERENCES or TRIGGER, and nothing on dicom_content_hash from this grant. */
export const ARCHIVE_TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
const sqlList = (xs: readonly string[]): string => `ARRAY[${xs.map((x) => `'${x}'`).join(', ')}]`;
/**
 * The archive owns its OWN Postgres schema inside the tenant database. The tenant's FHIR engine (HAPI: bt2_*, hfj_* tables) shares the same
 * database AND its `public` schema, so with the archive in `public` whichever engine booted first made the other's guard read a conflict
 * (probe 47493754481: dc-a refused with HAPI's 60 tables in public). Everything archive-side is qualified to this schema; `public` and HAPI's
 * tables are never read for the present/absent decision and never touched. dicom_content_hash stays in public (other code reads it there).
 */
export const ARCHIVE_PG_SCHEMA = 'dcm4chee';
/** The present/absent/conflict decision looks ONLY here. */
const archiveSchemaTables = `schemaname = '${ARCHIVE_PG_SCHEMA}'`;
/** Archive-named tables an earlier release created in `public`. Matched by NAME, never by count, so HAPI's tables cannot match. */
const legacyPublicTables = `schemaname = 'public' AND tablename = ANY(${sqlList(ARCHIVE_TABLES)})`;

/**
 * Create the archive schema when, and only when, the archive's own schema holds NO table; then grant the identity DML on exactly the
 * archive tables and USAGE on exactly its sequences, all qualified to the schema. One psql run decides from the catalog (\\gset + \\if), so
 * the apply is a single transaction (a failure rolls the whole schema back, never half of it) and an existing schema is NEVER altered:
 *   absent        -> BEGIN; CREATE SCHEMA; SET LOCAL search_path; <upstream SQL>; COMMIT   (LOOM_ARC_SCHEMA=applied)
 *   present       -> the exact table set of this version: nothing is created (LOOM_ARC_SCHEMA=present), the grants are (re)applied
 *   legacy_public -> schema absent but archive tables sit in public (an earlier release): NOTHING is touched, no grant. Live data is never
 *                    moved blindly; the tenant database is recreated (synthetic/dev tenants) or migrated by hand.
 *   conflict      -> some other table set in the schema (a different version, or a partial one): NOTHING is touched, no grant
 * Sent gzip+base64 (gz): the SQL is ~41 KB and travels inside a runCommand body and a Job env var.
 */
export function archiveSchemaSteps(db: string, role: string): PgStepLike[] {
  if (!DB_NAME.test(db)) throw new JobFailure('bad_database_name', 'refusing a malformed tenant database name; nothing was sent');
  if (!IDENTITY_NAME.test(role)) throw new JobFailure('bad_principal_name', 'refusing a malformed PostgreSQL principal name; nothing was sent');
  const n = ARCHIVE_TABLES.length;
  const S = ARCHIVE_PG_SCHEMA;
  const sql = [
    `SELECT (count(*) = 0) AS loom_absent, (count(*) = ${n} AND count(*) FILTER (WHERE tablename = ANY(${sqlList(ARCHIVE_TABLES)})) = ${n}) AS loom_present FROM pg_tables WHERE ${archiveSchemaTables} \\gset`,
    `SELECT (count(*) > 0) AS loom_legacy_any FROM pg_tables WHERE ${legacyPublicTables} \\gset`,
    `SELECT (:'loom_absent'::boolean AND NOT :'loom_legacy_any'::boolean) AS loom_fresh, (:'loom_absent'::boolean AND :'loom_legacy_any'::boolean) AS loom_legacy \\gset`,
    `SELECT (:'loom_fresh'::boolean OR :'loom_present'::boolean) AS loom_ok \\gset`,
    '\\if :loom_fresh',
    'BEGIN;',
    `CREATE SCHEMA IF NOT EXISTS ${S} AUTHORIZATION CURRENT_USER;`,
    `SET LOCAL search_path = ${S};`,
    ARCHIVE_SCHEMA_SQL.trimEnd(),
    'COMMIT;',
    '\\echo LOOM_ARC_SCHEMA=applied',
    '\\elif :loom_present',
    '\\echo LOOM_ARC_SCHEMA=present',
    '\\elif :loom_legacy',
    '\\echo LOOM_ARC_SCHEMA=legacy_public',
    '\\else',
    '\\echo LOOM_ARC_SCHEMA=conflict',
    '\\endif',
    '\\if :loom_ok',
    `GRANT USAGE ON SCHEMA ${S} TO "${role}";`,
    `GRANT ${ARCHIVE_TABLE_PRIVILEGES.join(', ')} ON TABLE ${ARCHIVE_TABLES.map((t) => `${S}.${t}`).join(', ')} TO "${role}";`,
    `GRANT USAGE ON SEQUENCE ${ARCHIVE_SEQUENCES.map((q) => `${S}.${q}`).join(', ')} TO "${role}";`,
    '\\endif',
    '',
  ].join('\n');
  return [{ db, sql, gz: true }];
}

/** Markers only. LOOM_ARC_READ=1 proves the step ran (a skipped step prints LOOM_SKIPPED_n instead). */
export function readArchiveSchemaSteps(db: string, role: string): PgStepLike[] {
  if (!DB_NAME.test(db)) throw new JobFailure('bad_database_name', 'refusing a malformed tenant database name; nothing was sent');
  if (!IDENTITY_NAME.test(role)) throw new JobFailure('bad_principal_name', 'refusing a malformed PostgreSQL principal name; nothing was sent');
  const S = ARCHIVE_PG_SCHEMA;
  const roleHas = `EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}')`;
  const schemaHas = `EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${S}')`;
  const privs = (list: readonly string[]) => `unnest(ARRAY[${list.map((p) => `'${p}'`).join(', ')}]) AS p`;
  return [
    {
      db,
      requireDb: db,
      sql: [
        `SELECT 'LOOM_ARC_READ=1';`,
        `SELECT 'LOOM_ARC_TABLE=' || tablename FROM pg_tables WHERE ${archiveSchemaTables} ORDER BY tablename;`,
        `SELECT 'LOOM_ARC_LEGACY=' || tablename FROM pg_tables WHERE ${legacyPublicTables} ORDER BY tablename;`,
        // A missing role reads as "every privilege missing": has_*_privilege raises on an unknown role, CASE fixes the evaluation order.
        `SELECT 'LOOM_ARC_PRIV_GAP=${S}:USAGE' WHERE ${schemaHas} AND CASE WHEN ${roleHas} THEN NOT has_schema_privilege('${role}', '${S}', 'USAGE') ELSE true END;`,
        `SELECT 'LOOM_ARC_EXCESS=${S}:CREATE' WHERE ${schemaHas} AND CASE WHEN ${roleHas} THEN has_schema_privilege('${role}', '${S}', 'CREATE') ELSE false END;`,
        `SELECT 'LOOM_ARC_PRIV_GAP=' || t || ':' || p FROM unnest(${sqlList(ARCHIVE_TABLES)}) AS t CROSS JOIN ${privs(ARCHIVE_TABLE_PRIVILEGES)} WHERE to_regclass('${S}.' || t) IS NOT NULL AND CASE WHEN ${roleHas} THEN NOT has_table_privilege('${role}', '${S}.' || t, p) ELSE true END ORDER BY 1;`,
        `SELECT 'LOOM_ARC_EXCESS=' || t || ':' || p FROM unnest(${sqlList(ARCHIVE_TABLES)}) AS t CROSS JOIN ${privs(['TRUNCATE', 'REFERENCES', 'TRIGGER'])} WHERE to_regclass('${S}.' || t) IS NOT NULL AND CASE WHEN ${roleHas} THEN has_table_privilege('${role}', '${S}.' || t, p) ELSE false END ORDER BY 1;`,
        `SELECT 'LOOM_ARC_SEQ_GAP=' || s FROM unnest(${sqlList(ARCHIVE_SEQUENCES)}) AS s WHERE to_regclass('${S}.' || s) IS NOT NULL AND CASE WHEN ${roleHas} THEN NOT has_sequence_privilege('${role}', '${S}.' || s, 'USAGE') ELSE true END ORDER BY 1;`,
      ].join('\n'),
    },
  ];
}

export interface ArchiveSchemaReadback {
  /** Every table in the archive's own schema (dcm4chee). */
  tables: string[];
  /** Archive-named tables found in `public` (an earlier release applied the schema there). */
  legacyPublicTables: string[];
  /** `<table>:<privilege>` the identity lacks on an archive table that exists. */
  privilegeGaps: string[];
  /** `<table>:<privilege>` the identity holds beyond DML. */
  excess: string[];
  /** Archive sequences the identity cannot USAGE. */
  sequenceGaps: string[];
}

/** absent = no archive table; present = EXACTLY the table set of this vendored version; conflict = anything else (never altered). */
export function archiveSchemaState(tables: readonly string[]): 'absent' | 'present' | 'conflict' {
  if (tables.length === 0) return 'absent';
  const have = new Set(tables);
  return have.size === ARCHIVE_TABLES.length && ARCHIVE_TABLES.every((t) => have.has(t)) ? 'present' : 'conflict';
}

export function archiveSchemaConflict(tables: readonly string[]): string {
  const have = new Set(tables);
  const missing = ARCHIVE_TABLES.filter((t) => !have.has(t));
  const extra = tables.filter((t) => !ARCHIVE_TABLES.includes(t));
  return `the tenant database's ${ARCHIVE_PG_SCHEMA} schema holds ${tables.length} table(s), which is not the ${ARCHIVE_TABLES.length}-table dcm4chee-arc ${ARCHIVE_SCHEMA_VERSION} schema (missing: ${missing.slice(0, 5).join(',') || 'none'}${missing.length > 5 ? ',...' : ''}; unexpected: ${extra.slice(0, 5).join(',') || 'none'}${extra.length > 5 ? ',...' : ''}). It was NOT altered and no grant was made. A schema of another version or a partial one needs a reviewed migration; refusing is the safe state.`;
}

/** An earlier release applied the archive schema in `public`; the archive now lives in its own schema. Refuse, never move live data. */
export function archiveLegacyPublicMessage(legacy: readonly string[], db: string): string {
  return `the tenant database ${db} holds ${legacy.length} dcm4chee archive table(s) in the public schema (e.g. ${legacy.slice(0, 3).join(',')}), applied by an earlier release; the archive now owns the "${ARCHIVE_PG_SCHEMA}" schema. Nothing was moved, altered or granted, because live DICOM metadata is never relocated blindly. Remediation: for a synthetic or dev tenant, destroy and recreate the tenant (its database is recreated); for a tenant with data to keep, move the tables with ALTER TABLE ... SET SCHEMA ${ARCHIVE_PG_SCHEMA} in a reviewed migration, then re-run. The engine was NOT delivered.`;
}

/** What is wrong with the grants, once the schema is present. Empty = exactly the intended access. */
export function assessArchiveSchema(rb: ArchiveSchemaReadback): string[] {
  const p: string[] = [];
  const state = archiveSchemaState(rb.tables);
  if (state !== 'present') p.push(`the archive schema reads back as ${state} (${rb.tables.length} of ${ARCHIVE_TABLES.length} tables)`);
  if (rb.privilegeGaps.length > 0) p.push(`the identity lacks ${rb.privilegeGaps.slice(0, 4).join(',')}${rb.privilegeGaps.length > 4 ? `,... (${rb.privilegeGaps.length} total)` : ''}`);
  if (rb.sequenceGaps.length > 0) p.push(`the identity lacks USAGE on ${rb.sequenceGaps.length} archive sequence(s), first ${rb.sequenceGaps[0]}`);
  if (rb.excess.length > 0) p.push(`the identity holds more than DML on the archive tables: ${rb.excess.slice(0, 4).join(',')}`);
  return p;
}

export interface DicomAccessReadback {
  roleExists: boolean;
  /** Read through the admin connection to `postgres`. undefined = not established by this read. */
  databaseExists?: boolean;
  connectableDatabases: string[];
  tablePrivileges: string[];
  updatableColumns: string[];
}

/** Does the read-back show exactly the intended access, no more and no less? Returns what is wrong. */
export function assessAccess(rb: DicomAccessReadback, want: { databaseName: string }): string[] {
  const p: string[] = [];
  if (!rb.roleExists) return ['the PostgreSQL principal does not exist'];
  if (rb.connectableDatabases.length !== 1 || rb.connectableDatabases[0] !== want.databaseName) p.push(`the principal can connect to [${rb.connectableDatabases.join(',')}], expected exactly [${want.databaseName}]`);
  if (rb.tablePrivileges.join(',') !== 'INSERT,SELECT') p.push(`table privileges on ${CONTENT_HASH_TABLE} are [${rb.tablePrivileges.join(',')}], expected exactly [INSERT,SELECT]`);
  if (rb.updatableColumns.join(',') !== 'last_verified_at') p.push(`updatable columns of ${CONTENT_HASH_TABLE} are [${rb.updatableColumns.join(',')}], expected exactly [last_verified_at]`);
  return p;
}

// ── the port ─────────────────────────────────────────────────────────────────

export interface DicomEngineRead {
  /** The archive Deployment exists. */
  archivePresent: boolean;
  ldapPresent: boolean;
  refresherPresent: boolean;
  /** The gateway Deployment exists. */
  gatewayPresent: boolean;
}

export interface DicomEngineHost {
  ensureDatabaseAccess(i: { tenantId: string; databaseName: string; roleName: string; principalId: string }): Promise<void>;
  readDatabaseAccess(tenantId: string, roleName: string, databaseName: string): Promise<DicomAccessReadback>;
  removeDatabaseAccess(tenantId: string, roleName: string, databaseName: string): Promise<void>;
  /** Create the dcm4chee archive schema if the database holds none, and grant the identity its DML. Throws archive_schema_conflict instead of altering a schema. */
  ensureArchiveSchema(i: { tenantId: string; databaseName: string; roleName: string }): Promise<void>;
  readArchiveSchema(tenantId: string, roleName: string, databaseName: string): Promise<ArchiveSchemaReadback>;
  /** Apply the manifest, create the LDAP secret if absent, and wait for the LDAP store to be ready. */
  applyEngine(spec: DicomEngineSpec): Promise<void>;
  /** Run the refresher pod once and return whether the descriptor was newly created. Throws unless the read-back markers were printed. */
  syncDescriptor(spec: DicomEngineSpec): Promise<{ mode: 'created' | 'refreshed' }>;
  /** Wait for the archive to roll out ready; `restart` first restarts it (the AE binding of a newly created descriptor). */
  rolloutArchive(spec: DicomEngineSpec, restart: boolean): Promise<void>;
  /** Apply the tenant's gateway (Deployment, Service, NetworkPolicy). Idempotent: this is also the self-heal of a deleted gateway. */
  applyGateway(spec: DicomEngineSpec): Promise<void>;
  /** Wait, bounded, for the gateway Deployment to roll out ready. */
  rolloutGateway(spec: DicomEngineSpec): Promise<void>;
  /** Delete the gateway objects (idempotent). Runs BEFORE removeEngine: nothing may serve a tenant whose archive is going away. */
  removeGateway(tenantId: string): Promise<void>;
  readEngine(tenantId: string): Promise<DicomEngineRead>;
  /** The engines node pool placement this host renders (#5627); the placement reconciler hashes it. Absent = no pool. */
  readonly enginePlacement?: EnginePlacement;
  /** Tenant gateways of a stamp and the placement term each was applied with (#5627). Absent on a host that cannot list. */
  listGatewayPlacements?(stampId: string): Promise<Array<{ tenantId: string; placement: string }>>;
  /** Delete every object of the engine (idempotent) and read the removal back. */
  removeEngine(tenantId: string): Promise<void>;
}

export interface DicomEngineJobDeps {
  stamps: Collection<StampDoc>;
  tenants: Collection<TenantDoc>;
  arm: TenantArm;
  storage: DicomStorageHost;
  hashes: ContentHashHost;
  engine: DicomEngineHost;
}

/** The kind tenant.create chains: with an engine host, ensure-engine (it runs the storage body first); without one, storage only. */
export function dicomEnsureKind(hasEngineHost: boolean): string {
  return hasEngineHost ? ENSURE_ENGINE_KIND : ENSURE_STORAGE_KIND;
}

export function dicomEngineHandlers(deps: DicomEngineJobDeps): JobHandler[] {
  return [ensureEngineHandler(deps), dicomTenantTeardownHandler(deps)];
}

export function ensureEngineHandler(deps: DicomEngineJobDeps): JobHandler {
  const storage = ensureStorageHandler(deps);
  return {
    kind: ENSURE_ENGINE_KIND,
    subjectType: 'tenant',
    inputSchema: z.object({}).strict(),
    exclusiveGroup: TENANT_ENGINE_GROUP,
    async run(ctx: JobContext): Promise<void> {
      // 1. Storage first: the grant below needs the table, and the descriptor needs the container.
      await storage.run(ctx);
      const tenant = await deps.tenants.get(ctx.job.subjectId);
      if (!tenant) throw new JobFailure('tenant_missing', 'the tenant record no longer exists');
      if (tenant.status !== 'active' && tenant.status !== 'creating') {
        throw new JobFailure('tenant_not_active', `the tenant is ${tenant.status}; an engine is delivered only to a creating or active tenant. Nothing was changed.`);
      }
      const stamp = await deps.stamps.get(tenant.stampId);
      if (!stamp) throw new JobFailure('stamp_missing', 'the tenant references a stamp that is not registered');
      const rg = stampResourceGroup(stamp.id, stamp.region);
      let tm;
      try {
        tm = await deps.arm.getTenantManifest(rg, tenant.id);
      } catch (e) {
        throw classifyArm(e);
      }
      if (tm.state !== 'found') throw new JobFailure('tenant_manifest_missing', `the tenant deployment lhds-tenant-${tenant.id} ${tm.state === 'absent' ? 'was not found' : 'returned no usable outputs'} in ${rg}; run tenant.create for ${tenant.id} first. No engine was delivered.`);
      const names = tenantNames(stamp.id, tenant.id);
      const m = tm.value;
      const clientId = m.identityClientId ?? '';
      if (!GUID.test(clientId) || !GUID.test(m.identityPrincipalId)) {
        throw new JobFailure(
          'tenant_manifest_dicom_identity_missing',
          `the tenant deployment manifest has no usable identityClientId / identityPrincipalId (the deployed tenant.bicep predates the DICOM federated credential); redeploy the tenant (tenant.create) so ${names.identityName} is federated to the engine ServiceAccount. No engine was delivered.`,
        );
      }
      const spec: DicomEngineSpec = {
        tenantId: tenant.id,
        databaseName: names.databaseName,
        identity: { name: names.identityName, clientId, principalId: m.identityPrincipalId },
        blob: { account: m.pixelAccountName, endpoint: dicomBlobEndpoint(m.pixelAccountName, stamp.cloud as Cloud), suffix: STORAGE_SUFFIX_BY_CLOUD[stamp.cloud as Cloud], container: PIXEL_CONTAINER },
        stampBaseUrl: stamp.baseUrl,
      };

      // 2. PostgreSQL principal + least-privilege grant, read back from the catalog.
      let rb = await deps.engine.readDatabaseAccess(tenant.id, spec.identity.name, spec.databaseName);
      if (assessAccess(rb, spec).length > 0) {
        await deps.engine.ensureDatabaseAccess({ tenantId: tenant.id, databaseName: spec.databaseName, roleName: spec.identity.name, principalId: spec.identity.principalId });
        await ctx.receipt('access.ensured', `role=${spec.identity.name} database=${spec.databaseName}`);
        rb = await deps.engine.readDatabaseAccess(tenant.id, spec.identity.name, spec.databaseName);
      }
      const wrong = assessAccess(rb, spec);
      await ctx.receipt('access.readback', `problems=${wrong.length} privileges=${rb.tablePrivileges.join('+')} updatable=${rb.updatableColumns.join('+')}`);
      if (wrong.length > 0) throw new JobFailure('readback_mismatch', `the database access of ${spec.identity.name} does not read back as intended: ${wrong.join('; ')}. The engine was NOT delivered.`);

      // 2b. The archive schema, BEFORE the archive starts: the image ships none, so without this every archive query is an HTTP 500.
      let sb = await deps.engine.readArchiveSchema(tenant.id, spec.identity.name, spec.databaseName);
      if (archiveSchemaState(sb.tables) === 'absent' && sb.legacyPublicTables.length > 0) throw new JobFailure('archive_schema_legacy_public', archiveLegacyPublicMessage(sb.legacyPublicTables, spec.databaseName));
      if (archiveSchemaState(sb.tables) === 'conflict') throw new JobFailure('archive_schema_conflict', `${archiveSchemaConflict(sb.tables)} The engine was NOT delivered.`);
      if (assessArchiveSchema(sb).length > 0) {
        await deps.engine.ensureArchiveSchema({ tenantId: tenant.id, databaseName: spec.databaseName, roleName: spec.identity.name });
        await ctx.receipt('archive.schema.ensured', `version=${ARCHIVE_SCHEMA_VERSION} database=${spec.databaseName} role=${spec.identity.name}`);
        sb = await deps.engine.readArchiveSchema(tenant.id, spec.identity.name, spec.databaseName);
      }
      const schemaProblems = assessArchiveSchema(sb);
      await ctx.receipt('archive.schema.readback', `problems=${schemaProblems.length} tables=${sb.tables.length}/${ARCHIVE_TABLES.length} privilegeGaps=${sb.privilegeGaps.length} sequenceGaps=${sb.sequenceGaps.length} excess=${sb.excess.length}`);
      if (schemaProblems.length > 0) throw new JobFailure('readback_mismatch', `the dcm4chee archive schema of ${spec.databaseName} does not read back as intended: ${schemaProblems.join('; ')}. The engine was NOT delivered.`);

      // 3. The engine objects, then the descriptor, then the archive.
      await deps.engine.applyEngine(spec);
      await ctx.receipt('engine.applied', `tenant=${tenant.id} archive=${dicomNames(tenant.id).archive}`);
      const sync = await deps.engine.syncDescriptor(spec);
      await ctx.receipt('descriptor.synced', `mode=${sync.mode} storageId=${DESCRIPTOR_STORAGE_ID} endpoint=${spec.blob.endpoint}`);
      await deps.engine.rolloutArchive(spec, sync.mode === 'created');
      // 4. The gateway, only after the archive is ready. Applied on EVERY ensure, so a gateway deleted out of band is re-created.
      await deps.engine.applyGateway(spec);
      await ctx.receipt('gateway.applied', `tenant=${tenant.id} gateway=${dicomNames(tenant.id).gateway}`);
      await deps.engine.rolloutGateway(spec);
      const present = await deps.engine.readEngine(tenant.id);
      await ctx.receipt('engine.readback', `archive=${present.archivePresent} ldap=${present.ldapPresent} refresher=${present.refresherPresent} gateway=${present.gatewayPresent}`);
      if (!present.archivePresent || !present.ldapPresent || !present.refresherPresent || !present.gatewayPresent) {
        throw new JobFailure('readback_mismatch', `after the apply the engine objects read back archive=${present.archivePresent} ldap=${present.ldapPresent} refresher=${present.refresherPresent} gateway=${present.gatewayPresent}`);
      }
    },
  };
}

export function dicomTenantTeardownHandler(deps: Pick<DicomEngineJobDeps, 'stamps' | 'tenants' | 'engine'>): JobHandler {
  return {
    kind: TEARDOWN_KIND,
    subjectType: 'tenant',
    exclusiveGroup: TENANT_ENGINE_GROUP,
    inputSchema: z.strictObject({ confirmTenantId: z.string().min(1).max(60) }),
    async run(ctx: JobContext): Promise<void> {
      if (ctx.input.confirmTenantId !== ctx.job.subjectId) throw new JobFailure('confirmation_mismatch', 'confirmTenantId does not equal the tenant id; nothing was changed');
      const tenant = await deps.tenants.get(ctx.job.subjectId);
      if (!tenant) throw new JobFailure('tenant_missing', 'the tenant record no longer exists');
      if (tenant.status !== 'destroying') {
        throw new JobFailure('tenant_not_destroying', `the tenant is ${tenant.status}; a DICOM engine is torn down only as part of tenant.destroy, which marks the tenant destroying first. Nothing was changed.`);
      }
      const stamp = await deps.stamps.get(tenant.stampId);
      if (!stamp) throw new JobFailure('stamp_missing', 'the tenant references a stamp that is not registered');
      // The gateway first: it must not outlive the archive it fronts.
      await deps.engine.removeGateway(tenant.id);
      await deps.engine.removeEngine(tenant.id);
      const left = await deps.engine.readEngine(tenant.id);
      await ctx.receipt('dicom.engine.removed', `tenant=${tenant.id} archive=${left.archivePresent} ldap=${left.ldapPresent} refresher=${left.refresherPresent} gateway=${left.gatewayPresent}`);
      if (left.archivePresent || left.ldapPresent || left.refresherPresent || left.gatewayPresent) {
        throw new JobFailure('teardown_incomplete', 'part of the DICOM engine is still present after removal; the tenant database was NOT touched and the principal was kept. Retry the job.');
      }
      // The principal goes only after the engine that used it. The name is derived (tenantNames), so this needs no manifest.
      const names = tenantNames(stamp.id, tenant.id);
      await deps.engine.removeDatabaseAccess(tenant.id, names.identityName, names.databaseName);
      const rb = await deps.engine.readDatabaseAccess(tenant.id, names.identityName, names.databaseName);
      // A database that was never created (create died first) is already removed: success, recorded as not_found.
      await ctx.receipt('dicom.access.removed', `role=${names.identityName} exists=${rb.roleExists} database=${names.databaseName} database_exists=${rb.databaseExists ?? 'unknown'}${rb.databaseExists === false ? ' outcome=not_found' : ''}`);
      if (rb.roleExists) throw new JobFailure('teardown_incomplete', `the principal ${names.identityName} still exists after removal; retry the job before tenant.destroy drops the database`);
    },
  };
}
