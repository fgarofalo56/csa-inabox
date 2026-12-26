/**
 * Azure AI Foundry (hub workspace) management-plane client.
 *
 * Targets the Loom Console UAMI via ChainedTokenCredential:
 *   1. ManagedIdentityCredential({ clientId: LOOM_UAMI_CLIENT_ID }) — prod path
 *   2. DefaultAzureCredential — local dev / az login fallback
 *
 * AI Foundry hub == Microsoft.MachineLearningServices/workspaces (kind=Hub).
 * Most read ops resolve through ARM; the data-plane (api.azureml.ms) is only
 * needed for things like running jobs / deploying — out of scope for this
 * editor wave.
 *
 * Auth scope:  the sovereign-cloud ARM .default scope
 * UAMI role:   Contributor at the workspace scope.
 *
 * 404 → null. Any other non-2xx throws FoundryError(status, body).
 */
import { kqlEscapeDouble } from '@/lib/azure/kql-escape';
import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { armRequestUrlProblem } from '@/lib/azure/arm-request-guard';
import {
  DefaultAzureCredential,
  ManagedIdentityCredential,
  ChainedTokenCredential,
} from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import { armBase, armScope, amlDataPlaneHost, searchEndpointBase, searchAadScope, cogScope } from './cloud-endpoints';
import { walkPagedListResult, type PagingBudgetOptions, type PagedWalkResult, type PagingTruncation } from './paging-budget';
import { cachedConnections, CONNECTIONS_PAGING } from './foundry-connections-cache';
import { resolveAmlTarget, amlWorkspaceArmPath, AmlNotConfiguredError } from './resolve-aml-target';
import { firstEnvEndpoint, AI_SERVICES_FALLBACK_ENVS } from './cognitive-common';
import { resolveSameOriginUrl } from '@/lib/util/same-origin-url';

const ARM_SCOPE = armScope();
const ML_API = '2024-10-01';

const uamiClientId = process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID;
const credential: ChainedTokenCredential | DefaultAzureCredential = uamiClientId
  ? new ChainedTokenCredential(
      new AcaManagedIdentityCredential(),
      new ManagedIdentityCredential({ clientId: uamiClientId }),
      new DefaultAzureCredential(),
    )
  : new DefaultAzureCredential();

function required(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var: ${k}`);
  return v;
}

// LOOM_FOUNDRY_SUB wins for a reused Foundry hub/AOAI account in another
// subscription (BYO wizard); falls back to LOOM_SUBSCRIPTION_ID (deployment
// sub) when empty so cross-sub reuse builds the correct ARM scope.
function foundrySub(): string { return process.env.LOOM_FOUNDRY_SUB || required('LOOM_SUBSCRIPTION_ID'); }

function foundryBase(): string {
  const sub = foundrySub();
  const rg = process.env.LOOM_FOUNDRY_RG || 'rg-csa-loom-admin-eastus2';
  const name = process.env.LOOM_FOUNDRY_NAME || 'aifoundry-csa-loom-eastus2';
  return `${armBase()}/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(name)}`;
}

export class FoundryError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message?: string) {
    super(message || `AI Foundry call failed (${status})`);
    this.status = status;
    this.body = body;
  }
}

async function foundryFetch(
  path: string,
  // timeoutMs: per-request ceiling override — paged walks pass their REMAINING budget.
  init: RequestInit & { query?: Record<string, string>; apiVersion?: string; timeoutMs?: number } = {},
): Promise<Response> {
  const token = await credential.getToken(ARM_SCOPE);
  if (!token?.token) throw new Error('Failed to acquire ARM token for AI Foundry');
  const apiVer = init.apiVersion || ML_API;
  const sep = path.includes('?') ? '&' : '?';
  const query = init.query
    ? '&' + new URLSearchParams(init.query).toString()
    : '';
  const url = `${foundryBase()}${path}${sep}api-version=${apiVer}${query}`;
  const { query: _q, apiVersion: _av, timeoutMs, ...rest } = init;
  return armCountedFetch(url, {
    ...rest,
    headers: {
      ...(rest.headers || {}),
      authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
    },
  }, timeoutMs); // undefined => the shared DEFAULT_SERVER_FETCH_TIMEOUT_MS
}

async function readJson<T>(res: Response): Promise<T | null> {
  if (res.status === 404) return null;
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  if (!res.ok) {
    const msg =
      (parsed as any)?.error?.message ||
      (typeof parsed === 'string' ? parsed : `AI Foundry ${res.status}`);
    throw new FoundryError(res.status, parsed, msg);
  }
  return (parsed as T) ?? ({} as T);
}

/**
 * Strict body reader for WRITE verbs (PUT / POST). Unlike readJson, a 404 is
 * NOT swallowed into null — it throws like any other non-2xx. This is what
 * stops a create from reporting success over a null effect when the parent
 * resource (e.g. the ML workspace) doesn't exist (no-vaporware.md).
 */
async function readJsonOrThrow<T>(res: Response): Promise<T> {
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  if (!res.ok) {
    const msg =
      (parsed as any)?.error?.message ||
      (typeof parsed === 'string' && parsed ? parsed : `AI Foundry ${res.status}`);
    throw new FoundryError(res.status, parsed, msg);
  }
  return (parsed as T) ?? ({} as T);
}

/**
 * Paged value collector — ARM returns `{ value: [], nextLink?: string }`.
 * BOUNDED (#2557): this was a bare `while (j.nextLink)` — each page inherited
 * fetchWithTimeout's 30s ceiling but the LOOP had none (one cold /connections
 * walk took 22.9s inside a `maxDuration = 60` route). The `Result` form also
 * reports `truncatedBy`, for callers that must know the list is COMPLETE.
 * SECURITY: `next` is a RESPONSE-BODY URL the fetch below mints an ARM token
 * for — both pins below hold it to `armBase()`. See `lib/util/same-origin-url`.
 */
function walkFoundryPages(
  label: string,
  firstPage: (timeoutMs: number) => Promise<Response>,
  budgetOpts?: PagingBudgetOptions,
): Promise<PagedWalkResult<any>> {
  return walkPagedListResult(`foundry ${label}`, async (next, timeoutMs) => {
    const res = next
      ? await armCountedFetch(resolveSameOriginUrl(next, armBase(), 'the ARM token'), { headers: { authorization: `Bearer ${(await credential.getToken(ARM_SCOPE))!.token}` } }, timeoutMs)
      : await firstPage(timeoutMs);
    return readJson<{ value?: any[]; nextLink?: string }>(res); // 404 -> null -> stop
  }, { ...budgetOpts, sameOriginAs: armBase() }); // GHSA-4gvx-9p49-p43g — refuse an off-origin nextLink inside the walker too, not only at the fetch above.
}

function pagedListResult(
  path: string,
  init: Parameters<typeof foundryFetch>[1] = {},
  budgetOpts?: PagingBudgetOptions,
): Promise<PagedWalkResult<any>> {
  return walkFoundryPages(path, (timeoutMs) => foundryFetch(path, { ...init, timeoutMs }), budgetOpts);
}

async function pagedList(path: string, init: Parameters<typeof foundryFetch>[1] = {}, budgetOpts?: PagingBudgetOptions): Promise<any[]> {
  return (await pagedListResult(path, init, budgetOpts)).rows;
}

// ---------------- Workspace (hub) info ----------------

export interface FoundryWorkspaceInfo {
  name: string;
  rg: string;
  location?: string;
  kind?: string;
  hubResourceId?: string;
  friendlyName?: string;
  description?: string;
  discoveryUrl?: string;
  provisioningState?: string;
  publicNetworkAccess?: string;
  storageAccount?: string;
  keyVault?: string;
  applicationInsights?: string;
  containerRegistry?: string;
  identity?: unknown;
}

export async function getWorkspaceInfo(): Promise<FoundryWorkspaceInfo | null> {
  const res = await foundryFetch('');
  const j = await readJson<any>(res);
  if (!j) return null;
  const p = j.properties || {};
  return {
    name: j.name,
    rg: process.env.LOOM_FOUNDRY_RG || 'rg-csa-loom-admin-eastus2',
    location: j.location,
    kind: j.kind,
    hubResourceId: p.hubResourceId,
    friendlyName: p.friendlyName,
    description: p.description,
    discoveryUrl: p.discoveryUrl,
    provisioningState: p.provisioningState,
    publicNetworkAccess: p.publicNetworkAccess,
    storageAccount: p.storageAccount,
    keyVault: p.keyVault,
    applicationInsights: p.applicationInsights,
    containerRegistry: p.containerRegistry,
    identity: j.identity,
  };
}

// ---------------- Connections ----------------

export interface FoundryConnection {
  id: string;
  name: string;
  category?: string;
  target?: string;
  authType?: string;
  isSharedToAll?: boolean;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}

function shapeConnection(raw: any): FoundryConnection {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    category: p.category,
    target: p.target,
    authType: p.authType,
    isSharedToAll: p.isSharedToAll,
    createdAt: raw?.systemData?.createdAt,
    metadata: p.metadata,
  };
}

// `/connections` policy (budget + memo + truncation) lives in its own module —
// see foundry-connections-cache.ts for WHY a truncated walk is never cached.
export { invalidateFoundryConnections } from './foundry-connections-cache';

/**
 * List the Foundry hub's connections — bounded + memoized (#2557).
 * `resolveAoaiTarget` falls through to this discovery on EVERY turn when the
 * tenant config carries no endpoint and LOOM_AOAI_ENDPOINT is unset, and a cold
 * walk measured 22.9s. `requireComplete` makes a truncated walk THROW a
 * PagingDeadlineError instead of returning a partial list a caller would
 * mis-read as "the connection does not exist"; `force` skips the memo
 * (`?refresh=1`).
 */
export async function listConnections(
  opts?: { force?: boolean; requireComplete?: boolean; onTruncated?: (t: PagingTruncation) => void },
): Promise<FoundryConnection[]> {
  return cachedConnections(async () => {
    const walk = await pagedListResult('/connections', {}, CONNECTIONS_PAGING);
    return { rows: walk.rows.map(shapeConnection), walk };
  }, opts);
}

// ---------------- Models (registered models) ----------------

export interface FoundryModelSummary {
  id: string;
  name: string;
  description?: string;
  tags?: Record<string, string>;
  properties?: Record<string, string>;
  latestVersion?: string;
  /** ARM systemData.createdAt — when the model container was first registered. */
  createdAt?: string;
  /** ARM systemData.lastModifiedAt — last version registration / metadata edit. */
  lastModifiedAt?: string;
}

export interface FoundryModelVersion {
  id: string;
  name: string;
  version: string;
  description?: string;
  tags?: Record<string, string>;
  properties?: Record<string, string>;
  modelType?: string;
  modelUri?: string;
  createdAt?: string;
  flavors?: Record<string, unknown>;
}

function shapeModelContainer(raw: any): FoundryModelSummary {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    description: p.description,
    tags: p.tags,
    properties: p.properties,
    latestVersion: p.latestVersion,
    createdAt: raw?.systemData?.createdAt,
    lastModifiedAt: raw?.systemData?.lastModifiedAt,
  };
}

function shapeModelVersion(raw: any): FoundryModelVersion {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    version: p.version || (raw?.name as string),
    description: p.description,
    tags: p.tags,
    properties: p.properties,
    modelType: p.modelType,
    modelUri: p.modelUri,
    createdAt: raw?.systemData?.createdAt,
    flavors: p.flavors,
  };
}

/**
 * Build an ARM-relative path under a *named* ML workspace's model registry.
 * When `workspaceName` is omitted, the hub workspace (env LOOM_FOUNDRY_NAME)
 * is used. Going through `armFetch` means a Loom model item can bind to ANY
 * AML workspace the UAMI can read, not just the hub.
 */
function modelsArmBase(workspaceName?: string): string {
  return `${workspaceArmBase(workspaceName)}/models`;
}

export async function listModels(workspaceName?: string): Promise<FoundryModelSummary[]> {
  if (!workspaceName) {
    // Hub default — keep the existing /models hub-relative path.
    const rows = await pagedList('/models');
    return rows.map(shapeModelContainer);
  }
  const res = await armFetch(modelsArmBase(workspaceName), { apiVersion: ML_API });
  const j = await readJson<{ value?: any[] }>(res);
  return (j?.value || []).map(shapeModelContainer);
}

export async function getModel(name: string, workspaceName?: string): Promise<FoundryModelSummary | null> {
  if (!workspaceName) {
    const res = await foundryFetch(`/models/${encodeURIComponent(name)}`);
    const j = await readJson<any>(res);
    return j ? shapeModelContainer(j) : null;
  }
  const res = await armFetch(`${modelsArmBase(workspaceName)}/${encodeURIComponent(name)}`, { apiVersion: ML_API });
  const j = await readJson<any>(res);
  return j ? shapeModelContainer(j) : null;
}

export async function listModelVersions(name: string, workspaceName?: string): Promise<FoundryModelVersion[]> {
  if (!workspaceName) {
    const rows = await pagedList(`/models/${encodeURIComponent(name)}/versions`);
    return rows.map(shapeModelVersion);
  }
  const res = await armFetch(`${modelsArmBase(workspaceName)}/${encodeURIComponent(name)}/versions`, { apiVersion: ML_API });
  const j = await readJson<{ value?: any[] }>(res);
  return (j?.value || []).map(shapeModelVersion);
}

export async function getModelVersion(name: string, version: string, workspaceName?: string): Promise<FoundryModelVersion | null> {
  const res = workspaceName
    ? await armFetch(`${modelsArmBase(workspaceName)}/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`, { apiVersion: ML_API })
    : await foundryFetch(`/models/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`);
  const j = await readJson<any>(res);
  return j ? shapeModelVersion(j) : null;
}

// ---------------- Online endpoints + deployments ----------------

export interface FoundryEndpoint {
  id: string;
  name: string;
  location?: string;
  authMode?: string;
  provisioningState?: string;
  scoringUri?: string;
  swaggerUri?: string;
  traffic?: Record<string, number>;
}

export interface FoundryDeployment {
  id: string;
  name: string;
  endpointName: string;
  model?: string;
  instanceType?: string;
  instanceCount?: number;
  provisioningState?: string;
  appInsightsEnabled?: boolean;
}

function shapeEndpoint(raw: any): FoundryEndpoint {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    location: raw?.location,
    authMode: p.authMode,
    provisioningState: p.provisioningState,
    scoringUri: p.scoringUri,
    swaggerUri: p.swaggerUri,
    traffic: p.traffic,
  };
}

function shapeDeployment(raw: any, endpointName: string): FoundryDeployment {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    endpointName,
    model: p.model,
    instanceType: p.instanceType,
    instanceCount: typeof raw?.sku?.capacity === 'number' ? raw.sku.capacity : (typeof p.scaleSettings?.instanceCount === 'number' ? p.scaleSettings.instanceCount : undefined),
    provisioningState: p.provisioningState,
    appInsightsEnabled: p.appInsightsEnabled,
  };
}

export async function listOnlineEndpoints(workspaceName?: string): Promise<FoundryEndpoint[]> {
  if (!workspaceName) {
    const rows = await pagedList('/onlineEndpoints');
    return rows.map(shapeEndpoint);
  }
  const res = await armFetch(`${workspaceArmBase(workspaceName)}/onlineEndpoints`, { apiVersion: ML_API });
  const j = await readJson<{ value?: any[] }>(res);
  return (j?.value || []).map(shapeEndpoint);
}

export async function listDeployments(): Promise<FoundryDeployment[]> {
  const endpoints = await listOnlineEndpoints();
  const all: FoundryDeployment[] = [];
  for (const ep of endpoints) {
    try {
      const rows = await pagedList(`/onlineEndpoints/${encodeURIComponent(ep.name)}/deployments`);
      for (const r of rows) all.push(shapeDeployment(r, ep.name));
    } catch (e) {
      // Per-endpoint failure shouldn't sink the whole list
      if (e instanceof FoundryError && e.status === 404) continue;
      throw e;
    }
  }
  return all;
}

/** Deployments under ONE endpoint (deploy history per endpoint, ws-scoped). */
export async function listEndpointDeployments(endpointName: string, workspaceName?: string): Promise<FoundryDeployment[]> {
  if (!workspaceName) {
    const rows = await pagedList(`/onlineEndpoints/${encodeURIComponent(endpointName)}/deployments`).catch((e) => {
      if (e instanceof FoundryError && e.status === 404) return [];
      throw e;
    });
    return rows.map((r) => shapeDeployment(r, endpointName));
  }
  const res = await armFetch(`${workspaceArmBase(workspaceName)}/onlineEndpoints/${encodeURIComponent(endpointName)}/deployments`, { apiVersion: ML_API });
  if (res.status === 404) return [];
  const j = await readJson<{ value?: any[] }>(res);
  return (j?.value || []).map((r) => shapeDeployment(r, endpointName));
}

/** Blue-green: set the traffic split (deployment → 0-100) on an endpoint. Real ARM PUT. */
export async function setEndpointTraffic(endpointName: string, traffic: Record<string, number>, workspaceName?: string): Promise<FoundryEndpoint> {
  const path = `${workspaceArmBase(workspaceName)}/onlineEndpoints/${encodeURIComponent(endpointName)}`;
  // Read the live endpoint first so the traffic PUT echoes its EXISTING identity,
  // location, and authMode — hard-coding SystemAssigned would clobber an endpoint
  // that uses a UserAssigned (or None) identity. Fall back to SystemAssigned only
  // when the endpoint has no identity to preserve.
  const existing = await readJson<any>(await armFetch(path, { apiVersion: ML_API }));
  const location = existing?.location || (await workspaceLocation(workspaceName));
  const identity = existing?.identity || { type: 'SystemAssigned' };
  const props: Record<string, unknown> = { traffic };
  if (existing?.properties?.authMode) props.authMode = existing.properties.authMode;
  const armBody = { location, identity, properties: props };
  const res = await armFetch(path, { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) });
  if (res.status === 202) return { id: '', name: endpointName, provisioningState: 'Updating', traffic };
  const j = await readJsonOrThrow<any>(res);
  return shapeEndpoint(j);
}

/** Delete a managed online endpoint (and its deployments). Real ARM DELETE. */
export async function deleteOnlineEndpoint(endpointName: string, workspaceName?: string): Promise<void> {
  const res = await armFetch(`${workspaceArmBase(workspaceName)}/onlineEndpoints/${encodeURIComponent(endpointName)}`, { apiVersion: ML_API, method: 'DELETE' });
  if (res.status !== 200 && res.status !== 202 && res.status !== 204) {
    const t = await res.text().catch(() => '');
    throw new FoundryError(res.status, t, `Endpoint delete failed: ${t.slice(0, 240)}`);
  }
}

// ---------------- Computes ----------------

export interface FoundryCompute {
  id: string;
  name: string;
  location?: string;
  computeType?: string;
  provisioningState?: string;
  state?: string;
  vmSize?: string;
  createdOn?: string;
}

function shapeCompute(raw: any): FoundryCompute {
  const p = raw?.properties || {};
  const inner = p.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    location: raw?.location,
    computeType: p.computeType,
    provisioningState: p.provisioningState,
    state: inner.state || p.provisioningState,
    vmSize: inner.vmSize,
    createdOn: p.createdOn,
  };
}

export async function listComputes(): Promise<FoundryCompute[]> {
  // Compute targets live on the standalone AML WORKSPACE, not the Foundry hub
  // (LOOM_FOUNDRY_NAME may be an AOAI account). Target amlWorkspaceBase().
  const base = amlWorkspaceBase();
  const out = await armPagedList(`${base}/computes`, 'listComputes'); // bounded (#2557)
  return out.map(shapeCompute);
}

// ---------------- Jobs (experiments / runs) ----------------

export interface FoundryJob {
  id: string;
  name: string;
  displayName?: string;
  jobType?: string;
  experimentName?: string;
  status?: string;
  startTimeUtc?: string;
  endTimeUtc?: string;
  computeId?: string;
  description?: string;
  tags?: Record<string, string>;
  properties?: Record<string, string>;
  services?: Record<string, unknown>;
}

function shapeJob(raw: any): FoundryJob {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    displayName: p.displayName,
    jobType: p.jobType,
    experimentName: p.experimentName,
    status: p.status,
    startTimeUtc: p.startTimeUtc,
    endTimeUtc: p.endTimeUtc,
    computeId: p.computeId,
    description: p.description,
    tags: p.tags,
    properties: p.properties,
    services: p.services,
  };
}

export async function listJobs(): Promise<FoundryJob[]> {
  const rows = await pagedList('/jobs');
  return rows.map(shapeJob);
}

export async function getJob(name: string): Promise<FoundryJob | null> {
  const res = await foundryFetch(`/jobs/${encodeURIComponent(name)}`);
  const j = await readJson<any>(res);
  return j ? shapeJob(j) : null;
}

// ---------------- Datastores ----------------

export interface FoundryDatastore {
  id: string; name: string;
  datastoreType?: string; isDefault?: boolean;
  description?: string;
  tags?: Record<string, string>;
  accountName?: string;
  containerName?: string;
  /** The container of an ADLS Gen2 datastore. */
  filesystem?: string;
}

function shapeDatastore(raw: any): FoundryDatastore {
  const { datastoreType, isDefault, description, tags, accountName, containerName, filesystem } = raw?.properties || {};
  return { id: raw?.id, name: raw?.name, datastoreType, isDefault, description, tags, accountName, containerName, filesystem };
}

export async function listDatastores(): Promise<FoundryDatastore[]> {
  const rows = await pagedList('/datastores');
  return rows.map(shapeDatastore);
}

/** One datastore of a workspace, by default the hub; null when there is none of that name. */
export async function getDatastore(name: string, workspaceName?: string): Promise<FoundryDatastore | null> {
  const res = await armFetch(`${workspaceArmBase(workspaceName)}/datastores/${encodeURIComponent(name)}`, { apiVersion: ML_API });
  const j = await readJson<any>(res);
  return j ? shapeDatastore(j) : null;
}

// =====================================================================
// v2.5 — AI Foundry sub-editor surfaces
// =====================================================================
//
// Generic ARM fetch (sibling workspaces, ai-search, app-insights, etc).
// path is a full ARM path beginning with /subscriptions/...
// 404 → null. Other non-2xx throws FoundryError.

export async function armFetch(
  fullPath: string,
  // timeoutMs: per-request ceiling override — paged walks pass their REMAINING budget.
  init: RequestInit & { query?: Record<string, string>; apiVersion: string; timeoutMs?: number } = { apiVersion: ML_API },
): Promise<Response> {
  const token = await credential.getToken(ARM_SCOPE);
  if (!token?.token) throw new Error('Failed to acquire ARM token');
  const sep = fullPath.includes('?') ? '&' : '?';
  const query = init.query ? '&' + new URLSearchParams(init.query).toString() : '';
  const url = `${armBase()}${fullPath}${sep}api-version=${init.apiVersion}${query}`;
  const { query: _q, apiVersion: _av, timeoutMs, ...rest } = init;
  return armCountedFetch(url, {
    ...rest,
    headers: {
      ...(rest.headers || {}),
      authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
    },
  }, timeoutMs); // undefined => the shared DEFAULT_SERVER_FETCH_TIMEOUT_MS
}

/** {@link pagedList}'s sibling for the absolute-ARM-path lists (`armFetch`). */
async function armPagedList(fullPath: string, label: string): Promise<any[]> {
  return (await walkFoundryPages(label, (timeoutMs) => armFetch(fullPath, { apiVersion: ML_API, timeoutMs }))).rows;
}

// Data-plane fetch against the AML regional endpoint.
// Sovereign-cloud aware: <region>.api.azureml.ms (Commercial/GCC) vs
// <region>.api.ml.azure.us (GCC-High / IL5) — see cloud-endpoints.amlDataPlaneHost.
async function amlDataPlaneFetch(
  segment: string,
  init: RequestInit = {},
): Promise<Response> {
  // The region must be the one of the AML workspace, or the data plane answers "workspace not found".
  const region =
    process.env.LOOM_AML_REGION ||
    process.env.LOOM_FOUNDRY_REGION ||
    process.env.LOOM_LOCATION ||
    'eastus2';
  const token = await credential.getToken(ARM_SCOPE);
  if (!token?.token) throw new Error('Failed to acquire ARM token for AML data plane');
  const url = `https://${amlDataPlaneHost(region)}${segment.startsWith('/') ? segment : '/' + segment}`;
  const problem = armRequestUrlProblem(url);
  if (problem) throw new FoundryError(400, null, `Azure ML request refused: ${problem}.`);
  return armCountedFetch(url, {
    ...init,
    headers: {
      ...(init.headers || {}),
      authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
    },
  });
}

/**
 * ARM resource path of the standalone Azure ML WORKSPACE (kind=Default) used
 * for compute targets, AutoML jobs, etc. This is distinct from the Foundry hub
 * env (LOOM_FOUNDRY_NAME), which in current deployments points at an Azure
 * OpenAI / AIServices account — NOT an ML workspace. Resolves via
 * resolve-aml-target (LOOM_AML_WORKSPACE → … → LOOM_FOUNDRY_NAME fallback).
 * Throws NotDeployedError (→ 503 honest gate) when the workspace can't be
 * resolved from env, so callers never fake success.
 */
function amlWorkspaceBase(): string {
  try {
    return amlWorkspaceArmPath(resolveAmlTarget());
  } catch (e) {
    if (e instanceof AmlNotConfiguredError) {
      throw new NotDeployedError('Azure Machine Learning workspace', e.hint);
    }
    throw e;
  }
}

/** Resolve the AML workspace's ARM location; falls back to the configured AML
 *  region (never a hard-coded eastus2). */
async function amlWorkspaceLocation(): Promise<string> {
  const target = resolveAmlTarget();
  try {
    const res = await armFetch(amlWorkspaceArmPath(target), { apiVersion: ML_API });
    const j = await readJson<any>(res);
    if (j?.location) return j.location;
  } catch { /* fall through to the configured region */ }
  return target.region;
}

function rg(): string {
  return process.env.LOOM_FOUNDRY_RG || 'rg-csa-loom-admin-eastus2';
}
function sub(): string {
  return process.env.LOOM_FOUNDRY_SUB || required('LOOM_SUBSCRIPTION_ID');
}
export function hubName(): string {
  return process.env.LOOM_FOUNDRY_HUB_NAME || process.env.LOOM_FOUNDRY_NAME || 'aifoundry-csa-loom-eastus2';
}
function hubResourceId(): string {
  return `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(hubName())}`;
}

// ---------------- Projects (child of Hub) ----------------

export interface FoundryProject {
  id: string;
  name: string;
  displayName?: string;
  location?: string;
  kind?: string;
  hubResourceId?: string;
  description?: string;
  provisioningState?: string;
  discoveryUrl?: string;
  createdAt?: string;
}

function shapeProject(raw: any): FoundryProject {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    displayName: p.friendlyName,
    location: raw?.location,
    kind: raw?.kind,
    hubResourceId: p.hubResourceId,
    description: p.description,
    provisioningState: p.provisioningState,
    discoveryUrl: p.discoveryUrl,
    createdAt: raw?.systemData?.createdAt,
  };
}

// ---------------- ML workspaces (model-binding picker) ----------------

export interface MlWorkspaceSummary {
  name: string;
  rg: string;
  location?: string;
  kind?: string;          // Default | Hub | Project | FeatureStore
  friendlyName?: string;
  provisioningState?: string;
  isHub?: boolean;
  discoveryUrl?: string;
}

/**
 * List the Azure Machine Learning workspaces (default, hub, project, feature
 * store) in the configured RG. Real ARM:
 *   GET .../resourceGroups/{rg}/providers/Microsoft.MachineLearningServices/workspaces
 * Used by the ml-model bind picker so a Loom model item can bind to a model
 * registered in any of the tenant's AML workspaces.
 */
export async function listMlWorkspaces(): Promise<MlWorkspaceSummary[]> {
  const res = await armFetch(
    `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces`,
    { apiVersion: ML_API },
  );
  const j = await readJson<{ value?: any[] }>(res);
  return (j?.value || []).map((w: any) => {
    const p = w?.properties || {};
    const kind = (w?.kind || 'Default');
    return {
      name: w?.name,
      rg: rg(),
      location: w?.location,
      kind,
      friendlyName: p.friendlyName,
      provisioningState: p.provisioningState,
      isHub: String(kind).toLowerCase() === 'hub',
      discoveryUrl: p.discoveryUrl,
    } as MlWorkspaceSummary;
  });
}

export async function listProjects(): Promise<FoundryProject[]> {
  // List all ML workspaces in the RG, filter to kind=project + hubResourceId matches our hub.
  const res = await armFetch(
    `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces`,
    { apiVersion: ML_API },
  );
  const j = await readJson<{ value?: any[] }>(res);
  const all = j?.value || [];
  const hub = hubResourceId().toLowerCase();
  return all
    .filter((w) => (w?.kind || '').toLowerCase() === 'project'
                && (w?.properties?.hubResourceId || '').toLowerCase() === hub)
    .map(shapeProject);
}

export async function getProject(name: string): Promise<FoundryProject | null> {
  const res = await armFetch(
    `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(name)}`,
    { apiVersion: ML_API },
  );
  const j = await readJson<any>(res);
  return j ? shapeProject(j) : null;
}

export async function createProject(name: string, displayName: string, description?: string): Promise<FoundryProject> {
  // A Foundry project is a CHILD of a HUB-kind Azure ML workspace. Resolve the
  // hub from LOOM_FOUNDRY_HUB_NAME (falling back to LOOM_FOUNDRY_NAME for
  // back-compat) and VERIFY it is a real, hub-kind workspace before creating.
  // If it isn't, honest-gate (no faked project) — per no-vaporware.md. In the
  // current estate LOOM_FOUNDRY_NAME points at an Azure OpenAI account and
  // there is no hub workspace, so this returns a precise 503.
  const hub = hubName();
  const hubPath = `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(hub)}`;
  const hubRes = await armFetch(hubPath, { apiVersion: ML_API });
  const hubWs = await readJson<any>(hubRes); // 404 → null (not a real ML workspace)
  if (!hubWs) {
    throw new NotDeployedError(
      'AI Foundry project',
      `AI Foundry project requires a hub-kind Azure ML workspace, but '${hub}' was not found as a ` +
      `Microsoft.MachineLearningServices/workspaces resource in resource group '${rg()}'. ` +
      `Set LOOM_FOUNDRY_HUB_NAME to an existing Azure AI Foundry (Azure ML) hub workspace, or create one.`,
    );
  }
  const kind = String(hubWs.kind || 'Default').toLowerCase();
  if (kind !== 'hub') {
    throw new NotDeployedError(
      'AI Foundry project',
      `AI Foundry project requires a hub-kind workspace; '${hub}' is kind='${hubWs.kind || 'Default'}'. ` +
      `Set LOOM_FOUNDRY_HUB_NAME to an Azure ML hub workspace (create one in Azure AI Foundry) so projects can be created under it.`,
    );
  }
  const location = hubWs.location || (await amlWorkspaceLocation());
  const body = {
    location,
    kind: 'Project',
    identity: { type: 'SystemAssigned' },
    properties: {
      friendlyName: displayName,
      description: description || '',
      hubResourceId: hubPath,
    },
  };
  const res = await armFetch(
    `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(name)}`,
    { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(body) },
  );
  // Strict: a 404/non-2xx here throws instead of shaping `null` into `{}`.
  const j = await readJsonOrThrow<any>(res);
  return shapeProject(j);
}

export async function deleteProject(name: string): Promise<void> {
  const res = await armFetch(
    `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(name)}`,
    { apiVersion: ML_API, method: 'DELETE' },
  );
  if (!res.ok && res.status !== 404 && res.status !== 202 && res.status !== 204) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Delete project failed: ${t}`);
  }
}

// ---------------- Prompt Flow (AML data-plane) ----------------

export interface PromptFlow {
  flowId?: string;
  flowName?: string;
  flowType?: string;
  description?: string;
  experimentId?: string;
  createdDate?: string;
  lastModifiedDate?: string;
  flowDefinition?: unknown;
}

function projectDataPlaneSegment(projectName: string, sub_: string, rg_: string): string {
  return `/flow/api/subscriptions/${sub_}/resourceGroups/${rg_}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(projectName)}`;
}

export async function listPromptFlows(projectName: string): Promise<PromptFlow[]> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/PromptFlows?pageSize=50`;
  const res = await amlDataPlaneFetch(seg);
  if (!res.ok) {
    if (res.status === 404) return [];
    const t = await res.text();
    throw new FoundryError(res.status, t, `Prompt Flow list failed (${res.status}): ${t.slice(0, 240)} | endpoint=${seg} | hint=ensure project exists and UAMI has AzureML Data Scientist role`);
  }
  const j: any = await res.json().catch(() => ({}));
  const arr = j?.results || j?.value || (Array.isArray(j) ? j : []);
  return arr.map((r: any) => ({
    flowId: r.flowId || r.id,
    flowName: r.flowName || r.name,
    flowType: r.flowType || r.type,
    description: r.description,
    experimentId: r.experimentId,
    createdDate: r.createdDate,
    lastModifiedDate: r.lastModifiedDate,
    flowDefinition: r.flowDefinition,
  }));
}

export async function getPromptFlow(projectName: string, flowId: string): Promise<PromptFlow | null> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/PromptFlows/${encodeURIComponent(flowId)}`;
  const res = await amlDataPlaneFetch(seg);
  if (res.status === 404) return null;
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Prompt Flow get failed: ${t.slice(0, 240)}`);
  }
  const r: any = await res.json();
  return {
    flowId: r.flowId || r.id,
    flowName: r.flowName || r.name,
    flowType: r.flowType || r.type,
    description: r.description,
    flowDefinition: r.flowDefinition || r,
  };
}

export async function createPromptFlow(projectName: string, body: { flowName: string; flowType?: string; flowDefinition: unknown; description?: string }): Promise<PromptFlow> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/PromptFlows`;
  const res = await amlDataPlaneFetch(seg, { method: 'POST', body: JSON.stringify(body) });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Prompt Flow create failed (${res.status}): ${t.slice(0, 240)}`);
  }
  return res.json().then((flow) => ({ ...flow, flowId: flow?.flowId || flow?.id }));
}

export async function deletePromptFlow(projectName: string, flowId: string): Promise<void> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/PromptFlows/${encodeURIComponent(flowId)}`;
  const res = await amlDataPlaneFetch(seg, { method: 'DELETE' });
  if (!res.ok && res.status !== 404 && res.status !== 204) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Prompt Flow delete failed: ${t.slice(0, 240)}`);
  }
}

export async function updatePromptFlow(projectName: string, flowId: string, flowDefinition: unknown): Promise<PromptFlow> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/PromptFlows/${encodeURIComponent(flowId)}`;
  const res = await amlDataPlaneFetch(seg, { method: 'PUT', body: JSON.stringify({ flowDefinition }) });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Prompt Flow update failed (${res.status}): ${t.slice(0, 240)}`);
  }
  return await res.json();
}

export async function submitFlowRun(projectName: string, flowId: string, inputs: Record<string, unknown>): Promise<any> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/PromptFlows/${encodeURIComponent(flowId)}/submit`;
  const res = await amlDataPlaneFetch(seg, { method: 'POST', body: JSON.stringify({ inputs }) });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch {}
  if (!res.ok) {
    throw new FoundryError(res.status, parsed, `Flow run failed (${res.status}): ${text.slice(0, 240)}`);
  }
  return parsed;
}

// ---------------- Evaluations (AML data-plane) ----------------

export interface FoundryEvaluation {
  id: string;
  name?: string;
  displayName?: string;
  status?: string;
  evaluatorIds?: string[];
  datasetId?: string;
  modelDeployment?: string;
  metrics?: Record<string, number>;
  createdDate?: string;
}

export async function listEvaluations(projectName: string): Promise<FoundryEvaluation[]> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/evaluations?pageSize=50`;
  const res = await amlDataPlaneFetch(seg);
  if (!res.ok) {
    if (res.status === 404) return [];
    const t = await res.text();
    throw new FoundryError(res.status, t, `Evaluations list failed (${res.status}): ${t.slice(0, 240)} | endpoint=${seg} | hint=ensure project + AML data plane reachable`);
  }
  const j: any = await res.json().catch(() => ({}));
  const arr = j?.results || j?.value || (Array.isArray(j) ? j : []);
  return arr.map((r: any) => ({
    id: r.id || r.evaluationId,
    name: r.name,
    displayName: r.displayName,
    status: r.status,
    evaluatorIds: r.evaluatorIds,
    datasetId: r.datasetId,
    modelDeployment: r.modelDeployment,
    metrics: r.metrics,
    createdDate: r.createdDate,
  }));
}

export async function getEvaluation(projectName: string, id: string): Promise<FoundryEvaluation | null> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/evaluations/${encodeURIComponent(id)}`;
  const res = await amlDataPlaneFetch(seg);
  if (res.status === 404) return null;
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Evaluation get failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

export async function createEvaluation(projectName: string, body: {
  displayName: string;
  datasetId: string;
  modelDeployment?: string;
  evaluatorIds: string[];
}): Promise<any> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/evaluations`;
  const res = await amlDataPlaneFetch(seg, { method: 'POST', body: JSON.stringify(body) });
  if (!res.ok) {
    const t = await res.text();
    // A 404 / "workspace not found" means the AML workspace or its region is
    // mis-targeted (or the project doesn't exist) — surface an honest infra
    // gate (503) naming the exact env, never a faked evaluation object.
    if (res.status === 404 || /workspace\s+.*not\s+found/i.test(t)) {
      throw new NotDeployedError(
        'Azure ML evaluations',
        `The Azure ML data plane could not find workspace/project '${projectName}' in region ` +
        `'${process.env.LOOM_AML_REGION || process.env.LOOM_FOUNDRY_REGION || process.env.LOOM_LOCATION || 'eastus2'}'. ` +
        `Set LOOM_AML_WORKSPACE + LOOM_AML_REGION (and LOOM_AML_RESOURCE_GROUP) to the deployed Azure ML workspace, ` +
        `and grant the Console UAMI the "AzureML Data Scientist" role on it. Detail: ${String(t).slice(0, 160)}`,
      );
    }
    throw new FoundryError(res.status, t, `Evaluation create failed (${res.status}): ${t.slice(0, 240)}`);
  }
  return await res.json();
}

export async function getEvaluationResults(projectName: string, id: string): Promise<any> {
  const seg = `${projectDataPlaneSegment(projectName, sub(), rg())}/evaluations/${encodeURIComponent(id)}/results`;
  const res = await amlDataPlaneFetch(seg);
  if (res.status === 404) return null;
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Evaluation results failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

// ---------------- Content Safety ----------------
// Env-gated: when LOOM_CONTENT_SAFETY_ENDPOINT is missing, we surface
// NotDeployed so the editor can show an honest MessageBar.

export class NotDeployedError extends Error {
  service: string;
  hint: string;
  constructor(service: string, hint: string) {
    super(`${service} is not provisioned in this deployment`);
    this.service = service;
    this.hint = hint;
  }
}

function contentSafetyEndpoint(): string {
  const ep = process.env.LOOM_CONTENT_SAFETY_ENDPOINT;
  if (ep && ep.trim()) return ep.trim().replace(/\/$/, '');
  // Default-ON / opt-out (loom_default_on_opt_out): when no dedicated Content
  // Safety account is wired, fall back to the shared multi-service Azure AI
  // Services (Foundry) account — an AIServices-kind account serves the
  // /contentsafety data plane on the same cognitiveservices.* host (the same
  // endpoint bicep sets LOOM_CONTENT_SAFETY_ENDPOINT to when contentSafetyEnabled
  // is false — `loomAiEnrichEndpoint`). So moderation stays fully functional.
  const shared = firstEnvEndpoint(AI_SERVICES_FALLBACK_ENVS);
  if (shared) return shared;
  throw new NotDeployedError('Azure AI Content Safety',
    'Set LOOM_CONTENT_SAFETY_ENDPOINT to a deployed Content Safety resource (e.g. https://<name>.cognitiveservices.azure.com), or deploy the shared Azure AI Services account (LOOM_AOAI_ENDPOINT / LOOM_FOUNDRY_ENDPOINT) it falls back to.');
}

async function contentSafetyToken(): Promise<string> {
  // Sovereign-correct Cognitive Services audience (cognitiveservices.azure.us
  // in Gov, .com in Commercial). Hard-coding the Commercial scope 401s Content
  // Safety in Azure Government — use the shared cogScope() helper.
  const t = await credential.getToken(cogScope());
  if (!t?.token) throw new Error('Failed to acquire token for Content Safety');
  return t.token;
}

export async function moderateText(text: string, categories?: string[]): Promise<any> {
  const ep = contentSafetyEndpoint();
  const tok = await contentSafetyToken();
  const body: any = { text };
  if (categories?.length) body.categories = categories;
  const res = await armCountedFetch(`${ep}/contentsafety/text:analyze?api-version=2024-09-01`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Content Safety text analyze failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

export async function moderateImage(imageBase64: string): Promise<any> {
  const ep = contentSafetyEndpoint();
  const tok = await contentSafetyToken();
  const res = await armCountedFetch(`${ep}/contentsafety/image:analyze?api-version=2024-09-01`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ image: { content: imageBase64 } }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Content Safety image analyze failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

// ---------------- Custom text blocklists (Content Safety data-plane) ---------
//
// Custom blocklists let an admin add bespoke terms / regexes on top of the
// built-in harm classifiers. They live on the Content Safety data-plane (the
// same host as text:analyze), NOT on ARM:
//   list items create = PATCH {ep}/contentsafety/text/blocklists/{name}
//   list blocklists   = GET   {ep}/contentsafety/text/blocklists
//   get blocklist     = GET   {ep}/contentsafety/text/blocklists/{name}
//   delete blocklist  = DELETE {ep}/contentsafety/text/blocklists/{name}
//   add items         = POST  {ep}/contentsafety/text/blocklists/{name}:addOrUpdateBlocklistItems
//   remove items      = POST  {ep}/contentsafety/text/blocklists/{name}:removeBlocklistItems
//   list items        = GET   {ep}/contentsafety/text/blocklists/{name}/blocklistItems
// api-version 2024-09-01. RBAC: Cognitive Services Contributor (or Owner) for
// the write ops; Cognitive Services User suffices for the GETs.
// Ref: https://learn.microsoft.com/azure/ai-services/content-safety/how-to/use-blocklist

const CS_DATA_API = '2024-09-01';

export interface Blocklist { blocklistName: string; description?: string }
export interface BlocklistItem { blocklistItemId: string; text: string; description?: string; isRegex?: boolean }

async function contentSafetyFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const ep = contentSafetyEndpoint();
  const tok = await contentSafetyToken();
  const sep = path.includes('?') ? '&' : '?';
  const url = `${ep}/contentsafety${path}${sep}api-version=${CS_DATA_API}`;
  return armCountedFetch(url, {
    ...init,
    headers: { ...(init.headers || {}), authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
  });
}

async function readContentSafety<T>(res: Response, op: string, allow404 = false): Promise<T | null> {
  if (allow404 && res.status === 404) return null;
  const text = await res.text();
  let parsed: any = undefined;
  if (text) { try { parsed = JSON.parse(text); } catch { parsed = text; } }
  if (!res.ok) {
    const msg = parsed?.error?.message || (typeof parsed === 'string' ? parsed : `${op} failed (${res.status})`);
    throw new FoundryError(res.status, parsed, `Content Safety ${op}: ${String(msg).slice(0, 240)}`);
  }
  return (parsed as T) ?? ({} as T);
}

/**
 * RAI content-filter policies (ARM) — replaces the previously fabricated
 * "default" threshold row. Delegates to the Cognitive Services account client so
 * every threshold returned is a REAL persisted policy value. The honest
 * not-deployed gate is preserved: when neither a Content Safety endpoint nor a
 * model-hosting account is configured, the underlying client throws and the
 * route surfaces a warning MessageBar.
 */
export async function listContentSafetyPolicies(): Promise<{ name: string; thresholds: Record<string, number> }[]> {
  // Honest gate — throws NotDeployedError when Content Safety isn't provisioned.
  contentSafetyEndpoint();
  // The real policy list + thresholds come from the RAI-policy ARM surface,
  // exposed via /api/items/content-safety/rai-policies. This legacy helper is
  // kept for the verdict-shaped pipeline callers and intentionally returns an
  // empty array (no fabricated thresholds) — the editor reads the RAI route.
  return [];
}

export async function listBlocklists(): Promise<Blocklist[]> {
  const res = await contentSafetyFetch('/text/blocklists');
  const j = await readContentSafety<{ value?: Blocklist[] }>(res, 'list blocklists');
  return (j?.value || []).map((b) => ({ blocklistName: b.blocklistName, description: b.description }));
}

/** Create or update a blocklist (PATCH). Returns the persisted blocklist. */
export async function upsertBlocklist(name: string, description?: string): Promise<Blocklist> {
  const res = await contentSafetyFetch(`/text/blocklists/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    body: JSON.stringify({ description: description ?? '' }),
  });
  const j = await readContentSafety<Blocklist>(res, 'create blocklist');
  return { blocklistName: j?.blocklistName ?? name, description: j?.description ?? description };
}

export async function deleteBlocklist(name: string): Promise<void> {
  const res = await contentSafetyFetch(`/text/blocklists/${encodeURIComponent(name)}`, { method: 'DELETE' });
  if (!res.ok && ![200, 204, 404].includes(res.status)) {
    await readContentSafety(res, 'delete blocklist');
  }
}

export async function listBlocklistItems(name: string): Promise<BlocklistItem[]> {
  const res = await contentSafetyFetch(`/text/blocklists/${encodeURIComponent(name)}/blocklistItems`);
  const j = await readContentSafety<{ value?: any[]; values?: any[] }>(res, 'list blocklist items');
  // The API spells this `value` in current docs; older payloads used `values`.
  const rows = j?.value || (j as any)?.values || [];
  return rows.map((i: any) => ({ blocklistItemId: i.blocklistItemId, text: i.text, description: i.description, isRegex: i.isRegex }));
}

export interface AddBlocklistItemInput { text: string; description?: string; isRegex?: boolean }

/** Add (or update) up to 100 items to a blocklist in one call. */
export async function addBlocklistItems(name: string, items: AddBlocklistItemInput[]): Promise<BlocklistItem[]> {
  const res = await contentSafetyFetch(`/text/blocklists/${encodeURIComponent(name)}:addOrUpdateBlocklistItems`, {
    method: 'POST',
    body: JSON.stringify({
      blocklistItems: items.map((i) => ({
        text: i.text,
        ...(i.description ? { description: i.description } : {}),
        ...(i.isRegex ? { isRegex: true } : {}),
      })),
    }),
  });
  const j = await readContentSafety<{ blocklistItems?: any[] }>(res, 'add blocklist items');
  return (j?.blocklistItems || []).map((i: any) => ({ blocklistItemId: i.blocklistItemId, text: i.text, description: i.description, isRegex: i.isRegex }));
}

export async function removeBlocklistItems(name: string, blocklistItemIds: string[]): Promise<void> {
  const res = await contentSafetyFetch(`/text/blocklists/${encodeURIComponent(name)}:removeBlocklistItems`, {
    method: 'POST',
    body: JSON.stringify({ blocklistItemIds }),
  });
  if (!res.ok && res.status !== 204) {
    await readContentSafety(res, 'remove blocklist items');
  }
}

// ---------------- Copilot safety pipeline (verdict-shaped wrappers) ----------
// These power the "content-safety verdict on every persona" pipeline: each
// copilot orchestrator runs shieldPrompt() + moderateContent() on the user
// prompt (input) and moderateContent() on the LLM completion (output). When
// LOOM_CONTENT_SAFETY_ENDPOINT is unset they fail open (blocked:false) so the
// UI can render an honest "not configured" warning rather than crashing — the
// orchestrator checks isSafetyConfigured() first to decide whether to gate.

/** Severity threshold that counts as "blocked" — Medium, matching the
 *  Azure AI Foundry portal's default content filter. */
const CONTENT_SAFETY_BLOCK_SEVERITY = 4;

export interface ContentSafetyVerdict {
  blocked: boolean;
  /** Human-readable moderation reason surfaced in the UI MessageBar. */
  reason: string;
  category?: string;
  severity?: number;
}

/** True when a Content Safety endpoint is CONFIGURED via env.
 *  #4432: configured is NOT reachable — on the live estate this was true while
 *  the host did not resolve at all. Anything reporting moderation STATUS to a
 *  human must use {@link contentSafetyHealth}. */
export function isSafetyConfigured(): boolean {
  return !!process.env.LOOM_CONTENT_SAFETY_ENDPOINT;
}

export interface ContentSafetyHealth {
  configured: boolean;
  /** The endpoint answered. `false` with `configured:true` = failing open,
   *  i.e. prompts are NOT being screened. */
  reachable: boolean;
  error?: string;
}

let _csHealth: { at: number; value: ContentSafetyHealth } | null = null;
const CS_HEALTH_TTL_MS = 60_000;

/**
 * Measured Content Safety status (#4432).
 *
 * `/api/copilot/status` used to report `contentSafety: isSafetyConfigured()` —
 * a bare env read — so it claimed prompts were filtered while the endpoint's
 * host did not resolve from the console (`ENOTFOUND`, measured 2026-09-10) and
 * nothing was screened. R7: a status must not assert what it did not establish,
 * so this CALLS the endpoint; a completed round-trip proves reachability.
 * Cached 60s — this runs on a status poll, not a chat turn.
 */
export async function contentSafetyHealth(): Promise<ContentSafetyHealth> {
  const configured = isSafetyConfigured();
  if (!configured) return { configured: false, reachable: false };
  const hit = _csHealth;
  if (hit && Date.now() - hit.at < CS_HEALTH_TTL_MS) return hit.value;

  let value: ContentSafetyHealth;
  try {
    const ep = await resolveContentSafetyEndpoint();
    if (!ep) {
      value = { configured, reachable: false, error: 'No Content Safety endpoint resolved.' };
    } else {
      const tok = await contentSafetyToken();
      const res = await armCountedFetch(`${ep}/contentsafety/text:analyze?api-version=2024-09-01`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'ping', categories: ['Hate'] }),
      });
      value = res.ok
        ? { configured, reachable: true }
        : { configured, reachable: false, error: `Content Safety answered HTTP ${res.status}. Prompts are NOT being screened.` };
    }
  } catch (e: any) {
    // A statement of fact, not a chore: auto-bind-by-default.md forbids
    // "go set LOOM_X" as the terminal user-facing state, and the platform now
    // deploys this binding itself (deploy-planner/cognitive-account.bicep).
    const cause = e?.cause?.code || e?.code;
    value = {
      configured,
      reachable: false,
      error:
        `Could not reach the Content Safety endpoint (${cause ? `${cause}: ` : ''}` +
        `${String(e?.message || e).slice(0, 200)}). Prompts are NOT being screened.`,
    };
  }
  _csHealth = { at: Date.now(), value };
  return value;
}

/**
 * Resolve the Content Safety endpoint. Env-first
 * (LOOM_CONTENT_SAFETY_ENDPOINT); then best-effort discovery from the Foundry
 * hub connections list (category contains "ContentSafety"). Returns null when
 * neither is available so callers honest-gate instead of hard-failing.
 */
export async function resolveContentSafetyEndpoint(): Promise<string | null> {
  const envEp = process.env.LOOM_CONTENT_SAFETY_ENDPOINT;
  if (envEp) return envEp.replace(/\/$/, '');
  try {
    const conns = await listConnections();
    const cs = conns.find((c) =>
      (c.category || '').toLowerCase().includes('contentsafety'),
    );
    if (cs?.target) return cs.target.replace(/\/$/, '');
  } catch { /* Foundry discovery is best-effort */ }
  return null;
}

/**
 * Fail open when a Content Safety round-trip never produced a verdict — a
 * THROWN fetch (DNS `ENOTFOUND`, `ECONNREFUSED`, TLS, `FetchTimeoutError`).
 *
 * #4432: the helpers below documented "fail-open on a transient error" but only
 * implemented it for `!res.ok`. A thrown fetch escaped both, propagated through
 * `Promise.all([...])` in the orchestrate route (which had no wrapper), and
 * became a bare Next.js 500 with a non-JSON body — the causeless "Error: HTTP
 * 500" the chat pane showed. Measured live 2026-09-10: the endpoint is set and
 * its host does not resolve from the console, so EVERY turn threw here.
 *
 * Failing open is correct — a moderation outage must not take chat down — but
 * it must be LOUD, so the warning names the real cause (R7).
 */
function safetyFailOpen(op: string, e: unknown): ContentSafetyVerdict {
  const cause = (e as any)?.cause?.code || (e as any)?.code;
  const msg = e instanceof Error ? e.message : String(e);
  // eslint-disable-next-line no-console
  console.warn(
    `[content-safety] ${op} could not reach the Content Safety endpoint ` +
      `(${cause ? `${cause}: ` : ''}${msg.slice(0, 200)}). ` +
      `Failing OPEN — the prompt was NOT screened. The platform deploys this ` +
      `binding itself (deploy-planner/cognitive-account.bicep provisions the ` +
      `account's private endpoint + privatelink.cognitiveservices A record). ` +
      `The MOST COMMON cause is that infra deploy not having run, or not having ` +
      `taken. This code has NOT established that, though: transient DNS, an NSG ` +
      `change, throttling and a deleted account all produce this same symptom (R7).`,
  );
  return { blocked: false, reason: '' };
}

/**
 * Prompt Shields — detect direct jailbreak / prompt-injection in the user
 * prompt. POST /contentsafety/text:shieldPrompt?api-version=2024-09-01.
 * Returns { blocked:true } when attackDetected. Fail-open (blocked:false) on a
 * missing endpoint, an unreachable endpoint, or a transient Content Safety
 * error so chat is never broken by a moderation-service blip.
 */
export async function shieldPrompt(userPrompt: string): Promise<ContentSafetyVerdict> {
  let ep: string | null;
  try { ep = await resolveContentSafetyEndpoint(); } catch (e) { return safetyFailOpen('shieldPrompt', e); }
  if (!ep) return safetyFailOpen('shieldPrompt', new Error('#4458 endpoint did not resolve (empty)')); // loud, not silent
  let tok: string;
  // An unobtainable token (IMDS blip, or Cognitive Services User revoked
  // out-of-band) is an UNSCREENED prompt too, so it gets the same loud
  // treatment — a silent return here is how the UI reports "screened" while
  // nothing is.
  try { tok = await contentSafetyToken(); } catch (e) { return safetyFailOpen('shieldPrompt', e); }
  let res: Response;
  try {
    res = await armCountedFetch(`${ep}/contentsafety/text:shieldPrompt?api-version=2024-09-01`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ userPrompt: userPrompt.slice(0, 10_000), documents: [] }),
    });
  } catch (e) {
    return safetyFailOpen('shieldPrompt', e);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    console.warn(`[content-safety] shieldPrompt failed ${res.status}: ${t.slice(0, 200)}`);
    return { blocked: false, reason: '' };
  }
  // A 200 whose body will not parse is NOT a verdict of "no attack" — it is no
  // verdict at all, and collapsing it to `{}` reads as clean. Fail open, loudly.
  let j: any;
  try { j = await res.json(); } catch (e) { return safetyFailOpen('shieldPrompt', e); }
  const attack = j?.userPromptAnalysis?.attackDetected === true;
  return {
    blocked: attack,
    reason: attack ? 'Prompt injection detected by content safety' : '',
  };
}

/**
 * Harm-category moderation for prompt input OR LLM output.
 * POST /contentsafety/text:analyze?api-version=2024-09-01.
 * Blocks when any category severity >= CONTENT_SAFETY_BLOCK_SEVERITY.
 * Fail-open on a missing endpoint, an unreachable endpoint, or a transient error.
 */
export async function moderateContent(text: string): Promise<ContentSafetyVerdict> {
  let ep: string | null;
  try { ep = await resolveContentSafetyEndpoint(); } catch (e) { return safetyFailOpen('moderateContent', e); }
  if (!ep) return { blocked: false, reason: '' };
  if (!text.trim()) return { blocked: false, reason: '' };
  let tok: string;
  // Same reasoning as shieldPrompt: an unobtainable token is an unscreened
  // prompt, and it must say so.
  try { tok = await contentSafetyToken(); } catch (e) { return safetyFailOpen('moderateContent', e); }
  let res: Response;
  try {
    res = await armCountedFetch(`${ep}/contentsafety/text:analyze?api-version=2024-09-01`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: text.slice(0, 10_000), // API limit: 10 000 chars per call
        categories: ['Hate', 'SelfHarm', 'Sexual', 'Violence'],
      }),
    });
  } catch (e) {
    return safetyFailOpen('moderateContent', e);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    console.warn(`[content-safety] moderateContent failed ${res.status}: ${t.slice(0, 200)}`);
    return { blocked: false, reason: '' };
  }
  // Same as shieldPrompt: an unparseable 200 is an absent verdict, not a clean
  // one, and must not read as "nothing was flagged".
  let j: any;
  try { j = await res.json(); } catch (e) { return safetyFailOpen('moderateContent', e); }
  const hits: Array<{ category: string; severity: number }> =
    (j?.categoriesAnalysis || []).filter((c: any) => (c?.severity ?? 0) >= CONTENT_SAFETY_BLOCK_SEVERITY);
  if (hits.length === 0) return { blocked: false, reason: '' };
  const worst = hits.sort((a, b) => b.severity - a.severity)[0];
  return {
    blocked: true,
    reason: `Content safety blocked: ${worst.category} (severity ${worst.severity})`,
    category: worst.category,
    severity: worst.severity,
  };
}

// ---------------- Tracing (App Insights via ARM) ----------------

function appInsightsResourceId(): string {
  // Hub workspace has an applicationInsights property — we resolve it on demand.
  // We let getWorkspaceInfo() supply it.
  return ''; // sentinel — resolved at call time
}

export interface TraceRow {
  timestamp: string;
  name?: string;
  operationName?: string;
  operationId?: string;
  duration?: number;
  success?: boolean;
  resultCode?: string;
  message?: string;
  customDimensions?: Record<string, unknown>;
}

export async function queryTraces(opts: { hours?: number; operation?: string } = {}): Promise<TraceRow[]> {
  void appInsightsResourceId; // keep helper exported reference style
  const ws = await getWorkspaceInfo();
  const appiId = ws?.applicationInsights;
  if (!appiId) {
    throw new NotDeployedError('Application Insights',
      'The Foundry hub has no applicationInsights resource bound. Bind one in the hub workspace properties.');
  }
  const hours = Math.max(1, Math.min(24 * 7, opts.hours || 24));
  let query = `union traces, dependencies, customEvents | where timestamp > ago(${hours}h)`;
  if (opts.operation) query += ` | where operation_Name == "${kqlEscapeDouble(opts.operation)}"`;
  query += ` | order by timestamp desc | take 200 | project timestamp, name, operation_Name, operation_Id, duration, success, resultCode, message, customDimensions`;
  // App Insights query via Log Analytics-backed API. /query supports KQL.
  // Using 2015-05-01 (stable GA) on the application/components resource.
  const path = `${appiId}/api/query`;
  const res = await armFetch(path, { apiVersion: '2015-05-01', method: 'POST', body: JSON.stringify({ query }) });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `App Insights query failed (${res.status}): ${t.slice(0, 240)} | endpoint=${path}`);
  }
  const j: any = await res.json();
  const table = j?.tables?.[0];
  if (!table) return [];
  const cols: string[] = (table.columns || []).map((c: any) => c.name);
  const rows: any[][] = table.rows || [];
  return rows.map((r) => {
    const o: any = {};
    cols.forEach((c, i) => { o[c] = r[i]; });
    return {
      timestamp: o.timestamp,
      name: o.name,
      operationName: o.operation_Name,
      operationId: o.operation_Id,
      duration: o.duration,
      success: o.success,
      resultCode: o.resultCode,
      message: o.message,
      customDimensions: o.customDimensions,
    } as TraceRow;
  });
}

// ---- Trace detail: the full span tree for one operation_Id (trace) ----
//
// Foundry/OpenTelemetry GenAI spans land in App Insights as `dependencies`
// (outbound calls — model invocations, tool calls) and `requests` (server
// entry spans), correlated by `operation_Id`. We union both, project the OTel
// span id + parent id from customDimensions, and return them ordered so the UI
// can reconstruct the parent→child tree client-side.
export interface AppInsightsSpan {
  id: string;
  parentId?: string;
  name?: string;
  kind?: string;          // request | dependency
  timestamp?: string;
  duration?: number;
  success?: boolean;
  resultCode?: string;
  /** Selected GenAI semantic-convention dimensions (model, tokens, etc.). */
  genAiSystem?: string;
  genAiModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  customDimensions?: Record<string, unknown>;
}

export async function queryTraceDetail(traceId: string): Promise<{ spans: AppInsightsSpan[] }> {
  const ws = await getWorkspaceInfo();
  const appiId = ws?.applicationInsights;
  if (!appiId) {
    throw new NotDeployedError('Application Insights',
      'The Foundry hub has no applicationInsights resource bound. Bind one in the hub workspace properties.');
  }
  const safeId = traceId.replace(/[^A-Za-z0-9_\-.]/g, '');
  if (!safeId) throw new FoundryError(400, null, 'A valid traceId (operation_Id) is required.');
  // union dependencies + requests, tag the source table, keep OTel correlation.
  const query =
    `union (dependencies | extend _kind='dependency'), (requests | extend _kind='request') ` +
    `| where operation_Id == "${safeId}" ` +
    `| order by timestamp asc ` +
    `| take 500 ` +
    `| project id, _kind, name, duration, success, resultCode, timestamp, ` +
    `parentId=tostring(operation_ParentId), customDimensions`;
  const path = `${appiId}/api/query`;
  const res = await armFetch(path, { apiVersion: '2015-05-01', method: 'POST', body: JSON.stringify({ query }) });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `App Insights trace-detail query failed (${res.status}): ${t.slice(0, 240)} | endpoint=${path}`);
  }
  const j: any = await res.json();
  const table = j?.tables?.[0];
  if (!table) return { spans: [] };
  const cols: string[] = (table.columns || []).map((c: any) => c.name);
  const rows: any[][] = table.rows || [];
  const num = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const spans = rows.map((r) => {
    const o: any = {};
    cols.forEach((c, i) => { o[c] = r[i]; });
    let cd: Record<string, unknown> = {};
    if (o.customDimensions) {
      try { cd = typeof o.customDimensions === 'string' ? JSON.parse(o.customDimensions) : o.customDimensions; } catch { cd = {}; }
    }
    return {
      id: String(o.id ?? ''),
      parentId: o.parentId ? String(o.parentId) : undefined,
      name: o.name,
      kind: o._kind,
      timestamp: o.timestamp,
      duration: o.duration,
      success: o.success,
      resultCode: o.resultCode,
      genAiSystem: (cd['gen_ai.system'] as string) || undefined,
      genAiModel: (cd['gen_ai.request.model'] as string) || (cd['gen_ai.response.model'] as string) || undefined,
      inputTokens: num(cd['gen_ai.usage.input_tokens'] ?? cd['gen_ai.usage.prompt_tokens']),
      outputTokens: num(cd['gen_ai.usage.output_tokens'] ?? cd['gen_ai.usage.completion_tokens']),
      customDimensions: cd,
    } as AppInsightsSpan;
  });
  return { spans };
}

// ---- MLflow run -> GenAI traces join (DBX-10) ----
//
// MLflow 3.x GenAI traces export as OpenTelemetry spans that land in the SAME
// App Insights resource the `tracing` (AIF-13) surface already reads. The MLflow
// autolog / OTel bridge stamps the owning run id onto the span's
// customDimensions. We reuse the shared trace store (getWorkspaceInfo +
// armFetch, same `/api/query` path as queryTraceDetail) — no new resource, no
// duplicate store — and group the run's spans into distinct traces
// (operation_Id) so the ml-experiment editor can list them and drill into each
// span tree via the existing queryTraceDetail(operation_Id).
export interface RunTraceSummary {
  /** operation_Id — pass to queryTraceDetail() for the span tree. */
  traceId: string;
  name?: string;
  spanCount: number;
  startTime?: string;
  endTime?: string;
  errorCount: number;
}

/** The traces of a run, or with `traceId` only that one, so an empty answer means it is not of this run. */
export async function queryTracesByRunId(runId: string, hoursOpt = 24 * 7, traceId?: string): Promise<RunTraceSummary[]> {
  const safeId = String(runId || '').replace(/[^A-Za-z0-9_\-.]/g, '');
  if (!safeId) throw new FoundryError(400, null, 'A valid MLflow run_id is required.');
  const ws = await getWorkspaceInfo();
  const appiId = ws?.applicationInsights;
  if (!appiId) {
    throw new NotDeployedError('Application Insights',
      'The Foundry hub has no applicationInsights resource bound — MLflow GenAI traces are exported there. Bind one in the hub workspace properties.');
  }
  const hours = Math.max(1, Math.min(24 * 30, hoursOpt || 24 * 7));
  // Join on the run id across the keys the MLflow OTel bridge uses. The id is
  // sanitised above, so it is safe to interpolate into the KQL string literal.
  const query =
    `union (dependencies | extend _k='dependency'), (requests | extend _k='request'), (customEvents | extend _k='event') ` +
    `| where timestamp > ago(${hours}h) ` +
    (traceId ? `| where operation_Id == "${traceId.replace(/[^A-Za-z0-9_\-.]/g, '')}" ` : '') +
    `| extend _rid = coalesce(tostring(customDimensions['mlflow.run_id']), tostring(customDimensions['mlflow.trace.run_id']), tostring(customDimensions['run_id'])) ` +
    `| where _rid == "${safeId}" ` +
    `| summarize spanCount=count(), startTime=min(timestamp), endTime=max(timestamp), errorCount=countif(success == false), name=take_any(name) by operation_Id ` +
    `| order by startTime desc | take 100 ` +
    `| project operation_Id, spanCount, startTime, endTime, errorCount, name`;
  const path = `${appiId}/api/query`;
  const res = await armFetch(path, { apiVersion: '2015-05-01', method: 'POST', body: JSON.stringify({ query }) });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `App Insights run-trace query failed (${res.status}): ${t.slice(0, 240)}`);
  }
  const j: any = await res.json();
  const table = j?.tables?.[0];
  if (!table) return [];
  const cols: string[] = (table.columns || []).map((c: any) => c.name);
  const rows: any[][] = table.rows || [];
  return rows.map((r) => {
    const o: any = {};
    cols.forEach((c, i) => { o[c] = r[i]; });
    return {
      traceId: String(o.operation_Id ?? ''),
      name: o.name ? String(o.name) : undefined,
      spanCount: Number(o.spanCount) || 0,
      startTime: o.startTime,
      endTime: o.endTime,
      errorCount: Number(o.errorCount) || 0,
    } as RunTraceSummary;
  }).filter((t) => t.traceId);
}

// ---- Observability dashboard (Application analytics) ----
//
// Microsoft Foundry's Monitoring → "Application analytics" surface aggregates
// the SAME App Insights resource the tracing surface uses (ws.applicationInsights)
// into token consumption, latency (p50/p95), exception count, request volume,
// and per-operation breakdowns. We run a handful of KQL aggregations against the
// `{appiId}/api/query` endpoint (same auth + ARM path as queryTraceDetail) and
// shape them for the dashboard. GenAI token usage comes from the OTel
// semantic-convention customDimensions on `dependencies` spans.

export interface ObservabilitySummary {
  hours: number;
  /** Header KPIs. */
  totals: {
    requests: number;
    dependencies: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
    p50Ms?: number;
    p95Ms?: number;
  };
  /** Requests + failures bucketed over time (for the volume line chart). */
  requestsOverTime: { t: string; count: number; failed: number }[];
  /** Token consumption bucketed over time (input + output). */
  tokensOverTime: { t: string; input: number; output: number }[];
  /** Per-operation latency p95 + call count (for the breakdown bar chart). */
  byOperation: { operation: string; count: number; p95Ms?: number; failed: number }[];
  /**
   * True when one or more of the four independent App Insights KQL queries
   * timed out or failed — the dashboard still renders the sections that
   * succeeded (empty arrays / zeroed totals for the degraded ones). Honest
   * partial-result signal per .claude/rules/no-vaporware.md (no fake fill-in).
   */
  partial?: boolean;
  /** Per-section failure reason, keyed by the field it feeds. */
  sectionErrors?: Partial<Record<'totals' | 'requestsOverTime' | 'tokensOverTime' | 'byOperation', string>>;
}

/** The four independently-queried observability sections. */
export type ObsSection = 'totals' | 'requestsOverTime' | 'tokensOverTime' | 'byOperation';

/** A settled App Insights KQL result (or the reason its query failed/timed out). */
type ObsTable = { cols: string[]; rows: any[][] };

/**
 * Pure assembler: turn the four SETTLED App Insights KQL results into an
 * ObservabilitySummary, defaulting any failed/timed-out section to its empty
 * shape and recording WHY in `sectionErrors`. Exported so it can be unit-tested
 * without a live Azure round-trip. Never throws on a rejected section and never
 * dereferences a null/absent table — a slow backend degrades to a partial
 * dashboard instead of a crash or a full 502.
 */
export function assembleObservabilitySummary(
  hours: number,
  settled: {
    totals: PromiseSettledResult<ObsTable>;
    requestsOverTime: PromiseSettledResult<ObsTable>;
    tokensOverTime: PromiseSettledResult<ObsTable>;
    byOperation: PromiseSettledResult<ObsTable>;
  },
): ObservabilitySummary {
  const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const numU = (v: unknown): number | undefined => { const n = Number(v); return Number.isFinite(n) ? n : undefined; };
  const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  const sectionErrors: NonNullable<ObservabilitySummary['sectionErrors']> = {};
  // Return the table's rows-as-objects on success; on failure record the reason
  // and hand back an empty table so downstream `.map` is always safe.
  const rowsOf = (section: ObsSection, r: PromiseSettledResult<ObsTable>): Record<string, any>[] => {
    if (r.status === 'fulfilled' && r.value) return toObjects(r.value);
    if (r.status === 'rejected') sectionErrors[section] = reason(r.reason);
    return [];
  };

  const totalsRow = rowsOf('totals', settled.totals)[0] || {};
  const reqRows = rowsOf('requestsOverTime', settled.requestsOverTime);
  const tokRows = rowsOf('tokensOverTime', settled.tokensOverTime);
  const opRows = rowsOf('byOperation', settled.byOperation);

  const partial = Object.keys(sectionErrors).length > 0;
  return {
    hours,
    totals: {
      requests: num(totalsRow.requests),
      dependencies: num(totalsRow.dependencies),
      failures: num(totalsRow.failures),
      inputTokens: num(totalsRow.inputTokens),
      outputTokens: num(totalsRow.outputTokens),
      p50Ms: numU(totalsRow.p50Ms),
      p95Ms: numU(totalsRow.p95Ms),
    },
    requestsOverTime: reqRows.map((r) => ({ t: String(r.timestamp), count: num(r.count), failed: num(r.failed) })),
    tokensOverTime: tokRows.map((r) => ({ t: String(r.timestamp), input: num(r.input), output: num(r.output) })),
    byOperation: opRows.map((r) => ({ operation: String(r.op ?? ''), count: num(r.count), p95Ms: numU(r.p95), failed: num(r.failed) })),
    ...(partial ? { partial, sectionErrors } : {}),
  };
}

async function appiQuery(appiId: string, query: string): Promise<{ cols: string[]; rows: any[][] }> {
  const path = `${appiId}/api/query`;
  const res = await armFetch(path, { apiVersion: '2015-05-01', method: 'POST', body: JSON.stringify({ query }) });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `App Insights query failed (${res.status}): ${t.slice(0, 240)} | endpoint=${path}`);
  }
  const j: any = await res.json();
  const table = j?.tables?.[0];
  if (!table) return { cols: [], rows: [] };
  return { cols: (table.columns || []).map((c: any) => c.name), rows: table.rows || [] };
}

function toObjects(t: { cols: string[]; rows: any[][] }): Record<string, any>[] {
  return t.rows.map((r) => {
    const o: Record<string, any> = {};
    t.cols.forEach((c, i) => { o[c] = r[i]; });
    return o;
  });
}

export async function queryObservabilitySummary(opts: { hours?: number } = {}): Promise<ObservabilitySummary> {
  const ws = await getWorkspaceInfo();
  const appiId = ws?.applicationInsights;
  if (!appiId) {
    throw new NotDeployedError('Application Insights',
      'The Foundry hub has no applicationInsights resource bound. Bind one in the hub workspace properties to populate the Monitoring dashboard.');
  }
  const hours = Math.max(1, Math.min(24 * 30, opts.hours || 24));
  // Bucket size scales with the window so the time-series stays readable.
  const binMin = hours <= 6 ? 15 : hours <= 24 ? 60 : hours <= 24 * 7 ? 360 : 1440;

  // 1) Header KPIs: request/dependency/failure counts + GenAI token sums + latency percentiles.
  const totalsQ =
    `let win = ${hours}h; ` +
    `let reqs = requests | where timestamp > ago(win); ` +
    `let deps = dependencies | where timestamp > ago(win); ` +
    `let tok = deps | extend inT = toint(customDimensions['gen_ai.usage.input_tokens']), ` +
    `outT = toint(customDimensions['gen_ai.usage.output_tokens']), ` +
    `inT2 = toint(customDimensions['gen_ai.usage.prompt_tokens']), ` +
    `outT2 = toint(customDimensions['gen_ai.usage.completion_tokens']); ` +
    `print ` +
    `requests = toscalar(reqs | count), ` +
    `dependencies = toscalar(deps | count), ` +
    `failures = toscalar(union (reqs | where success == false), (deps | where success == false) | count), ` +
    `inputTokens = toscalar(tok | summarize sum(coalesce(inT, inT2, 0))), ` +
    `outputTokens = toscalar(tok | summarize sum(coalesce(outT, outT2, 0))), ` +
    `p50Ms = toscalar(union reqs, deps | summarize percentile(duration, 50)), ` +
    `p95Ms = toscalar(union reqs, deps | summarize percentile(duration, 95))`;

  // 2) Requests + failures over time.
  const reqTimeQ =
    `requests | where timestamp > ago(${hours}h) ` +
    `| summarize count=count(), failed=countif(success == false) by bin(timestamp, ${binMin}m) ` +
    `| order by timestamp asc`;

  // 3) Token consumption over time (dependencies carry GenAI usage dimensions).
  const tokTimeQ =
    `dependencies | where timestamp > ago(${hours}h) ` +
    `| extend inT = toint(coalesce(toint(customDimensions['gen_ai.usage.input_tokens']), toint(customDimensions['gen_ai.usage.prompt_tokens']), 0)), ` +
    `outT = toint(coalesce(toint(customDimensions['gen_ai.usage.output_tokens']), toint(customDimensions['gen_ai.usage.completion_tokens']), 0)) ` +
    `| summarize input=sum(inT), output=sum(outT) by bin(timestamp, ${binMin}m) ` +
    `| order by timestamp asc`;

  // 4) Per-operation latency p95 + counts.
  const byOpQ =
    `union (requests | extend op=operation_Name), (dependencies | extend op=name) ` +
    `| where timestamp > ago(${hours}h) and isnotempty(op) ` +
    `| summarize count=count(), p95=percentile(duration, 95), failed=countif(success == false) by op ` +
    `| top 12 by count desc`;

  // Four INDEPENDENT App Insights KQL queries. Each armFetch is already bound by
  // fetchWithTimeout (DEFAULT_SERVER_FETCH_TIMEOUT_MS), so a hung query can't
  // block forever — but `Promise.all` used to be all-or-nothing: one slow /
  // throttled / failed query rejected the whole call and 502'd the entire
  // Monitoring dashboard. `allSettled` degrades each section independently so
  // the dashboard renders what succeeded and honestly flags what didn't.
  const [totalsR, reqR, tokR, byOpR] = await Promise.allSettled([
    appiQuery(appiId, totalsQ),
    appiQuery(appiId, reqTimeQ),
    appiQuery(appiId, tokTimeQ),
    appiQuery(appiId, byOpQ),
  ]);

  // If EVERY section failed (e.g. a 403 auth gate or App Insights fully
  // unreachable), re-throw so the route's honest gate / error handling runs
  // (a FoundryError keeps its 401/403/5xx status) rather than returning an
  // empty "ok" dashboard. A partial failure still degrades gracefully below.
  const results = [totalsR, reqR, tokR, byOpR];
  if (results.every((r) => r.status === 'rejected')) {
    throw (results.find((r): r is PromiseRejectedResult => r.status === 'rejected') as PromiseRejectedResult).reason;
  }

  return assembleObservabilitySummary(hours, {
    totals: totalsR,
    requestsOverTime: reqR,
    tokensOverTime: tokR,
    byOperation: byOpR,
  });
}

// ---------------- AI Search ----------------

function searchService(): string {
  const s = process.env.LOOM_AI_SEARCH_SERVICE;
  if (!s) throw new NotDeployedError('Azure AI Search',
    "Set LOOM_AI_SEARCH_SERVICE to the bare service name (e.g. search-loom-abc123). " +
    "Grant the Console UAMI 'Search Index Data Contributor' " +
    "(8ebe5a00-799e-43f5-93ac-243d3dce84a7) on the search service. " +
    'See platform/fiab/bicep/modules/admin-plane/ai-search.bicep.');
  return s;
}

async function searchToken(): Promise<string> {
  const t = await credential.getToken(searchAadScope());
  if (!t?.token) throw new Error('Failed to acquire token for AI Search');
  return t.token;
}

const SEARCH_API = '2024-07-01';

export interface SearchIndexSummary {
  name: string;
  fields?: { name: string; type: string; key?: boolean; searchable?: boolean }[];
  defaultScoringProfile?: string;
}

export async function listIndexes(): Promise<SearchIndexSummary[]> {
  const svc = searchService();
  const tok = await searchToken();
  const res = await armCountedFetch(`${searchEndpointBase(svc)}/indexes?api-version=${SEARCH_API}&$select=name,fields`, {
    headers: { authorization: `Bearer ${tok}` },
  });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Search list indexes failed: ${t.slice(0, 240)}`);
  }
  const j: any = await res.json();
  return (j.value || []).map((x: any) => ({
    name: x.name,
    fields: x.fields,
    defaultScoringProfile: x.defaultScoringProfile,
  }));
}

export async function getIndex(name: string): Promise<any | null> {
  const svc = searchService();
  const tok = await searchToken();
  const res = await armCountedFetch(`${searchEndpointBase(svc)}/indexes/${encodeURIComponent(name)}?api-version=${SEARCH_API}`, {
    headers: { authorization: `Bearer ${tok}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Search get index failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

export async function upsertIndex(name: string, definition: any): Promise<any> {
  const svc = searchService();
  const tok = await searchToken();
  // Sanitize: API 2024-07-01 rejects 'description' on ScoringProfile (it's
  // valid only on the top-level Index, not on scoring profiles). App bundles
  // keep description in their source for documentation, so we strip it here
  // at the API boundary instead of mutating the bundle definition.
  const cleaned = { ...definition, name };
  if (Array.isArray(cleaned.scoringProfiles)) {
    cleaned.scoringProfiles = cleaned.scoringProfiles.map((p: any) => {
      const { description: _description, ...rest } = p || {};
      return rest;
    });
  }
  const res = await armCountedFetch(`${searchEndpointBase(svc)}/indexes/${encodeURIComponent(name)}?api-version=${SEARCH_API}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify(cleaned),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Search upsert index failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

export async function searchIndex(name: string, query: string, top = 25): Promise<any> {
  const svc = searchService();
  const tok = await searchToken();
  const res = await armCountedFetch(`${searchEndpointBase(svc)}/indexes/${encodeURIComponent(name)}/docs/search?api-version=${SEARCH_API}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ search: query, top }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Search query failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

export async function listDocuments(name: string, top = 25): Promise<any> {
  return searchIndex(name, '*', top);
}

/**
 * Upload (mergeOrUpload) documents into an index via the data-plane
 * `/docs/index` endpoint. Each doc gets `@search.action = mergeOrUpload`
 * unless it already carries one.
 */
export async function uploadDocuments(name: string, docs: any[]): Promise<{ uploaded: number; results: any[] }> {
  const svc = searchService();
  const tok = await searchToken();
  const value = docs.map((d) => ({ '@search.action': 'mergeOrUpload', ...d }));
  const res = await armCountedFetch(`${searchEndpointBase(svc)}/indexes/${encodeURIComponent(name)}/docs/index?api-version=${SEARCH_API}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ value }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Search upload documents failed: ${t.slice(0, 240)}`);
  }
  const j: any = await res.json();
  const results = j?.value || [];
  const uploaded = results.filter((r: any) => r?.status).length;
  return { uploaded, results };
}

/**
 * Delete documents by key from an index via the data-plane `/docs/index`
 * endpoint (`@search.action = delete`). Batched at 1000/call (AI Search's cap);
 * used by the WS-2.2 Delta→vector incremental sync to remove rows that no longer
 * exist in the source Delta table. Returns the number of delete actions accepted.
 */
export async function deleteDocuments(name: string, keys: string[], keyField = 'id'): Promise<{ deleted: number; results: any[] }> {
  if (!keys.length) return { deleted: 0, results: [] };
  const svc = searchService();
  const tok = await searchToken();
  let deleted = 0;
  const results: any[] = [];
  const BATCH = 1000;
  for (let i = 0; i < keys.length; i += BATCH) {
    const batch = keys.slice(i, i + BATCH);
    const value = batch.map((k) => ({ '@search.action': 'delete', [keyField]: k }));
    const res = await armCountedFetch(`${searchEndpointBase(svc)}/indexes/${encodeURIComponent(name)}/docs/index?api-version=${SEARCH_API}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ value }),
    });
    if (!res.ok) {
      const t = await res.text();
      throw new FoundryError(res.status, t, `Search delete documents failed: ${t.slice(0, 240)}`);
    }
    const j: any = await res.json();
    const rs = j?.value || [];
    results.push(...rs);
    deleted += rs.filter((r: any) => r?.status).length;
  }
  return { deleted, results };
}

/**
 * Vector (k-NN) search against a vector field. `vector` is the query embedding,
 * `field` the vector field name, `k` the neighbor count. When `text` is supplied
 * it runs a hybrid (text + vector) query; `top` widens the candidate set for an
 * in-process reranker; `semanticConfiguration` opts into the AI Search L2 reranker.
 */
export async function vectorSearch(name: string, opts: {
  vector: number[]; field: string; k?: number; text?: string; select?: string;
  /** Retrieve this many candidates (defaults to k). Set larger than k when an
   *  in-process reranker (WS-2.2) will re-order + trim to k. */
  top?: number;
  /** When set, run AI Search's L2 semantic reranker (queryType=semantic) over
   *  the hybrid candidate set — the index must carry this semantic config. The
   *  results then include `@search.rerankerScore`. Needs `text` for the L2 stage. */
  semanticConfiguration?: string;
}): Promise<any> {
  const svc = searchService();
  const tok = await searchToken();
  const k = opts.k || 5;
  const top = Math.max(opts.top || k, k);
  const body: any = {
    vectorQueries: [{ kind: 'vector', vector: opts.vector, fields: opts.field, k: top }],
    top,
  };
  if (opts.text) body.search = opts.text;
  if (opts.select) body.select = opts.select;
  // Native L2 semantic reranker (hybrid retrieval → cross-encoder rerank). Only
  // meaningful with a text query; guard so a vector-only call never 400s.
  if (opts.semanticConfiguration && opts.text) {
    body.queryType = 'semantic';
    body.semanticConfiguration = opts.semanticConfiguration;
  }
  const res = await armCountedFetch(`${searchEndpointBase(svc)}/indexes/${encodeURIComponent(name)}/docs/search?api-version=${SEARCH_API}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Vector search failed: ${t.slice(0, 240)}`);
  }
  return await res.json();
}

/**
 * Build a vector index definition (AI Search 2024-07-01) from a simple
 * spec: a key field, a content field, and a single vector field with the
 * given dimensions + metric. Used by the vector-store editor's Create.
 */
export const LOOM_SEMANTIC_CONFIG = 'loom-semantic';

export function buildVectorIndexDefinition(opts: {
  indexName: string; dim: number; metric: 'cosine' | 'euclidean' | 'dotProduct';
  vectorField?: string; contentField?: string; algorithm?: 'hnsw' | 'exhaustiveKnn';
}): any {
  const vectorField = opts.vectorField || 'embedding';
  const contentField = opts.contentField || 'content';
  const profileName = 'loom-vec-profile';
  // Vector search algorithm: HNSW (approximate, fast — the default) or
  // exhaustiveKnn (brute-force, exact — best for small corpora / recall checks).
  const algoKind = opts.algorithm === 'exhaustiveKnn' ? 'exhaustiveKnn' : 'hnsw';
  const algoName = `loom-${algoKind}`;
  const algorithm = algoKind === 'exhaustiveKnn'
    ? { name: algoName, kind: 'exhaustiveKnn', exhaustiveKnnParameters: { metric: opts.metric } }
    : { name: algoName, kind: 'hnsw', hnswParameters: { metric: opts.metric, m: 4, efConstruction: 400, efSearch: 500 } };
  return {
    name: opts.indexName,
    fields: [
      { name: 'id', type: 'Edm.String', key: true, filterable: true },
      { name: contentField, type: 'Edm.String', searchable: true, retrievable: true },
      {
        name: vectorField, type: 'Collection(Edm.Single)', searchable: true, retrievable: true,
        dimensions: opts.dim, vectorSearchProfile: profileName,
      },
    ],
    vectorSearch: {
      algorithms: [algorithm],
      profiles: [{ name: profileName, algorithm: algoName }],
    },
    // Semantic configuration for the L2 reranker (hybrid retrieval → cross-encoder
    // rerank). Query-time semantic ranking needs a Basic+ service with the feature
    // enabled; defining the config here is tier-safe and lets the WS-2.2 hybrid+
    // rerank query opt into `queryType=semantic`. When the service lacks the
    // semantic ranker the query falls back to the portable in-process reranker.
    semantic: {
      configurations: [{
        name: LOOM_SEMANTIC_CONFIG,
        prioritizedFields: { prioritizedContentFields: [{ fieldName: contentField }] },
      }],
    },
  };
}

// ---------------- Compute (extended) ----------------

export async function getCompute(name: string): Promise<FoundryCompute | null> {
  const res = await armFetch(`${amlWorkspaceBase()}/computes/${encodeURIComponent(name)}`, { apiVersion: ML_API });
  const j = await readJson<any>(res);
  return j ? shapeCompute(j) : null;
}

export async function createCompute(name: string, body: {
  computeType: 'AmlCompute' | 'ComputeInstance';
  vmSize: string;
  minNodeCount?: number;
  maxNodeCount?: number;
}): Promise<FoundryCompute> {
  const location = await amlWorkspaceLocation();
  const propsInner: any = body.computeType === 'AmlCompute'
    ? {
        vmSize: body.vmSize,
        vmPriority: 'Dedicated',
        scaleSettings: {
          minNodeCount: body.minNodeCount ?? 0,
          maxNodeCount: body.maxNodeCount ?? 1,
          nodeIdleTimeBeforeScaleDown: 'PT15M',
        },
      }
    : { vmSize: body.vmSize };
  const armBody = {
    location,
    properties: {
      computeType: body.computeType,
      properties: propsInner,
    },
  };
  const res = await armFetch(`${amlWorkspaceBase()}/computes/${encodeURIComponent(name)}`, {
    apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody),
  });
  // Compute provisioning is async — ARM returns 200/201 with a body, or 202.
  if (res.status === 202) {
    return { id: '', name, computeType: body.computeType, provisioningState: 'Creating' };
  }
  // Strict: a 404 (workspace/parent not found) THROWS — no faked `{}` success.
  const j = await readJsonOrThrow<any>(res);
  return shapeCompute(j);
}

/**
 * Update an AmlCompute compute target's vmSize + scaleSettings. ARM only
 * permits scaleSettings (min/max nodes + idle time) and vmSize via PATCH;
 * ComputeInstance does not support PATCH (must be deleted + recreated).
 */
export async function updateAmlComputeScale(name: string, body: {
  vmSize?: string;
  minNodeCount?: number;
  maxNodeCount?: number;
  nodeIdleTimeBeforeScaleDown?: string; // ISO 8601, e.g. "PT15M"
}): Promise<FoundryCompute> {
  const existing = await getCompute(name);
  if (!existing) throw new FoundryError(404, null, `Compute ${name} not found`);
  const props: any = {
    computeType: 'AmlCompute',
    properties: {
      vmSize: body.vmSize ?? (existing as any).vmSize,
      vmPriority: 'Dedicated',
      scaleSettings: {
        minNodeCount: body.minNodeCount ?? 0,
        maxNodeCount: body.maxNodeCount ?? 1,
        nodeIdleTimeBeforeScaleDown: body.nodeIdleTimeBeforeScaleDown ?? 'PT15M',
      },
    },
  };
  const ws = await amlWorkspaceLocation();
  const armBody = {
    location: ws,
    properties: props,
  };
  const res = await armFetch(`${amlWorkspaceBase()}/computes/${encodeURIComponent(name)}`, {
    apiVersion: ML_API, method: 'PATCH', body: JSON.stringify(armBody),
  });
  if (!res.ok && res.status !== 202) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `updateAmlComputeScale failed: ${t.slice(0, 240)}`);
  }
  if (res.status === 202) {
    return { ...(existing as any), provisioningState: 'Updating' };
  }
  const j = await readJsonOrThrow<any>(res);
  return shapeCompute(j);
}

export async function startCompute(name: string): Promise<void> {
  const res = await armFetch(`${amlWorkspaceBase()}/computes/${encodeURIComponent(name)}/start`, { apiVersion: ML_API, method: 'POST' });
  if (!res.ok && res.status !== 202 && res.status !== 204) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Compute start failed: ${t.slice(0, 240)}`);
  }
}

export async function stopCompute(name: string): Promise<void> {
  const res = await armFetch(`${amlWorkspaceBase()}/computes/${encodeURIComponent(name)}/stop`, { apiVersion: ML_API, method: 'POST' });
  if (!res.ok && res.status !== 202 && res.status !== 204) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Compute stop failed: ${t.slice(0, 240)}`);
  }
}

export async function deleteCompute(name: string): Promise<void> {
  const res = await armFetch(`${amlWorkspaceBase()}/computes/${encodeURIComponent(name)}`, { apiVersion: ML_API, method: 'DELETE' });
  if (!res.ok && res.status !== 202 && res.status !== 204 && res.status !== 404) {
    const t = await res.text();
    throw new FoundryError(res.status, t, `Compute delete failed: ${t.slice(0, 240)}`);
  }
}

// ---------------- Datasets / Data assets ----------------
//
// Data assets live under a workspace (hub OR project). Each named asset has
// many versions. We list containers then attach latestVersion.

export interface DataAsset {
  id: string;
  name: string;
  description?: string;
  tags?: Record<string, string>;
  latestVersion?: string;
  dataType?: string;          // UriFile | UriFolder | MLTable
  dataUri?: string;
  createdAt?: string;
}

function shapeDataAsset(raw: any): DataAsset {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    description: p.description,
    tags: p.tags,
    latestVersion: p.latestVersion,
    dataType: p.dataType,
    dataUri: p.dataUri,
    createdAt: raw?.systemData?.createdAt,
  };
}

export function workspaceArmBase(workspaceName?: string): string {
  const ws = workspaceName || hubName();
  return `/subscriptions/${sub()}/resourceGroups/${rg()}/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(ws)}`;
}

export async function listDataAssets(workspaceName?: string): Promise<DataAsset[]> {
  const path = `${workspaceArmBase(workspaceName)}/data`;
  const res = await armFetch(path, { apiVersion: ML_API });
  const j = await readJson<{ value?: any[] }>(res);
  return (j?.value || []).map(shapeDataAsset);
}

export async function getDataAsset(name: string, workspaceName?: string): Promise<{ container: DataAsset | null; versions: any[] }> {
  const base = `${workspaceArmBase(workspaceName)}/data/${encodeURIComponent(name)}`;
  const res = await armFetch(base, { apiVersion: ML_API });
  const cj = await readJson<any>(res);
  if (!cj) return { container: null, versions: [] };
  const vres = await armFetch(`${base}/versions`, { apiVersion: ML_API });
  const vj = await readJson<{ value?: any[] }>(vres);
  return {
    container: shapeDataAsset(cj),
    versions: (vj?.value || []).map((v: any) => ({
      name: v.name,
      version: v.properties?.dataVersion || v.name,
      dataType: v.properties?.dataType,
      dataUri: v.properties?.dataUri,
      description: v.properties?.description,
      createdAt: v.systemData?.createdAt,
    })),
  };
}

/** Producers + consumers of a data asset, derived from real AML jobs that
 *  reference it (inputs = consumers, outputs = producers). No mock data. */
export async function getDataAssetLineage(name: string, workspaceName?: string): Promise<{ producers: any[]; consumers: any[]; jobsScanned: number }> {
  const res = await armFetch(`${workspaceArmBase(workspaceName)}/jobs`, { apiVersion: ML_API });
  const j = await readJson<{ value?: any[] }>(res);
  const jobs = j?.value || [];
  const producers: any[] = []; const consumers: any[] = [];
  // Match the asset name only as a delimited path/ref SEGMENT — a full azureml
  // ref (azureml:<name>:<ver>), an ARM data path (.../data/<name>/versions/1),
  // or a host/path token — never a loose substring (so "data" won't false-match
  // "metadata", "sales" won't match "wholesale").
  const target = name.toLowerCase();
  const matches = (o: any) =>
    o && typeof o.uri === 'string' && o.uri.toLowerCase().split(/[/:]+/).includes(target);
  for (const job of jobs) {
    const p = job?.properties || {};
    const row = { name: job?.name, displayName: p.displayName, status: p.status, jobType: p.jobType };
    if (Object.values(p.inputs || {}).some(matches)) consumers.push(row);
    if (Object.values(p.outputs || {}).some(matches)) producers.push(row);
  }
  return { producers, consumers, jobsScanned: jobs.length };
}

export async function createDataAsset(name: string, body: {
  dataType: 'uri_file' | 'uri_folder' | 'mltable';
  dataUri: string;
  version?: string;
  description?: string;
  workspaceName?: string;
}): Promise<any> {
  const ver = body.version || '1';
  const path = `${workspaceArmBase(body.workspaceName)}/data/${encodeURIComponent(name)}/versions/${encodeURIComponent(ver)}`;
  const armBody = {
    properties: {
      dataType: body.dataType,
      dataUri: body.dataUri,
      description: body.description || '',
    },
  };
  const res = await armFetch(path, { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) });
  const j = await readJsonOrThrow<any>(res);
  return j;
}

// =====================================================================
// ML model lifecycle — register a model version + serve it from a
// managed online endpoint. All real ARM PUTs against the hub workspace.
// =====================================================================

/**
 * Register a new model version under the hub workspace's model registry.
 * `modelUri` points at the model artifact (azureml:// or a run output path).
 */
export async function registerModelVersion(name: string, body: {
  version?: string;
  modelUri: string;
  modelType?: string;       // custom_model | mlflow_model | triton_model
  description?: string;
  workspaceName?: string;
}): Promise<FoundryModelVersion> {
  const ver = body.version || String(Date.now());
  const path = `${workspaceArmBase(body.workspaceName)}/models/${encodeURIComponent(name)}/versions/${encodeURIComponent(ver)}`;
  const armBody = {
    properties: {
      modelUri: body.modelUri,
      modelType: body.modelType || 'custom_model',
      description: body.description || '',
    },
  };
  const res = await armFetch(path, { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) });
  const j = await readJsonOrThrow<any>(res);
  return shapeModelVersion(j);
}

/**
 * Resolve a workspace's location for endpoint/deployment ARM bodies. For the
 * hub we already have getWorkspaceInfo(); for a named bound workspace we read
 * its ARM resource. Falls back to the env region.
 */
async function workspaceLocation(workspaceName?: string): Promise<string> {
  const fallback = process.env.LOOM_FOUNDRY_REGION || 'eastus2';
  if (!workspaceName) {
    const ws = await getWorkspaceInfo();
    return ws?.location || fallback;
  }
  try {
    const res = await armFetch(workspaceArmBase(workspaceName), { apiVersion: ML_API });
    const j = await readJson<any>(res);
    return j?.location || fallback;
  } catch {
    return fallback;
  }
}

/** Create (or upsert) a managed online endpoint on the bound (or hub) workspace. */
export async function createOnlineEndpoint(name: string, opts: { authMode?: 'Key' | 'AMLToken'; workspaceName?: string } = {}): Promise<FoundryEndpoint> {
  const location = await workspaceLocation(opts.workspaceName);
  const armBody = {
    location,
    identity: { type: 'SystemAssigned' },
    properties: { authMode: opts.authMode || 'Key' },
  };
  const path = `${workspaceArmBase(opts.workspaceName)}/onlineEndpoints/${encodeURIComponent(name)}`;
  const res = await armFetch(path, { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) });
  if (res.status === 202) return { id: '', name, authMode: opts.authMode || 'Key', provisioningState: 'Creating' };
  const j = await readJsonOrThrow<any>(res);
  return shapeEndpoint(j);
}

/**
 * Create a deployment under an online endpoint that serves `modelId`
 * (full ARM id of the model version, or azureml:<name>:<version>).
 */
export async function createOnlineDeployment(endpointName: string, deploymentName: string, body: {
  modelId: string;
  instanceType?: string;
  instanceCount?: number;
  workspaceName?: string;
}): Promise<FoundryDeployment> {
  const location = await workspaceLocation(body.workspaceName);
  const armBody = {
    location,
    sku: { name: 'Default', capacity: body.instanceCount ?? 1 },
    properties: {
      endpointComputeType: 'Managed',
      model: body.modelId,
      instanceType: body.instanceType || 'Standard_DS3_v2',
    },
  };
  const res = await armFetch(
    `${workspaceArmBase(body.workspaceName)}/onlineEndpoints/${encodeURIComponent(endpointName)}/deployments/${encodeURIComponent(deploymentName)}`,
    { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) },
  );
  if (res.status === 202) return { id: '', name: deploymentName, endpointName, model: body.modelId, instanceType: body.instanceType, provisioningState: 'Creating' };
  const j = await readJsonOrThrow<any>(res);
  return shapeDeployment(j, endpointName);
}

/**
 * Submit a command job (real-time training/inference run) to the hub.
 * Minimal viable command-job payload — enough to genuinely create a run.
 */
export async function submitCommandJob(body: {
  displayName?: string;
  experimentName?: string;
  command: string;
  environmentId: string;       // azureml://… or azureml:<name>:<version>
  computeId?: string;          // azureml:<compute-name>
  codeId?: string;             // optional code asset
}): Promise<FoundryJob> {
  const name = `job-${Date.now().toString(36)}-${crypto.randomUUID()}`;
  const path = `${workspaceArmBase()}/jobs/${encodeURIComponent(name)}`;
  const armBody = {
    properties: {
      jobType: 'Command',
      displayName: body.displayName || name,
      experimentName: body.experimentName || 'loom-runs',
      command: body.command,
      environmentId: body.environmentId,
      ...(body.computeId ? { computeId: body.computeId } : {}),
      ...(body.codeId ? { codeId: body.codeId } : {}),
    },
  };
  const res = await armFetch(path, { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) });
  const j = await readJsonOrThrow<any>(res);
  return shapeJob(j);
}

// =====================================================================
// AML Job Schedules — notebook scheduling (recurrence only, no raw cron).
//
// Real ARM control plane:
//   Microsoft.MachineLearningServices/workspaces/schedules (api 2024-10-01, GA).
//   PUT    .../schedules/{name}      → create / update (enable is a re-PUT)
//   GET    .../schedules             → list (paged value/nextLink)
//   GET    .../schedules/{name}      → read one
//
// Trigger is RecurrenceTrigger (frequency Minute|Hour|Day|Week|Month + integer
// interval) — the dropdown wizard never exposes a cron expression. The action
// is a CreateJob action wrapping a Command job that runs the notebook on the
// schedule. ARM-only, so armBase() covers Commercial + GCC-High/IL5 unchanged.
//
// Grounded in Microsoft Learn:
//   https://learn.microsoft.com/azure/templates/microsoft.machinelearningservices/2024-10-01/workspaces/schedules
//   https://learn.microsoft.com/azure/machine-learning/how-to-schedule-pipeline-job
// =====================================================================

export type AmlFrequency = 'Minute' | 'Hour' | 'Day' | 'Week' | 'Month';

/** Curated AzureML registry environment the scheduled Command job runs in when
 *  the caller doesn't pin one. Overridable via env so a deployment can point at
 *  its own environment. */
const DEFAULT_SCHEDULE_ENVIRONMENT =
  process.env.LOOM_AML_SCHEDULE_ENVIRONMENT ||
  'azureml://registries/azureml/environments/sklearn-1.5/labels/latest';

export interface AmlScheduleConfig {
  subscriptionId: string;
  resourceGroup: string;
  workspace: string;
}

/** Raised when the AML workspace needed for scheduling isn't configured. The
 *  route surfaces `hint` in a Fluent MessageBar; the wizard still renders. */
export class AmlScheduleNotConfiguredError extends Error {
  hint: string;
  missing: string[];
  constructor(missing: string[]) {
    super('Azure ML job scheduling is not configured in this deployment');
    this.name = 'AmlScheduleNotConfiguredError';
    this.missing = missing;
    this.hint =
      `Set ${missing.join(' + ')} to a deployed Azure Machine Learning workspace, ` +
      `then grant the Console UAMI the AzureML Data Scientist role on it. ` +
      `LOOM_AML_WORKSPACE / LOOM_AML_RG fall back to LOOM_FOUNDRY_NAME / LOOM_FOUNDRY_RG.`;
  }
}

/**
 * Resolve the AML workspace used for notebook schedules. Workspace + RG honor
 * the task's dedicated vars first, then fall back to the Foundry hub env so an
 * already-configured Loom keeps working without new vars. No silent default for
 * the workspace name — an unset workspace is an honest gate, not a guess.
 */
export function amlScheduleConfig(): AmlScheduleConfig {
  const missing: string[] = [];
  const subscriptionId = process.env.LOOM_FOUNDRY_SUB || process.env.LOOM_SUBSCRIPTION_ID;
  if (!subscriptionId) missing.push('LOOM_SUBSCRIPTION_ID');
  const workspace = process.env.LOOM_AML_WORKSPACE || process.env.LOOM_FOUNDRY_NAME;
  if (!workspace) missing.push('LOOM_AML_WORKSPACE');
  if (missing.length) throw new AmlScheduleNotConfiguredError(missing);
  const resourceGroup =
    process.env.LOOM_AML_RG || process.env.LOOM_FOUNDRY_RG || 'rg-csa-loom-admin-eastus2';
  return { subscriptionId: subscriptionId!, resourceGroup, workspace: workspace! };
}

/** True when scheduling can be reached (env is set). Lets routes branch without try/catch. */
export function isAmlScheduleConfigured(): boolean {
  try { amlScheduleConfig(); return true; } catch { return false; }
}

function amlScheduleArmBase(cfg: AmlScheduleConfig): string {
  return `/subscriptions/${cfg.subscriptionId}/resourceGroups/${cfg.resourceGroup}` +
    `/providers/Microsoft.MachineLearningServices/workspaces/${encodeURIComponent(cfg.workspace)}/schedules`;
}

/**
 * The ARM-safe schedule-name prefix for a notebook item. Schedule resource
 * names allow `[A-Za-z0-9_-]`; we sanitise the Cosmos item id and key every
 * schedule by this prefix so listing for one notebook is a simple filter.
 */
export function notebookSchedulePrefix(notebookId: string): string {
  const safe = String(notebookId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'nb';
  return `loom-nb-${safe}-`;
}

export interface AmlSchedule {
  name: string;
  displayName?: string;
  isEnabled: boolean;
  provisioningState?: string;
  triggerType?: string;
  frequency?: string;
  interval?: number;
  startTime?: string;
  timeZone?: string;
  createdAt?: string;
  jobType?: string;
  actionType?: string;
}

function shapeSchedule(raw: any): AmlSchedule {
  const p = raw?.properties || {};
  const trig = p.trigger || {};
  const action = p.action || {};
  const jobDef = action.jobDefinition || {};
  return {
    name: raw?.name,
    displayName: p.displayName,
    isEnabled: p.isEnabled !== false,
    provisioningState: p.provisioningState,
    triggerType: trig.triggerType,
    frequency: trig.frequency,
    interval: typeof trig.interval === 'number' ? trig.interval : undefined,
    startTime: trig.startTime,
    timeZone: trig.timeZone,
    createdAt: raw?.systemData?.createdAt,
    jobType: jobDef.jobType,
    actionType: action.actionType,
  };
}

/** GET .../schedules → all schedules whose name starts with `prefix` (paged). */
export async function listNotebookSchedules(prefix: string): Promise<AmlSchedule[]> {
  const cfg = amlScheduleConfig();
  const base = amlScheduleArmBase(cfg);
  const all = await armPagedList(base, 'listNotebookSchedules'); // bounded (#2557)
  return all.map(shapeSchedule).filter((s) => !prefix || (s.name || '').startsWith(prefix));
}

/** GET .../schedules/{name} → one schedule (null on 404). */
export async function getSchedule(name: string): Promise<AmlSchedule | null> {
  const cfg = amlScheduleConfig();
  const res = await armFetch(`${amlScheduleArmBase(cfg)}/${encodeURIComponent(name)}`, { apiVersion: ML_API });
  const j = await readJson<any>(res);
  return j ? shapeSchedule(j) : null;
}

/**
 * PUT .../schedules/{name} → create (or update) a recurrence schedule that runs
 * the notebook as a Command job. `computeId` is optional — when omitted the
 * Command job runs on AML serverless compute.
 */
export async function createNotebookSchedule(name: string, body: {
  displayName: string;
  frequency: AmlFrequency;
  interval: number;
  startTime?: string;        // ISO-8601 UTC
  timeZone?: string;
  isEnabled?: boolean;
  command?: string;
  environmentId?: string;
  computeId?: string;
  experimentName?: string;
}): Promise<AmlSchedule> {
  const cfg = amlScheduleConfig();
  const trigger: Record<string, unknown> = {
    triggerType: 'Recurrence',
    frequency: body.frequency,
    interval: Math.max(1, Math.floor(body.interval || 1)),
    timeZone: body.timeZone || 'UTC',
    ...(body.startTime ? { startTime: body.startTime } : {}),
  };
  const jobDefinition: Record<string, unknown> = {
    jobType: 'Command',
    displayName: body.displayName || name,
    experimentName: body.experimentName || 'loom-notebook-schedules',
    command: body.command || 'echo loom-scheduled-notebook-run',
    environmentId: body.environmentId || DEFAULT_SCHEDULE_ENVIRONMENT,
    ...(body.computeId ? { computeId: body.computeId } : {}),
  };
  const armBody = {
    properties: {
      displayName: body.displayName || name,
      isEnabled: body.isEnabled !== false,
      trigger,
      action: { actionType: 'CreateJob', jobDefinition },
    },
  };
  const res = await armFetch(`${amlScheduleArmBase(cfg)}/${encodeURIComponent(name)}`,
    { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) });
  const j = await readJsonOrThrow<any>(res);
  if (!j) throw new FoundryError(res.status, null, 'Schedule create returned no body');
  return shapeSchedule(j);
}

/**
 * Toggle a schedule's enabled state. AML has no PATCH for schedules in GA, so
 * we GET the existing resource, flip `isEnabled`, and re-PUT the (read-only
 * fields stripped) properties.
 */
export async function setScheduleEnabled(name: string, isEnabled: boolean): Promise<AmlSchedule> {
  const cfg = amlScheduleConfig();
  const path = `${amlScheduleArmBase(cfg)}/${encodeURIComponent(name)}`;
  const getRes = await armFetch(path, { apiVersion: ML_API });
  const existing = await readJson<any>(getRes);
  if (!existing) throw new FoundryError(404, null, `Schedule ${name} not found`);
  const props = existing.properties || {};
  // provisioningState is server-owned — drop it before the re-PUT.
  const { provisioningState: _ps, ...mutable } = props;
  const armBody = { properties: { ...mutable, isEnabled } };
  const putRes = await armFetch(path, { apiVersion: ML_API, method: 'PUT', body: JSON.stringify(armBody) });
  const j = await readJsonOrThrow<any>(putRes);
  return shapeSchedule(j || { ...existing, properties: { ...mutable, isEnabled } });
}

/**
 * DELETE .../schedules/{name} → permanently remove a notebook recurrence
 * schedule (R4-NB-1). Idempotent: a 404 (already gone) is treated as success so
 * a double-click or a stale list never surfaces a spurious error. Any other
 * >=400 throws a FoundryError the route maps to an honest status.
 */
export async function deleteNotebookSchedule(name: string): Promise<void> {
  const cfg = amlScheduleConfig();
  const res = await armFetch(`${amlScheduleArmBase(cfg)}/${encodeURIComponent(name)}`,
    { apiVersion: ML_API, method: 'DELETE' });
  if (res.status >= 400 && res.status !== 404) {
    throw new FoundryError(res.status, null, `Schedule delete failed (HTTP ${res.status})`);
  }
}
