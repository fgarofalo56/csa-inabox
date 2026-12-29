/**
 * Azure Container Apps ARM management-plane client.
 *
 * Targets Microsoft.App/containerApps/{name} + the parent managedEnvironments
 * for workload-profile changes. Scale axis surfaced by Loom:
 *   - workloadProfileName — WHICHEVER profiles the app's managed environment
 *     declares, read at runtime by {@link listEnvWorkloadProfiles}
 *   - minReplicas / maxReplicas
 *
 * Auth: ChainedTokenCredential(UAMI, DefaultAzureCredential). The UAMI must
 * hold "Container Apps Contributor" (or broader "Contributor") on the RG so
 * it can PATCH the container app and (for new workload profiles) PATCH the
 * managed environment.
 *
 * Workload profile gotcha, and what #3895 changed about it: an app can ONLY be
 * bound to a profile its environment declares, and a Consumption-only
 * environment declares only `Consumption`. This module used to send whatever
 * name it was given and pass ARM's 400 back verbatim. That reads to an operator
 * as a broken platform rather than an unavailable option, and it meant the
 * Console could offer eight profiles against an environment that had two.
 * `updateContainerAppScale` now pre-validates against the environment's own
 * declared set and refuses with that set named; a FAILED environment read
 * refuses too, saying the set could not be established rather than asserting
 * the profile is wrong (deploy-integrity.md R7).
 *
 * No mocks. Real ARM REST only.
 */

import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import {
  DefaultAzureCredential,
  ManagedIdentityCredential,
  ChainedTokenCredential,
} from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import { armBase, armScope } from './cloud-endpoints';

const ARM_SCOPE = armScope();
const ACA_API = '2024-03-01';
// For the apps themselves: the version of the bicep. Older than 2024-02-02-preview drops
// identitySettings, and a read-then-PUT would then hand a secret-reading identity to the
// container's code.
const ACA_APP_API = '2025-02-02-preview';

/**
 * SYNTACTIC allowlist of workload-profile names — the shape check that stops a
 * free-form string reaching ARM. It is NOT the set an environment can actually
 * bind, and treating it as one was #3895.
 *
 * MEASURED 2026-08-24: the Console's Scaling surface offered all eight D/E
 * profiles from this constant, while the live Commercial environment
 * `cae-csa-loom-centralus` declared exactly `Consumption` and `D8`. An app can
 * only be PATCHed onto a profile its ENVIRONMENT declares, so seven of the eight
 * non-Consumption options rendered, accepted the click, and were rejected by ARM
 * with a raw 400 — the `no-vaporware.md` sibling of a button with no handler.
 *
 * The picker is now populated by {@link listEnvWorkloadProfiles}, which reads
 * the environment. This constant stays as the injection guard for the MCP deploy
 * route's structured options (`app/api/admin/mcp-servers/deploy/route.ts`), and
 * per `cloud-parity.md` it must remain a SUPERSET check only — the declared set
 * is per-environment and therefore per-cloud, and hard-coding it would re-create
 * the same defect in a sovereign boundary.
 */
export const ACA_WORKLOAD_PROFILES = new Set([
  'Consumption', 'D4', 'D8', 'D16', 'D32', 'E4', 'E8', 'E16', 'E32',
]);

/**
 * Allowlisted env-var name prefixes the MCP deploy path accepts. Per
 * loom-no-freeform-config.md the deploy method never takes an arbitrary
 * env/secrets blob — every env name must match one of these prefixes (or the
 * standard telemetry/identity keys app-deployments.bicep already injects), so
 * a caller cannot inject an unrelated variable through the structured options.
 */
const MCP_ENV_NAME_RE = /^(LOOM_|MCP_|AZURE_|APPLICATIONINSIGHTS_|KEYVAULT_|CSA_LOOM_)[A-Z0-9_]*$/;

const uamiClientId = process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID;
const credential: ChainedTokenCredential | DefaultAzureCredential = uamiClientId
  ? new ChainedTokenCredential(
      new AcaManagedIdentityCredential(),
      new ManagedIdentityCredential({ clientId: uamiClientId }),
      new DefaultAzureCredential(),
    )
  : new DefaultAzureCredential();

export class AcaArmError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message?: string) {
    super(message || `Container Apps ARM call failed (${status})`);
    this.name = 'AcaArmError';
    this.status = status;
    this.body = body;
  }
}

export interface AcaConfig {
  subscriptionId: string;
  resourceGroup: string;
}

export class AcaNotConfiguredError extends Error {
  constructor(public missing: string[]) {
    super(`Container Apps not configured. Missing env: ${missing.join(', ')}`);
    this.name = 'AcaNotConfiguredError';
  }
}

export function readAcaConfig(): AcaConfig {
  const missing: string[] = [];
  const subscriptionId = process.env.LOOM_SUBSCRIPTION_ID || '';
  const resourceGroup = process.env.LOOM_ACA_RG || process.env.LOOM_ADMIN_RG || '';
  if (!subscriptionId) missing.push('LOOM_SUBSCRIPTION_ID');
  if (!resourceGroup) missing.push('LOOM_ACA_RG (or LOOM_ADMIN_RG)');
  if (missing.length) throw new AcaNotConfiguredError(missing);
  return { subscriptionId, resourceGroup };
}

/**
 * CANONICALIZATION GUARD for the app-name path segment (#4279 review finding 1).
 *
 * The name is interpolated into an ARM URL and handed to `fetch`, whose WHATWG
 * URL parser resolves `.` and `..` segments BEFORE the request goes out. Any
 * caller that decides something about a name — a refusal table, an allowlist, a
 * lookup keyed on the string — decides it about the RAW string, while ARM
 * receives the CANONICALIZED one. MEASURED against this module with `fetch`
 * stubbed: `loom-x/../loom-risingwave` produced a PATCH to
 * `…/containerApps/loom-risingwave` while every string-keyed check upstream saw
 * a name it had no opinion about.
 *
 * So the invariant this guard establishes is narrow and exact: THE NAME THE
 * CALLER JUDGED IS THE NAME ARM RECEIVES. A charset with no `/`, `\`, `.`, `%`,
 * `?`, `#`, or whitespace cannot be rewritten by the URL parser, so raw and
 * canonical are the same string.
 *
 * It is deliberately NOT a re-implementation of Azure's container-app naming
 * rules (2–32 chars, lowercase, ends alphanumeric). ARM validates those, and
 * duplicating them here would fork a second source of truth that drifts — the
 * exact shape `cloud-parity.md` warns about for the workload-profile list above.
 * A name this guard admits and ARM rejects still gets ARM's own error; a name
 * this guard admits can only ever address the resource it spells.
 *
 * `appUrl` is the choke point on purpose: eight functions in this module reach
 * it with a caller-supplied name (`getContainerApp`, `getContainerAppRaw`,
 * `updateContainerAppEnv`, `updateContainerAppScale`, `updateContainerAppImage`,
 * `getContainerAppImage`, `deployMcpContainerApp`, `createMcpContainerApp` — the
 * last two issuing full-resource PUTs). Guarding one of them would leave the
 * class open; guarding here covers callers 3..n by construction.
 */
const ACA_URL_SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;

function appUrl(cfg: AcaConfig, name: string): string {
  if (typeof name !== 'string' || !ACA_URL_SAFE_NAME_RE.test(name)) {
    throw new AcaArmError(
      400,
      undefined,
      `Invalid container-app name. A name must be 1–63 characters of letters, digits and hyphens, starting with a letter or digit — the request named ${JSON.stringify(String(name)).slice(0, 80)}. Names outside that set can be rewritten by URL canonicalization, so the resource acted on would not be the one named.`,
    );
  }
  return `${armBase()}/subscriptions/${cfg.subscriptionId}/resourceGroups/${cfg.resourceGroup}/providers/Microsoft.App/containerApps/${name}`;
}

function rgUrl(cfg: AcaConfig): string {
  return `${armBase()}/subscriptions/${cfg.subscriptionId}/resourceGroups/${cfg.resourceGroup}/providers/Microsoft.App/containerApps`;
}

/** managedEnvironments/{env}/storages/{name} URL — the Azure Files mount registration. */
function storageUrl(cfg: AcaConfig, envName: string, storageName: string): string {
  return `${armBase()}/subscriptions/${cfg.subscriptionId}/resourceGroups/${cfg.resourceGroup}/providers/Microsoft.App/managedEnvironments/${envName}/storages/${storageName}`;
}

/**
 * #5764: managedEnvironments/storages API that accepts `azureFile.identity`
 * (managed-identity SMB mount). Used ONLY for an identity-mount storages PUT;
 * the key path and the rest of this client stay on ACA_API. Must match the
 * bicep (admin-plane/main.bicep mcpEnvStorage) so the admin re-PUT does not
 * regress the deployed mount.
 */
export const ACA_ENV_STORAGE_API = '2026-03-02-preview';

const STORAGE_API = '2023-01-01';

/** Microsoft.Storage/storageAccounts/{name}/listKeys URL. */
function storageListKeysUrl(cfg: AcaConfig, account: string, rg: string): string {
  return `${armBase()}/subscriptions/${cfg.subscriptionId}/resourceGroups/${rg}/providers/Microsoft.Storage/storageAccounts/${account}/listKeys`;
}

async function callArm(url: string, init?: RequestInit): Promise<Response> {
  const t = await credential.getToken(ARM_SCOPE);
  if (!t?.token) throw new AcaArmError(401, undefined, 'Failed to acquire ARM token');
  return armCountedFetch(url, {
    ...init,
    headers: {
      ...(init?.headers || {}),
      authorization: `Bearer ${t.token}`,
      'content-type': 'application/json',
    },
  });
}

export interface ContainerAppInfo {
  id: string;
  name: string;
  location: string;
  workloadProfileName?: string;
  minReplicas?: number;
  maxReplicas?: number;
  provisioningState?: string;
  /**
   * ARM id of the managed environment this app runs in. #3895 — the app can
   * only be PATCHed onto a profile THIS environment declares, so the caller
   * needs the id to ask which those are.
   */
  managedEnvironmentId?: string;
}

function shape(raw: any): ContainerAppInfo {
  const props = raw?.properties || {};
  const tmpl = props?.template || {};
  return {
    id: raw?.id,
    name: raw?.name,
    location: raw?.location,
    workloadProfileName: props?.workloadProfileName,
    minReplicas: tmpl?.scale?.minReplicas,
    maxReplicas: tmpl?.scale?.maxReplicas,
    provisioningState: props?.provisioningState,
    // ARM emits `environmentId`; `managedEnvironmentId` is the older spelling and
    // bicep still writes it. Read both — a shape that knows only one silently
    // yields "no environment", which the caller would have to render as an
    // unexplained empty picker.
    managedEnvironmentId: props?.environmentId || props?.managedEnvironmentId,
  };
}

/** One workload profile a managed environment DECLARES. */
export interface AcaWorkloadProfile {
  /** The name an app's `workloadProfileName` must match, e.g. 'Consumption', 'D8'. */
  name: string;
  /** ARM's profile type, e.g. 'Consumption' | 'D8'. */
  workloadProfileType?: string;
  minimumCount?: number;
  maximumCount?: number;
}

/**
 * The workload profiles a managed environment DECLARES — the only profiles an
 * app in it can be moved onto (#3895).
 *
 * `envRef` is the environment's ARM id (as carried on
 * {@link ContainerAppInfo.managedEnvironmentId}) or its bare name, in which case
 * it is resolved in the configured subscription + RG.
 *
 * FAILS CLOSED and says why. A read failure returns nothing and THROWS: the
 * caller must be able to tell "this environment declares only Consumption and
 * D8" from "I could not ask", because rendering the second as the first is the
 * `deploy-integrity.md` R7 defect one layer up — an empty picker asserting the
 * environment has no profiles when in truth nobody looked.
 */
export async function listEnvWorkloadProfiles(envRef: string): Promise<AcaWorkloadProfile[]> {
  const ref = String(envRef || '').trim();
  if (!ref) throw new AcaArmError(400, undefined, 'listEnvWorkloadProfiles: no environment reference supplied');
  const url = ref.startsWith('/subscriptions/')
    ? `${armBase()}${ref}?api-version=${ACA_API}`
    : (() => {
        const cfg = readAcaConfig();
        return `${armBase()}/subscriptions/${cfg.subscriptionId}/resourceGroups/${cfg.resourceGroup}`
          + `/providers/Microsoft.App/managedEnvironments/${ref}?api-version=${ACA_API}`;
      })();
  const r = await callArm(url);
  if (!r.ok) {
    throw new AcaArmError(r.status, await r.text(), `listEnvWorkloadProfiles(${ref}) failed ${r.status}`);
  }
  const j: any = await r.json();
  const raw = j?.properties?.workloadProfiles;
  // A Consumption-only environment omits the array entirely. That is not an
  // unreadable answer — it declares exactly one profile, `Consumption`, and the
  // picker must offer it rather than nothing.
  if (!Array.isArray(raw)) return [{ name: 'Consumption', workloadProfileType: 'Consumption' }];
  return raw
    .filter((p: any) => p && typeof p.name === 'string' && p.name)
    .map((p: any) => ({
      name: String(p.name),
      workloadProfileType: p.workloadProfileType ? String(p.workloadProfileType) : undefined,
      minimumCount: typeof p.minimumCount === 'number' ? p.minimumCount : undefined,
      maximumCount: typeof p.maximumCount === 'number' ? p.maximumCount : undefined,
    }));
}

/** List the Loom container apps (Console + MCP + Copilot + Activator + Mirroring + Direct-Lake-Shim). */
export async function listContainerApps(): Promise<ContainerAppInfo[]> {
  const cfg = readAcaConfig();
  const r = await callArm(`${rgUrl(cfg)}?api-version=${ACA_APP_API}`);
  if (!r.ok) throw new AcaArmError(r.status, await r.text(), `listContainerApps failed ${r.status}`);
  const j: any = await r.json();
  return (j.value || []).map(shape);
}

/** A container app plus the profiles ITS environment declares (#3895). */
export interface ContainerAppWithProfiles extends ContainerAppInfo {
  /** Profile names selectable for this app, read from its environment. */
  availableProfiles: string[];
  /**
   * Why `availableProfiles` is empty, when it is. NEVER null alongside an empty
   * list — an unexplained empty picker is a claim the environment declares
   * nothing, which is not what a failed read establishes (R7).
   */
  profilesError: string | null;
}

/**
 * The apps, each carrying the profile set its OWN environment declares.
 *
 * One ARM read per DISTINCT environment, not per app. A per-environment failure
 * is carried on the apps that use it rather than failing the whole list: the
 * replica controls stay usable when only the profile read is denied.
 */
export async function listContainerAppsWithProfiles(): Promise<ContainerAppWithProfiles[]> {
  const apps = await listContainerApps();
  const envIds = [...new Set(apps.map((a) => a.managedEnvironmentId).filter((x): x is string => !!x))];
  const byEnv = new Map<string, { profiles: string[]; error: string | null }>();
  await Promise.all(envIds.map(async (envId) => {
    try {
      const profiles = await listEnvWorkloadProfiles(envId);
      byEnv.set(envId, { profiles: profiles.map((p) => p.name), error: null });
    } catch (e: any) {
      byEnv.set(envId, {
        profiles: [],
        error: `The managed environment's declared workload profiles could not be read, so the selectable set is `
          + `UNKNOWN — not empty. ${e?.message || String(e)}`,
      });
    }
  }));
  return apps.map((a) => {
    if (!a.managedEnvironmentId) {
      return {
        ...a,
        availableProfiles: [],
        profilesError: 'This app reports no managed-environment id, so the profiles it could be moved onto '
          + 'could not be determined. The replica controls are unaffected.',
      };
    }
    const hit = byEnv.get(a.managedEnvironmentId);
    return { ...a, availableProfiles: hit?.profiles ?? [], profilesError: hit?.error ?? null };
  });
}

export async function getContainerApp(name: string): Promise<ContainerAppInfo> {
  const cfg = readAcaConfig();
  const r = await callArm(`${appUrl(cfg, name)}?api-version=${ACA_APP_API}`);
  if (!r.ok) throw new AcaArmError(r.status, await r.text(), `getContainerApp(${name}) failed ${r.status}`);
  return shape(await r.json());
}

/** GET the full (unshaped) container app resource — needed when a caller must
 * read + mutate `properties.template` (e.g. env-var edits, which the shaped
 * accessor does not expose). */
async function getContainerAppRaw(name: string): Promise<any> {
  const cfg = readAcaConfig();
  const r = await callArm(`${appUrl(cfg, name)}?api-version=${ACA_APP_API}`);
  if (!r.ok) throw new AcaArmError(r.status, await r.text(), `getContainerApp(${name}) failed ${r.status}`);
  return r.json();
}

/** ACA secret names: lowercase alphanumerics + '-' only (RFC 1123-ish). Map an
 * env-var key (e.g. SESSION_SECRET) to a valid secret name (session-secret). */
export function envKeyToSecretName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

export interface EnvUpdateResult {
  name: string;
  provisioningState: string;
  /** Env var keys whose value changed (plain). */
  changed: string[];
  /** Secret-typed env var keys whose backing ACA secret was set. */
  secretsChanged: string[];
}

/**
 * Set environment variables on an existing container app, creating a NEW
 * REVISION (env vars are a revision-scope change — Azure Learn:
 * "the only way to update the Container App environment variables is by
 * creating a new revision"). Unlike `az containerapp update --set-env-vars`
 * (which merges), the ARM PATCH replaces `properties.template.containers`
 * wholesale — so we GET the full template, mutate the matching container's
 * `env` array in place, and PATCH the complete template back. Existing env
 * vars are preserved (merge semantics, matching the CLI).
 *
 * Secret-typed values (passed via `opts.secrets`) are stored as Container Apps
 * secrets first, then referenced via `secretRef`. To avoid clobbering OTHER
 * existing secrets (a PATCH of `configuration.secrets` replaces the array, and
 * GET returns secrets without values), we POST `listSecrets` to read the full
 * current set WITH values, upsert the changed ones, and PATCH the merged list.
 */
export async function updateContainerAppEnv(
  name: string,
  changes: Record<string, string>,
  opts?: { secrets?: Record<string, string> },
): Promise<EnvUpdateResult> {
  const cfg = readAcaConfig();
  const secrets = opts?.secrets || {};
  const changeKeys = Object.keys(changes);
  const secretKeys = Object.keys(secrets);
  if (changeKeys.length === 0 && secretKeys.length === 0) {
    throw new AcaArmError(400, undefined, 'updateContainerAppEnv: no changes supplied');
  }

  const raw = await getContainerAppRaw(name);
  const props = raw.properties || (raw.properties = {});
  const tmpl = props.template || (props.template = {});
  const containers: any[] = Array.isArray(tmpl.containers) ? tmpl.containers : [];
  if (containers.length === 0) {
    throw new AcaArmError(500, raw, `Container app ${name} has no containers in its template.`);
  }
  // Match the primary container by name (== app name) else fall back to first.
  const container = containers.find((c) => c?.name === name) || containers[0];
  const envArr: any[] = Array.isArray(container.env) ? container.env : (container.env = []);

  const upsertEnv = (key: string, patch: Record<string, unknown>) => {
    const existing = envArr.find((e) => e?.name === key);
    if (existing) {
      delete existing.value; delete existing.secretRef;
      Object.assign(existing, { name: key, ...patch });
    } else {
      envArr.push({ name: key, ...patch });
    }
  };

  // Plain env values.
  for (const k of changeKeys) upsertEnv(k, { value: changes[k] });

  // Secret-typed env values → ACA secrets + secretRef.
  let secretsChanged: string[] = [];
  if (secretKeys.length > 0) {
    const cfgObj = props.configuration || (props.configuration = {});
    // Read the full current secret set WITH values so we don't wipe them.
    let current: Array<{ name: string; value?: string }> = [];
    {
      const lr = await callArm(`${appUrl(cfg, name)}/listSecrets?api-version=${ACA_APP_API}`, { method: 'POST' });
      // The PATCH below replaces the whole set, so an unread set would delete every secret.
      if (!lr.ok) throw new AcaArmError(lr.status, await lr.text(), `The current secrets of ${name} could not be read (${lr.status}), so none were changed. Set secret values with the deployment.`);
      const lj: any = await lr.json();
      current = Array.isArray(lj?.value) ? lj.value : [];
    }
    const byName = new Map(current.map((s) => [s.name, { name: s.name, value: s.value }]));
    for (const k of secretKeys) {
      const sn = envKeyToSecretName(k);
      byName.set(sn, { name: sn, value: secrets[k] });
      upsertEnv(k, { secretRef: sn });
      secretsChanged.push(k);
    }
    cfgObj.secrets = Array.from(byName.values());
  }

  const body: any = { properties: { template: tmpl } };
  if (secretKeys.length > 0) body.properties.configuration = props.configuration;

  const r = await callArm(
    `${appUrl(cfg, name)}?api-version=${ACA_APP_API}`,
    { method: 'PATCH', body: JSON.stringify(body) },
  );
  if (!r.ok && r.status !== 202) {
    throw new AcaArmError(r.status, await r.text(), `updateContainerAppEnv(${name}) failed ${r.status}`);
  }
  let provisioningState = 'Updating';
  if (r.status !== 202) {
    try { provisioningState = (await r.json())?.properties?.provisioningState || 'Updating'; } catch { /* keep */ }
  }
  return { name, provisioningState, changed: changeKeys, secretsChanged };
}

/**
 * PATCH workloadProfileName + replicas on one container app.
 *
 * #3895 — a profile change is PRE-VALIDATED against the profiles the app's OWN
 * environment declares, and refused with that list when it does not match.
 * Before this, an undeclared profile went to ARM and came back as a raw 400 the
 * operator could not distinguish from "the platform is broken".
 *
 * The pre-flight reads the environment; if that read FAILS the change is refused
 * rather than attempted, and the message says the set could not be established
 * rather than asserting the profile is invalid (R7). Replica-only changes skip
 * the pre-flight entirely — they do not touch the profile.
 */
export async function updateContainerAppScale(
  name: string,
  opts: { workloadProfileName?: string; minReplicas?: number; maxReplicas?: number },
): Promise<ContainerAppInfo> {
  const cfg = readAcaConfig();
  if (opts.workloadProfileName) {
    const current = await getContainerApp(name);
    if (!current.managedEnvironmentId) {
      throw new AcaArmError(
        409, undefined,
        `Container app ${name} reports no managed-environment id, so the profiles it can be moved onto could `
        + 'not be established. Refusing the profile change rather than sending one ARM would reject for a '
        + 'reason this message would then have to guess at.',
      );
    }
    // A read failure here THROWS out of this function, which is correct: it
    // states what happened (the environment could not be read) instead of
    // letting an unvalidated PATCH produce a 400 that says something else.
    const declared = await listEnvWorkloadProfiles(current.managedEnvironmentId);
    const names = declared.map((p) => p.name);
    if (!names.includes(opts.workloadProfileName)) {
      throw new AcaArmError(
        400, { declaredProfiles: names },
        `Workload profile "${opts.workloadProfileName}" is not declared by this app's managed environment, so `
        + `it cannot be bound. The environment declares: ${names.join(', ') || '(none)'}. Declare the profile `
        + 'on the environment first (platform/fiab/bicep — managedEnvironments.properties.workloadProfiles), '
        + 'then retry.',
      );
    }
  }
  const body: any = { properties: {} };
  if (opts.workloadProfileName) body.properties.workloadProfileName = opts.workloadProfileName;
  if (typeof opts.minReplicas === 'number' || typeof opts.maxReplicas === 'number') {
    body.properties.template = {
      scale: {
        minReplicas: opts.minReplicas,
        maxReplicas: opts.maxReplicas,
      },
    };
  }
  const r = await callArm(
    `${appUrl(cfg, name)}?api-version=${ACA_APP_API}`,
    { method: 'PATCH', body: JSON.stringify(body) },
  );
  if (!r.ok && r.status !== 202) {
    throw new AcaArmError(r.status, await r.text(), `updateContainerAppScale(${name}) failed ${r.status}`);
  }
  if (r.status === 202) {
    return {
      id: name, name, location: 'unknown',
      workloadProfileName: opts.workloadProfileName,
      minReplicas: opts.minReplicas, maxReplicas: opts.maxReplicas,
      provisioningState: 'Updating',
    };
  }
  return shape(await r.json());
}

export interface ImageRollResult {
  name: string;
  /** The image the matching container served BEFORE the PATCH. */
  fromImage: string;
  /** The image the container was rolled TO. */
  toImage: string;
  /** ARM provisioningState after the PATCH (or 'Updating' for an async 202). */
  provisioningState: string;
}

/**
 * Roll a single container app to a new image — the in-product update path.
 *
 * GET the full resource, swap the matching container's `image` (preserving every
 * other bicep-declared property: env, secrets, ingress, probes, scale,
 * registries, identity), then PATCH the template back. With
 * activeRevisionsMode 'Single' the new revision replaces the old one, so expect
 * a brief restart of the rolled app. Returns the before/after image + the ARM
 * provisioningState. Throws AcaArmError verbatim so the caller can surface the
 * precise ARM message (e.g. ImagePullBackOff for an image that isn't published).
 *
 * No registries mutation: the updater targets PUBLIC ghcr.io images, which need
 * no registry credential. If the app's existing `registries[]` lists a private
 * ACR, that entry is left intact (harmless — the new public image just isn't
 * matched to it). Callers that update to a private registry image must wire the
 * registry separately.
 */
export async function updateContainerAppImage(name: string, image: string): Promise<ImageRollResult> {
  if (!image || !image.trim()) throw new AcaArmError(400, undefined, 'image required');
  const cfg = readAcaConfig();
  const raw = await getContainerAppRaw(name);
  const props = raw.properties || (raw.properties = {});
  const tmpl = props.template || (props.template = {});
  const containers: any[] = Array.isArray(tmpl.containers) ? tmpl.containers : [];
  if (containers.length === 0) {
    throw new AcaArmError(500, raw, `Container app ${name} has no containers in its template.`);
  }
  // Match the primary container by name (== app name) else fall back to first.
  const container = containers.find((c) => c?.name === name) || containers[0];
  const fromImage = String(container.image || '');
  container.image = image;

  const body: any = { properties: { template: tmpl } };
  const r = await callArm(
    `${appUrl(cfg, name)}?api-version=${ACA_APP_API}`,
    { method: 'PATCH', body: JSON.stringify(body) },
  );
  if (!r.ok && r.status !== 202) {
    throw new AcaArmError(r.status, await r.text(), `updateContainerAppImage(${name}) failed ${r.status}`);
  }
  let provisioningState = 'Updating';
  if (r.status !== 202) {
    try { provisioningState = (await r.json())?.properties?.provisioningState || 'Updating'; } catch { /* keep */ }
  }
  return { name, fromImage, toImage: image, provisioningState };
}

/**
 * Return the image ref the app's matching container currently runs
 * (e.g. `myacr.azurecr.io/loom-console:0.64.1`), or null when the app has no
 * containers / no image. Throws AcaArmError(404) when the app is not deployed
 * on this boundary — callers use that to skip apps that don't exist here.
 *
 * The in-product updater reads this so it can roll each app to the SAME
 * registry it already pulls from (the deployment's private ACR) at a new tag,
 * instead of a public-ghcr image that a locked-down tenant never published.
 */
export async function getContainerAppImage(name: string): Promise<string | null> {
  const raw = await getContainerAppRaw(name);
  const containers = raw?.properties?.template?.containers;
  if (!Array.isArray(containers) || containers.length === 0) return null;
  const c = containers.find((x: any) => x?.name === name) || containers[0];
  const img = c?.image;
  return typeof img === 'string' && img.trim() ? img.trim() : null;
}

/**
 * HEAD-equivalent existence probe for a manifest in an Azure Container Registry,
 * authenticated with the Console UAMI via the standard ACR AAD token exchange
 * (the same flow `az acr login --expose-token` uses):
 *   1. Acquire an ARM-audience AAD access token (the credential already used for
 *      every ARM call — the UAMI holds AcrPull on the deployment's ACR).
 *   2. POST it to `https://<registry>/oauth2/exchange` → an ACR refresh token.
 *   3. POST that to `https://<registry>/oauth2/token?scope=repository:<repo>:pull`
 *      → a short-lived ACR access token scoped to a pull.
 *   4. GET `/v2/<repo>/manifests/<tag>` with that token — 200 means the tag
 *      exists. Returns the final HTTP status (or the failing step's status) so
 *      the updater's pre-flight can report an honest, accurate gate. Never
 *      throws — a transport failure resolves to 0 (treated as "missing").
 *
 * Real ACR REST only (no mocks). Private-registry equivalent of the ghcr
 * anonymous-token probe in the update BFF.
 */
export async function acrManifestExists(registry: string, repo: string, tag: string): Promise<number> {
  try {
    const aad = await credential.getToken(ARM_SCOPE);
    if (!aad?.token) return 401;
    const tenant = process.env.LOOM_TENANT_ID || process.env.AZURE_TENANT_ID || '';
    const exch = await armCountedFetch(`https://${registry}/oauth2/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'access_token',
        service: registry,
        ...(tenant ? { tenant } : {}),
        access_token: aad.token,
      }).toString(),
    });
    if (!exch.ok) return exch.status;
    const refreshToken = (await exch.json().catch(() => ({})) as any)?.refresh_token;
    if (!refreshToken) return 401;
    const tok = await armCountedFetch(`https://${registry}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        service: registry,
        scope: `repository:${repo}:pull`,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (!tok.ok) return tok.status;
    const accessToken = (await tok.json().catch(() => ({})) as any)?.access_token;
    if (!accessToken) return 401;
    const accept =
      'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, ' +
      'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';
    const r = await armCountedFetch(`https://${registry}/v2/${repo}/manifests/${tag}`, {
      method: 'GET',
      headers: { Accept: accept, Authorization: `Bearer ${accessToken}` },
    });
    return r.status;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// MCP deploy + Azure Files mount (persistence)
// ---------------------------------------------------------------------------
//
// Mounting an Azure Files share into a Loom container app is a TWO-resource
// operation (Microsoft Learn — "Use storage mounts in Azure Container Apps"):
//   1. Register the share on the managed environment as a
//      Microsoft.App/managedEnvironments/{env}/storages/{name} resource.
//   2. Add a `template.volumes[]` entry (storageType: AzureFile) + per-container
//      `volumeMounts[]` to the container app and roll a new revision.
//
// #5764: two mount modes, chosen per boundary by the bicep param
// acaStorageIdentityMounts (surfaced as LOOM_ACA_STORAGE_IDENTITY_MOUNTS):
//   * identity (Commercial): the share is mounted with the managed ENVIRONMENT's
//     identity (managed-identity SMB mount, preview; Learn "Use storage mounts
//     in Azure Container Apps"). The tenant policy forces
//     allowSharedKeyAccess=false, so a key mount fails with mount error(13).
//     The bicep grants the environment identity Storage File Data SMB MI Admin
//     and enables SMB OAuth on the account. No key is read or sent.
//   * account key (GCC / GCC-High / IL5 / DoD until #5792): the previous body,
//     on ACA_API, with the key from a listKeys call. Kept because the
//     2026-03-02-preview storages API is not established in Azure Government.
// With activeRevisionsMode 'Single' the new revision replaces the old one —
// expect a brief MCP connection drop on apply.

/**
 * True when this deployment mounts Azure Files with the environment identity.
 * The bicep always sets LOOM_ACA_STORAGE_IDENTITY_MOUNTS; when it is absent
 * (a console from before #5764) the key path is used, which is what that
 * deployment's bicep registered.
 */
export function acaStorageIdentityMounts(): boolean {
  return (process.env.LOOM_ACA_STORAGE_IDENTITY_MOUNTS || '').trim().toLowerCase() === 'true';
}

export type AcaAccessMode = 'ReadWrite' | 'ReadOnly';

/** A Key Vault-backed env secret (the `{ name, keyVaultUrl, identity }` shape app-deployments.bicep emits). */
export interface AcaKvSecretRef {
  /** Secret name referenced by an env `secretRef`. */
  name: string;
  /** Full Key Vault secret URL, e.g. https://<kv>.vault.azure.net/secrets/<name>. */
  keyVaultUrl: string;
}

/** A structured env var — either a literal value OR a reference to a declared KV secret. */
export interface McpEnvVar {
  name: string;
  value?: string;
  secretRef?: string;
}

/** Honest gate raised when the active boundary runs MCP on AKS, not Container Apps. */
export class AcaPlatformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcaPlatformError';
  }
}

/**
 * True when this boundary runs Loom workloads on AKS (GCC-High / IL5 / DoD)
 * rather than Container Apps. The ACA deploy + Azure Files mount path does not
 * apply there — the MCP workload is an AKS Deployment with an Azure Files PVC.
 */
function isAksPlatform(): boolean {
  return (
    (process.env.LOOM_CONTAINER_PLATFORM || '').toLowerCase() === 'aks' ||
    !!process.env.LOOM_AKS_CLUSTER_NAME
  );
}

function assertAcaPlatform(): void {
  if (isAksPlatform()) {
    throw new AcaPlatformError(
      'This deployment runs MCP on AKS (GCC-High / IL5 / DoD), not Azure Container Apps. ' +
        'Persist MCP state with an Azure Files PersistentVolumeClaim on the AKS workload ' +
        '(platform/fiab/bicep/modules/admin-plane/app-deployments.bicep — gitopsManifest path) ' +
        'rather than a managedEnvironments/storages mount. The Container Apps storage-mount ' +
        'path is Commercial / GCC only.',
    );
  }
}

export interface UpsertEnvStorageOptions {
  /** Managed-environment (CAE) name — defaults to LOOM_ACA_ENVIRONMENT. */
  envName?: string;
  /** managedEnvironments/storages resource name. */
  storageName: string;
  /** Azure Files storage account name. */
  accountName: string;
  /**
   * Environment identity the mount authenticates as: 'system' (the
   * environment's system-assigned identity) or the full ARM resource id of a
   * user-assigned identity attached to the environment. Used when accountKey
   * is absent; defaults to 'system'.
   */
  identity?: string;
  /**
   * Storage account key, for boundaries that still use key mounts
   * (acaStorageIdentityMounts() false). When set, the PUT sends the previous
   * key body on ACA_API. Mutually exclusive with identity.
   */
  accountKey?: string;
  /** Azure file share name. */
  shareName: string;
  /** Mount access mode. Defaults to ReadWrite. */
  accessMode?: AcaAccessMode;
}

/** Full ARM resource id of a user-assigned managed identity. */
const UAMI_RESOURCE_ID_RE =
  /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i;

export interface EnvStorageInfo {
  name: string;
  provisioningState?: string;
}

/**
 * PUT a managedEnvironments/storages resource registering an Azure Files share
 * on the managed environment so container apps in that environment can mount
 * it, authenticated by the environment's managed identity or, where
 * accountKey is given, by the storage-account key (see section header).
 */
export async function upsertEnvStorage(opts: UpsertEnvStorageOptions): Promise<EnvStorageInfo> {
  assertAcaPlatform();
  const cfg = readAcaConfig();
  const envName = opts.envName || process.env.LOOM_ACA_ENVIRONMENT || '';
  if (!envName) {
    throw new AcaNotConfiguredError(['LOOM_ACA_ENVIRONMENT (managed environment name)']);
  }
  if (!opts.storageName) throw new AcaArmError(400, undefined, 'storageName required');
  if (!opts.accountName) throw new AcaArmError(400, undefined, 'accountName required');
  if (opts.accountKey && opts.identity) {
    throw new AcaArmError(400, undefined, 'pass accountKey or identity, not both');
  }
  const useKey = !!opts.accountKey;
  const identity = opts.identity || 'system';
  if (!useKey && identity !== 'system' && !UAMI_RESOURCE_ID_RE.test(identity)) {
    throw new AcaArmError(
      400, undefined,
      `identity must be 'system' or a user-assigned identity resource id (got ${identity})`,
    );
  }
  if (!opts.shareName) throw new AcaArmError(400, undefined, 'shareName required');
  const accessMode: AcaAccessMode = opts.accessMode || 'ReadWrite';
  if (accessMode !== 'ReadWrite' && accessMode !== 'ReadOnly') {
    throw new AcaArmError(400, undefined, `accessMode must be ReadWrite or ReadOnly (got ${accessMode})`);
  }
  const body = {
    properties: {
      azureFile: useKey
        ? {
            accountName: opts.accountName,
            accountKey: opts.accountKey,
            shareName: opts.shareName,
            accessMode,
          }
        : {
            accountName: opts.accountName,
            identity,
            shareName: opts.shareName,
            accessMode,
          },
    },
  };
  const r = await callArm(
    `${storageUrl(cfg, envName, opts.storageName)}?api-version=${useKey ? ACA_API : ACA_ENV_STORAGE_API}`,
    { method: 'PUT', body: JSON.stringify(body) },
  );
  if (!r.ok && r.status !== 201 && r.status !== 202) {
    throw new AcaArmError(r.status, await r.text(), `upsertEnvStorage(${opts.storageName}) failed ${r.status}`);
  }
  if (r.status === 202) return { name: opts.storageName, provisioningState: 'Updating' };
  const j: any = await r.json().catch(() => ({}));
  return { name: j?.name || opts.storageName, provisioningState: j?.properties?.provisioningState || 'Succeeded' };
}

export interface McpDeployOptions {
  /** Container app name. Defaults to 'loom-mcp'. */
  name?: string;
  /** managedEnvironments/storages resource name to mount (must already exist — call upsertEnvStorage first). */
  storageName: string;
  /** Absolute mount path inside the MCP container, e.g. '/data'. */
  mountPath: string;
  /** Volume name in the app template. Defaults to '<storageName>-vol'. */
  volumeName?: string;
  /** Optional subPath within the share. Must NOT start with '/' (Learn). */
  subPath?: string;
  /** Optional new image (e.g. 'loom-mcp:v0.2'). When set, rolls the container to this image. */
  image?: string;
  /** Optional workload-profile change (validated against ACA_WORKLOAD_PROFILES). */
  workloadProfileName?: string;
  /** Optional Key Vault-backed env secrets to merge into configuration.secrets. */
  secrets?: AcaKvSecretRef[];
  /** Optional env vars to merge into the MCP container (names allowlisted). */
  env?: McpEnvVar[];
}

/**
 * Deploy / re-deploy the MCP container app with an Azure Files volume mounted
 * for persistence. Reads the existing app (GET) and layers the volume,
 * volumeMount, optional image/profile/secret/env changes onto it before PUTting
 * the full resource back — so the bicep-declared shape (managedEnvironmentId,
 * ingress, registries, probes, scale) is preserved and only the mount + any
 * explicit changes are applied. Mirrors the real "mount persistence" admin
 * action. With activeRevisionsMode 'Single' a new revision replaces the old.
 */
export async function deployMcpContainerApp(opts: McpDeployOptions): Promise<ContainerAppInfo> {
  assertAcaPlatform();
  const cfg = readAcaConfig();
  const name = opts.name || 'loom-mcp';
  if (!opts.storageName) throw new AcaArmError(400, undefined, 'storageName required');
  if (!opts.mountPath || !opts.mountPath.startsWith('/')) {
    throw new AcaArmError(400, undefined, `mountPath must be an absolute path (got ${opts.mountPath || 'empty'})`);
  }
  if (opts.subPath && opts.subPath.startsWith('/')) {
    throw new AcaArmError(400, undefined, 'subPath must not start with "/" (Azure Files mount constraint)');
  }
  if (opts.workloadProfileName && !ACA_WORKLOAD_PROFILES.has(opts.workloadProfileName)) {
    throw new AcaArmError(
      400, undefined,
      `workloadProfileName must be one of ${[...ACA_WORKLOAD_PROFILES].join(', ')}`,
    );
  }
  for (const e of opts.env || []) {
    if (!MCP_ENV_NAME_RE.test(e.name)) {
      throw new AcaArmError(400, undefined, `env name "${e.name}" is not allowlisted for the MCP deploy path`);
    }
    if (e.value !== undefined && e.secretRef !== undefined) {
      throw new AcaArmError(400, undefined, `env "${e.name}" cannot set both value and secretRef`);
    }
  }
  for (const sref of opts.secrets || []) {
    if (!sref.name || !sref.keyVaultUrl) {
      throw new AcaArmError(400, undefined, 'each secret requires { name, keyVaultUrl }');
    }
  }

  // GET the existing app so we preserve every bicep-declared property.
  const getR = await callArm(`${appUrl(cfg, name)}?api-version=${ACA_APP_API}`);
  if (!getR.ok) throw new AcaArmError(getR.status, await getR.text(), `deployMcpContainerApp: GET ${name} failed ${getR.status}`);
  const app: any = await getR.json();
  const props = app.properties = app.properties || {};
  const config = props.configuration = props.configuration || {};
  const template = props.template = props.template || {};
  const containers: any[] = template.containers = template.containers || [];

  const volumeName = opts.volumeName || `${opts.storageName}-vol`;

  // Merge the volume (idempotent on volumeName).
  const volumes: any[] = template.volumes = template.volumes || [];
  const existingVol = volumes.find((v) => v?.name === volumeName);
  const volEntry = { name: volumeName, storageType: 'AzureFile', storageName: opts.storageName };
  if (existingVol) Object.assign(existingVol, volEntry);
  else volumes.push(volEntry);

  // Merge the volumeMount onto the MCP container (the first / matching container).
  const target = containers.find((c) => c?.name === name) || containers[0];
  if (!target) throw new AcaArmError(500, undefined, `container app ${name} has no containers to mount into`);
  const mounts: any[] = target.volumeMounts = target.volumeMounts || [];
  const mountEntry: any = { volumeName, mountPath: opts.mountPath };
  if (opts.subPath) mountEntry.subPath = opts.subPath;
  const existingMount = mounts.find((m) => m?.volumeName === volumeName);
  if (existingMount) Object.assign(existingMount, mountEntry);
  else mounts.push(mountEntry);

  // Optional image roll.
  if (opts.image) target.image = opts.image;

  // Optional workload-profile change.
  if (opts.workloadProfileName) props.workloadProfileName = opts.workloadProfileName;

  // Merge Key Vault-backed secrets (keyVaultUrl + the app's own UAMI identity).
  if (opts.secrets?.length) {
    const identityId = Object.keys(app.identity?.userAssignedIdentities || {})[0];
    const secrets: any[] = config.secrets = config.secrets || [];
    for (const sref of opts.secrets) {
      const entry: any = { name: sref.name, keyVaultUrl: sref.keyVaultUrl };
      if (identityId) entry.identity = identityId;
      const existing = secrets.find((s) => s?.name === sref.name);
      if (existing) Object.assign(existing, entry);
      else secrets.push(entry);
    }
  }

  // Merge env (allowlisted names).
  if (opts.env?.length) {
    const env: any[] = target.env = target.env || [];
    for (const e of opts.env) {
      const entry: any = { name: e.name };
      if (e.secretRef !== undefined) entry.secretRef = e.secretRef;
      else entry.value = e.value ?? '';
      const existing = env.find((x) => x?.name === e.name);
      if (existing) { delete existing.value; delete existing.secretRef; Object.assign(existing, entry); }
      else env.push(entry);
    }
  }

  // PUT the merged resource back (full replace — new revision).
  const r = await callArm(
    `${appUrl(cfg, name)}?api-version=${ACA_APP_API}`,
    { method: 'PUT', body: JSON.stringify(app) },
  );
  if (!r.ok && r.status !== 201 && r.status !== 202) {
    throw new AcaArmError(r.status, await r.text(), `deployMcpContainerApp(${name}) failed ${r.status}`);
  }
  if (r.status === 202) {
    return {
      id: app.id || name, name, location: app.location || 'unknown',
      workloadProfileName: opts.workloadProfileName || props.workloadProfileName,
      provisioningState: 'Updating',
    };
  }
  return shape(await r.json());
}

/** A Key Vault-backed Container App secret (per the MCP catalog deploy). */
export interface AcaSecretRef {
  /** Secret name as referenced by `secretRef` in env. */
  name: string;
  /** Full Key Vault secret URL: `<vaultUrl>/secrets/<secretName>`. */
  keyVaultUrl: string;
  /** UAMI resource id that resolves the secret (must hold KV Secrets User). */
  identity: string;
}

/** A Container App env entry: a plain value OR a secretRef to an AcaSecretRef. */
export type AcaEnvVar = { name: string; value: string } | { name: string; secretRef: string };

export interface CreateMcpContainerAppOpts {
  /** Container App name (DNS-label safe: lowercase letters/digits/dashes). */
  name: string;
  /** Managed-environment (CAE) resource id. */
  environmentId: string;
  /** Deployment region (ARM `location`). */
  location: string;
  /** UAMI resource id that Container Apps uses for KV secrets + image pull. The server code cannot use it. */
  uamiId: string;
  /** Container image reference. */
  image: string;
  /** Internal ingress target port. */
  targetPort: number;
  /** Env vars (plain + secretRef). */
  env: AcaEnvVar[];
  /** Key Vault-backed secrets. */
  secrets: AcaSecretRef[];
  /** Optional entrypoint override. */
  command?: string[];
  /** Optional args. */
  args?: string[];
  /** Optional ACR/registry login server (for private registries). */
  registryServer?: string;
}

/**
 * Create (PUT) a Container App for a catalog-deployed MCP server. Internal
 * ingress only (reachable from the console + copilot on the CAE VNet, never
 * public). Secrets are Key Vault-backed and resolved by the assigned UAMI.
 *
 * Real ARM REST — `PUT Microsoft.App/containerApps/{name}`. Returns the shaped
 * app info; a 201/202 (async create) returns a provisioning placeholder. Throws
 * AcaArmError verbatim on failure so the route surfaces the precise ARM message.
 */
export async function createMcpContainerApp(opts: CreateMcpContainerAppOpts): Promise<ContainerAppInfo> {
  const cfg = readAcaConfig();
  const container: any = {
    name: opts.name,
    image: opts.image,
    env: opts.env,
    resources: { cpu: 0.5, memory: '1Gi' },
  };
  if (opts.command && opts.command.length) container.command = opts.command;
  if (opts.args && opts.args.length) container.args = opts.args;

  const body: any = {
    location: opts.location,
    identity: {
      type: 'UserAssigned',
      userAssignedIdentities: { [opts.uamiId]: {} },
    },
    properties: {
      environmentId: opts.environmentId,
      configuration: {
        activeRevisionsMode: 'Single',
        // A catalog server is third-party code: it never gets the identity itself.
        identitySettings: [{ identity: opts.uamiId, lifecycle: 'None' }],
        ingress: {
          external: false,
          targetPort: opts.targetPort,
          transport: 'auto',
        },
        secrets: opts.secrets.map((s) => ({
          name: s.name,
          keyVaultUrl: s.keyVaultUrl,
          identity: s.identity,
        })),
        ...(opts.registryServer
          ? { registries: [{ server: opts.registryServer, identity: opts.uamiId }] }
          : {}),
      },
      template: {
        containers: [container],
        scale: { minReplicas: 1, maxReplicas: 2 },
      },
    },
  };

  const r = await callArm(
    `${appUrl(cfg, opts.name)}?api-version=${ACA_APP_API}`,
    { method: 'PUT', body: JSON.stringify(body) },
  );
  if (!r.ok && r.status !== 201 && r.status !== 202) {
    throw new AcaArmError(r.status, await r.text(), `createMcpContainerApp(${opts.name}) failed ${r.status}`);
  }
  if (r.status === 202) {
    return {
      id: opts.name, name: opts.name, location: opts.location,
      provisioningState: 'Provisioning',
    };
  }
  return shape(await r.json());
}

/** Live status of a catalog-deployed MCP Container App (status/teardown UI). */
export interface McpContainerAppStatus {
  name: string;
  /** ARM provisioningState (Succeeded | InProgress | Failed | Canceled | …). */
  provisioningState: string;
  /** runningStatus of the latest revision (Running | Processing | Stopped | …). */
  runningStatus?: string;
  /** Internal ingress FQDN, if ingress is configured. */
  fqdn?: string;
}

const MCP_APP_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * GET the live status of a deployed MCP container app (real ARM GET). Returns a
 * shaped status with provisioningState / runningStatus / fqdn. A 404 surfaces an
 * AcaArmError(404) so the route can report "already gone".
 */
export async function getMcpContainerAppStatus(name: string): Promise<McpContainerAppStatus> {
  if (!MCP_APP_NAME_RE.test(name)) throw new AcaArmError(400, undefined, `Invalid container-app name '${name}'.`);
  const cfg = readAcaConfig();
  const r = await callArm(`${appUrl(cfg, name)}?api-version=${ACA_APP_API}`);
  if (!r.ok) throw new AcaArmError(r.status, await r.text(), `getMcpContainerAppStatus(${name}) failed ${r.status}`);
  const raw: any = await r.json();
  const props = raw?.properties || {};
  return {
    name: raw?.name || name,
    provisioningState: props?.provisioningState || 'Unknown',
    runningStatus: props?.runningStatus,
    fqdn: props?.configuration?.ingress?.fqdn,
  };
}

/**
 * DELETE a deployed MCP container app (real ARM DELETE). Idempotent — a 404 is
 * treated as success (already torn down). Throws AcaArmError verbatim otherwise.
 */
export async function deleteMcpContainerApp(name: string): Promise<void> {
  if (!MCP_APP_NAME_RE.test(name)) throw new AcaArmError(400, undefined, `Invalid container-app name '${name}'.`);
  const cfg = readAcaConfig();
  const r = await callArm(`${appUrl(cfg, name)}?api-version=${ACA_APP_API}`, { method: 'DELETE' });
  if (r.status === 404) return;
  if (!r.ok && r.status !== 200 && r.status !== 202 && r.status !== 204) {
    throw new AcaArmError(r.status, await r.text(), `deleteMcpContainerApp(${name}) failed ${r.status}`);
  }
}

// ---------------------------------------------------------------------------
// MCP Azure Files persistence config (env-wired by admin-plane/main.bicep)
// ---------------------------------------------------------------------------

export interface McpFilesConfig {
  /** Azure Files storage account name. */
  storageAccount: string;
  /** Resource group holding the storage account (defaults to the ACA RG). */
  resourceGroup: string;
  /** Azure file share name. */
  shareName: string;
  /** managedEnvironments/storages resource name. */
  storageName: string;
  /** Mount path inside the MCP container. */
  mountPath: string;
}

export class McpFilesNotConfiguredError extends Error {
  constructor(public missing: string[]) {
    super(
      'MCP Azure Files persistence not configured. Missing env: ' +
        missing.join(', ') +
        '. Deploy the MCP file share via platform/fiab/bicep/modules/admin-plane/main.bicep ' +
        '(mcpPersistenceEnabled) which sets LOOM_MCP_FILES_ACCOUNT / LOOM_MCP_FILES_SHARE / ' +
        'LOOM_MCP_STORAGE_NAME on loom-console.',
    );
    this.name = 'McpFilesNotConfiguredError';
  }
}

/**
 * Read the MCP Azure Files persistence config from env. These are wired onto
 * loom-console by admin-plane/main.bicep when mcpPersistenceEnabled is true.
 * Throws McpFilesNotConfiguredError (→ honest 503 gate) when unset.
 */
export function readMcpFilesConfig(): McpFilesConfig {
  const missing: string[] = [];
  const storageAccount = process.env.LOOM_MCP_FILES_ACCOUNT || '';
  const shareName = process.env.LOOM_MCP_FILES_SHARE || '';
  const storageName = process.env.LOOM_MCP_STORAGE_NAME || 'mcp-data';
  const mountPath = process.env.LOOM_MCP_DATA_DIR || '/data';
  const resourceGroup =
    process.env.LOOM_MCP_FILES_RG ||
    process.env.LOOM_ACA_RG ||
    process.env.LOOM_ADMIN_RG ||
    '';
  if (!storageAccount) missing.push('LOOM_MCP_FILES_ACCOUNT');
  if (!shareName) missing.push('LOOM_MCP_FILES_SHARE');
  if (!resourceGroup) missing.push('LOOM_MCP_FILES_RG (or LOOM_ACA_RG / LOOM_ADMIN_RG)');
  if (missing.length) throw new McpFilesNotConfiguredError(missing);
  return { storageAccount, resourceGroup, shareName, storageName, mountPath };
}

/**
 * POST Microsoft.Storage/storageAccounts/{account}/listKeys to fetch the
 * primary account key, for the key-mount path (acaStorageIdentityMounts()
 * false: the Gov boundaries until #5792). The Console UAMI needs
 * Microsoft.Storage/storageAccounts/listkeys/action (covered by Contributor on
 * the admin RG — console-operator-role.bicep).
 */
export async function getStorageAccountKey(account: string, resourceGroup?: string): Promise<string> {
  assertAcaPlatform();
  const cfg = readAcaConfig();
  const rg = resourceGroup || cfg.resourceGroup;
  const r = await callArm(
    `${storageListKeysUrl(cfg, account, rg)}?api-version=${STORAGE_API}`,
    { method: 'POST' },
  );
  if (!r.ok) throw new AcaArmError(r.status, await r.text(), `listKeys(${account}) failed ${r.status}`);
  const j: any = await r.json();
  const key = j?.keys?.[0]?.value;
  if (!key) throw new AcaArmError(500, j, `listKeys(${account}) returned no keys`);
  return key;
}
