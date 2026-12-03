// The per-tenant DICOMweb gateway workload (LHDS W3-4, #5555; operator decision 2026-12-02: ONE gateway PER TENANT), rendered by the
// control plane next to that tenant's archive so no user step binds it (auto-bind-by-default.md).
//
// The gateway (apps/loom-health-dicom-gateway) is the only path to the archive: it authorizes every request through the PDP and
// proxies to `<archive URL template>/dcm4chee-arc/aets/<AET>/rs/...`. The archive NetworkPolicy (renderArchivePolicy) admits exactly
// the pods this file renders: namespace loom-health, BOTH labels app.kubernetes.io/name=loom-health-dicom-gateway AND
// loom.health/tenant=<tenant>, on 8080. Drop either label and the archive refuses the gateway (tests pin both sides).

import { ANN_PLACEMENT, placementTerm, podPlacement, type EnginePlacement } from './engine-placement.js';
import { JobFailure } from './types.js';
import { ARCHIVE_AE_TITLE, ARCHIVE_PORT, dicomNames, GATEWAY_NAME_LABEL, TENANT_LABEL } from './dicom-tenant-engine.js';
import { ENGINE_EDGE_PEERS, ENGINE_INGRESS_PEERS, type IngressPeer } from './fhir-tenant-config.js';

export const GATEWAY_PORT = 8080;
/** The gateway's own health route (apps/loom-health-dicom-gateway/src/server.ts): 200 {"ok":true} without a token, no PDP or archive call. */
export const GATEWAY_HEALTH_PATH = '/healthz';
/** `node` in node:22-slim (the gateway image's `USER node`); numeric so runAsNonRoot can be verified by the kubelet. */
export const GATEWAY_RUN_AS_USER = 1000;

export interface GatewayRenderInput {
  tenantId: string;
  /** Digest-pinned gateway image. */
  image: string;
  namespace: string;
  /** In-cluster PDP BASE url (no path): the gateway appends /v1/data/lhds/authz/decision itself (src/pdp.ts). */
  pdpUrl: string;
  /** The registry's stamp.baseUrl: the root of the bases the PDP bundle holds (pdp-stamp-data.ts tenantBases). */
  stampBaseUrl: string;
  /** Engines node pool selector and toleration (#5627); undefined on a stamp without the pool. */
  placement?: EnginePlacement;
}

/**
 * LOOM_DICOM_GW_PUBLIC_BASE. The gateway sends the PDP `base = <publicBase>/<tenant>/dicomweb`, which must equal the bundle's
 * `<stampBaseUrl minus trailing slashes>/<tenant>/dicomweb` (pdp-stamp-data.ts tenantBases) byte for byte; a test compares the two.
 */
export function gatewayPublicBase(stampBaseUrl: string): string {
  return stampBaseUrl.replace(/\/+$/, '');
}

/** LOOM_DICOM_GW_ARCHIVE_URL_TEMPLATE: the archive Service is `dcm-{tenant}` on 8080; the gateway itself appends /dcm4chee-arc/aets/<AET>/rs. */
export function gatewayArchiveUrlTemplate(namespace: string): string {
  return `http://dcm-{tenant}.${namespace}.svc:${ARCHIVE_PORT}`;
}

function checkPdpBase(pdpUrl: string): string {
  let u: URL;
  try {
    u = new URL(pdpUrl);
  } catch {
    throw new JobFailure('pdp_url_invalid', 'the PDP url is not a URL; without it every gateway request is answered 503, so no gateway is configured');
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash || u.pathname !== '/') {
    throw new JobFailure('pdp_url_invalid', 'the PDP url must be the OPA base url, http(s), with no path, credentials, query or fragment (the gateway appends /v1/data/lhds/authz/decision itself). Fix LOOM_HEALTH_CP_PDP_URL and re-run');
  }
  return u.toString().replace(/\/$/, '');
}

/** The gateway container's environment, sorted for a stable manifest. */
export function gatewayEnv(i: GatewayRenderInput): Array<{ name: string; value: string }> {
  const env: Record<string, string> = {
    LOOM_DICOM_GW_PDP_URL: checkPdpBase(i.pdpUrl),
    LOOM_DICOM_GW_PUBLIC_BASE: gatewayPublicBase(i.stampBaseUrl),
    LOOM_DICOM_GW_ARCHIVE_URL_TEMPLATE: gatewayArchiveUrlTemplate(i.namespace),
    LOOM_DICOM_GW_ARCHIVE_AET: ARCHIVE_AE_TITLE,
    LOOM_DICOM_GW_PORT: String(GATEWAY_PORT),
  };
  return Object.keys(env).sort().map((name) => ({ name, value: env[name] as string }));
}

/** Pod labels the archive NetworkPolicy selects on, plus `app` for this workload's own Service and policy. */
export function gatewayPodLabels(tenantId: string): Record<string, string> {
  return { app: dicomNames(tenantId).gateway, [GATEWAY_NAME_LABEL.key]: GATEWAY_NAME_LABEL.value, [TENANT_LABEL]: tenantId };
}

/** Ingress to the gateway: the same peers as the FHIR engine (probe namespace, konnectivity, stamp edge router), 8080 only, this tenant's pod only. */
export function renderGatewayPolicy(tenantId: string, ns: string, labels: Record<string, string>, peers: readonly IngressPeer[] = [...ENGINE_INGRESS_PEERS, ...ENGINE_EDGE_PEERS]): Record<string, unknown> {
  const n = dicomNames(tenantId);
  for (const p of peers) {
    if (Object.keys(p.namespaceSelector?.matchLabels ?? {}).length === 0) throw new JobFailure('network_policy_peer_unscoped', 'refusing an ingress peer with an empty namespace selector: it would admit every namespace');
    if (p.podSelector && Object.keys(p.podSelector.matchLabels ?? {}).length === 0) throw new JobFailure('network_policy_peer_unscoped', 'refusing an ingress peer with an empty pod selector: it would admit every pod in the namespace');
  }
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: n.gateway, namespace: ns, labels },
    spec: {
      podSelector: { matchLabels: { app: n.gateway, [TENANT_LABEL]: tenantId } },
      policyTypes: ['Ingress'],
      ingress: [{ from: [...peers], ports: [{ protocol: 'TCP', port: GATEWAY_PORT }] }],
    },
  };
}

/** Deployment + Service + NetworkPolicy of one tenant gateway, as a kubectl `List` (JSON is valid YAML). */
export function renderGatewayManifest(i: GatewayRenderInput): string {
  const n = dicomNames(i.tenantId);
  const ns = i.namespace;
  const labels = {
    app: n.gateway,
    'app.kubernetes.io/managed-by': 'loom-health-cp',
    'app.kubernetes.io/part-of': 'loom-health',
    'loom.health/component': 'gateway',
    [TENANT_LABEL]: i.tenantId,
  };
  const probe = { httpGet: { path: GATEWAY_HEALTH_PATH, port: GATEWAY_PORT } };
  const list = {
    apiVersion: 'v1',
    kind: 'List',
    items: [
      {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        // Applied LAST in ensure-engine, so this annotation being current means every DICOM workload of the tenant was applied with it (#5627).
        metadata: { name: n.gateway, namespace: ns, labels, annotations: { [ANN_PLACEMENT]: placementTerm(i.placement) } },
        spec: {
          replicas: 1,
          selector: { matchLabels: { app: n.gateway } },
          template: {
            metadata: { labels: gatewayPodLabels(i.tenantId) },
            spec: {
              ...podPlacement(i.placement),
              // The gateway makes no Azure or Kubernetes API call: no token is mounted and no workload identity is requested.
              automountServiceAccountToken: false,
              securityContext: { runAsNonRoot: true, runAsUser: GATEWAY_RUN_AS_USER, seccompProfile: { type: 'RuntimeDefault' } },
              containers: [
                {
                  name: 'gateway',
                  image: i.image,
                  imagePullPolicy: 'IfNotPresent',
                  env: gatewayEnv(i),
                  ports: [{ name: 'http', containerPort: GATEWAY_PORT }],
                  resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { memory: '512Mi' } },
                  securityContext: { allowPrivilegeEscalation: false, privileged: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
                  volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
                  startupProbe: { ...probe, periodSeconds: 3, failureThreshold: 20 },
                  readinessProbe: { ...probe, periodSeconds: 10, timeoutSeconds: 3 },
                  livenessProbe: { ...probe, periodSeconds: 20, timeoutSeconds: 3, failureThreshold: 6 },
                },
              ],
              volumes: [{ name: 'tmp', emptyDir: {} }],
            },
          },
        },
      },
      { apiVersion: 'v1', kind: 'Service', metadata: { name: n.gateway, namespace: ns, labels }, spec: { type: 'ClusterIP', selector: { app: n.gateway }, ports: [{ name: 'http', port: GATEWAY_PORT, targetPort: 'http' }] } },
      renderGatewayPolicy(i.tenantId, ns, labels),
    ],
  };
  return JSON.stringify(list);
}

/** `kubectl apply -f -` of the gateway manifest. Idempotent: a deleted gateway is re-created by the next ensure (self-heal). */
export function gatewayApplyScript(manifest: string): string {
  const delim = 'LOOM_GATEWAY_EOF';
  if (manifest.includes(delim)) throw new JobFailure('manifest_unsafe', 'the rendered gateway manifest contains the heredoc delimiter; nothing was sent');
  return ['set -e', `kubectl apply -f - <<'${delim}'`, manifest, delim, 'echo LOOM_GATEWAY_APPLIED=1'].join('\n');
}
