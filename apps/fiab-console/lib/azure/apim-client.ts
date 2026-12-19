/**
 * Azure API Management (APIM) management-plane client.
 *
 * Targets the Loom Console UAMI via ChainedTokenCredential:
 *   1. ManagedIdentityCredential({ clientId: LOOM_UAMI_CLIENT_ID }) — production path
 *   2. DefaultAzureCredential — local dev / az login fallback
 *
 * Calls the ARM REST API for the APIM service:
 *   {ARM}/subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.ApiManagement/service/{name}/...
 *
 * Auth scope: the sovereign-cloud ARM `.default` scope (cloud-endpoints.armScope()).
 * UAMI role:  "API Management Service Contributor" at the APIM service scope
 *             (granted via scripts/csa-loom/grant-apim-rbac.sh).
 *
 * 404 returns `null` so callers can branch cleanly. All other non-2xx
 * responses throw an `ApimError` carrying the status + parsed body so the
 * BFF can surface APIM's own validation messages to the editor UI.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import {
  DefaultAzureCredential,
  ManagedIdentityCredential,
  ChainedTokenCredential,
} from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import { armBase, armScope, stripArmBase } from './cloud-endpoints';
import { trimEdges } from '@/lib/util/trim';
import { resolveSameOriginUrl } from '@/lib/util/same-origin-url';

const ARM_SCOPE = armScope();
const APIM_API = '2024-06-01-preview';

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

/**
 * Resolve the APIM subscription. Honors LOOM_APIM_SUB (a reused APIM service in
 * another subscription, set by the BYO wizard) and falls back to
 * LOOM_SUBSCRIPTION_ID (the deployment sub) when empty — so cross-sub reuse
 * targets the right ARM scope instead of silently 403/404-ing against the
 * deployment sub. Required: throws when neither is set.
 */
function apimSub(): string {
  const v = process.env.LOOM_APIM_SUB || process.env.LOOM_SUBSCRIPTION_ID;
  if (!v) throw new Error('Missing env var: LOOM_APIM_SUB or LOOM_SUBSCRIPTION_ID');
  return v;
}

/**
 * Per-request gateway override (API Gateway Plane, `?gateway=<id>`). Absent =
 * the deploy-default service named by env, exactly as before.
 */
const gatewayOverride = new AsyncLocalStorage<string>();

/** Run `fn` with every apim-client call targeting the APIM service `resourceId` (an ARM service id). */
export function withApimGateway<T>(resourceId: string | undefined, fn: () => Promise<T>): Promise<T> {
  return resourceId ? gatewayOverride.run(resourceId, fn) : fn();
}

/**
 * Plan engine create steps: every PUT inside `fn` carries `If-None-Match: *`, so a resource created by someone
 * else between the engine's read and its write answers 412 instead of being overwritten (W2a, ADR-002 decision 4).
 * Not verified live against APIM; the live receipt must show a 412 on a pre-created object.
 */
const createOnlyScope = new AsyncLocalStorage<boolean>();
export function withApimCreateOnly<T>(fn: () => Promise<T>): Promise<T> {
  return createOnlyScope.run(true, fn);
}

function apimBase(): string {
  const ov = gatewayOverride.getStore();
  if (ov) return `${armBase()}${ov}`;
  const sub = apimSub();
  const rg = process.env.LOOM_APIM_RG || 'rg-csa-loom-admin-eastus2';
  const name = process.env.LOOM_APIM_NAME || 'apim-csa-loom-eastus2';
  return `${armBase()}/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.ApiManagement/service/${name}`;
}

/**
 * Honest infra-gate: the APIM navigator/editor requires LOOM_SUBSCRIPTION_ID +
 * a target APIM service. Sub is hard-required (no default); RG + name fall back
 * to the deployment defaults but are surfaced here so the UI can name them.
 * Returns the precise missing env var, or null when configured. Mirrors
 * databricksConfigGate / synapseConfigGate so BFF routes can 503 cleanly.
 */
export function apimConfigGate(): { missing: string } | null {
  if (!process.env.LOOM_APIM_SUB && !process.env.LOOM_SUBSCRIPTION_ID) return { missing: 'LOOM_SUBSCRIPTION_ID' };
  // RG + name have deployment defaults; only flag when neither default nor
  // override resolves (defaults always resolve, so this is future-proofing for
  // deployments that null them out explicitly).
  if (process.env.LOOM_APIM_NAME === '') return { missing: 'LOOM_APIM_NAME' };
  if (process.env.LOOM_APIM_RG === '') return { missing: 'LOOM_APIM_RG' };
  return null;
}

/** The resolved APIM target, for surfacing in the UI. */
export function apimTarget(): { subscriptionId?: string; resourceGroup: string; name: string } {
  return {
    subscriptionId: process.env.LOOM_APIM_SUB || process.env.LOOM_SUBSCRIPTION_ID,
    resourceGroup: process.env.LOOM_APIM_RG || 'rg-csa-loom-admin-eastus2',
    name: process.env.LOOM_APIM_NAME || 'apim-csa-loom-eastus2',
  };
}

export class ApimError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message?: string) {
    super(message || `APIM call failed (${status})`);
    this.status = status;
    this.body = body;
  }
}

async function apimFetch(
  path: string,
  init: RequestInit & { query?: Record<string, string>; apiVersion?: string } = {},
): Promise<Response> {
  const token = await credential.getToken(ARM_SCOPE);
  if (!token?.token) throw new Error('Failed to acquire ARM token for APIM');
  const sep = path.includes('?') ? '&' : '?';
  const query = init.query
    ? '&' + new URLSearchParams(init.query).toString()
    : '';
  const url = `${apimBase()}${path}${sep}api-version=${init.apiVersion ?? APIM_API}${query}`;
  const { query: _q, apiVersion: _v, ...rest } = init;
  return armCountedFetch(url, {
    ...rest,
    headers: {
      ...(rest.headers || {}),
      ...(createOnlyScope.getStore() && String(rest.method).toUpperCase() === 'PUT' ? { 'If-None-Match': '*' } : {}),
      authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
    },
  });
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
      (typeof parsed === 'string' ? parsed : `APIM ${res.status}`);
    throw new ApimError(res.status, parsed, msg);
  }
  return (parsed as T) ?? ({} as T);
}

// ---------------- Service (top-level SKU + capacity) ----------------

export interface ApimServiceShape {
  id?: string;
  name?: string;
  location?: string;
  sku: { name: string; capacity: number };
  provisioningState?: string;
}

function shapeService(raw: any): ApimServiceShape {
  return {
    id: raw?.id,
    name: raw?.name,
    location: raw?.location,
    sku: {
      name: raw?.sku?.name || 'unknown',
      capacity: raw?.sku?.capacity ?? 1,
    },
    provisioningState: raw?.properties?.provisioningState,
  };
}

/**
 * GET the APIM service resource itself (not a child like /apis or /products).
 * We hit the parent path by calling the empty suffix.
 */
export async function getApimService(): Promise<ApimServiceShape | null> {
  const token = await credential.getToken(ARM_SCOPE);
  if (!token?.token) throw new Error('Failed to acquire ARM token for APIM');
  const url = `${apimBase()}?api-version=${APIM_API}`;
  const res = await armCountedFetch(url, {
    headers: {
      authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
    },
  });
  if (res.status === 404) return null;
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) { try { parsed = JSON.parse(text); } catch { parsed = text; } }
  if (!res.ok) {
    const msg = (parsed as any)?.error?.message || `APIM ${res.status}`;
    throw new ApimError(res.status, parsed, msg);
  }
  return shapeService(parsed);
}

/**
 * PATCH the APIM service SKU + capacity. Valid sku.name values:
 *   - Developer     (no SLA, no scale-out, lowest cost)
 *   - Basic         (capacity 1-2)
 *   - Standard      (capacity 1-4)
 *   - Premium       (capacity 1-10 per region, multi-region)
 *   - BasicV2 / StandardV2 (stv2 architecture)
 * Tier mirrors name for ARM compatibility.
 *
 * Scale operation is async (PATCH returns 202 + Azure-AsyncOperation
 * header); polling is the caller's responsibility.
 */
export async function updateApimSku(
  newSku: string,
  capacity = 1,
): Promise<ApimServiceShape> {
  const token = await credential.getToken(ARM_SCOPE);
  if (!token?.token) throw new Error('Failed to acquire ARM token for APIM');
  const url = `${apimBase()}?api-version=${APIM_API}`;
  const body = { sku: { name: newSku, capacity } };
  const res = await armCountedFetch(url, {
    method: 'PATCH',
    headers: {
      authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok && res.status !== 202) {
    const t = await res.text();
    throw new ApimError(res.status, t, `updateApimSku failed ${res.status}: ${t.slice(0, 200)}`);
  }
  if (res.status === 202) {
    return { sku: { name: newSku, capacity }, provisioningState: 'Updating' };
  }
  return shapeService(await res.json());
}

// ---------------- APIs ----------------

export interface ApimApiSummary {
  id: string;
  name: string;
  displayName: string;
  path: string;
  protocols: string[];
  serviceUrl?: string;
  subscriptionRequired?: boolean;
  type?: string;
}

export interface ApimApiBody {
  displayName: string;
  path: string;
  protocols?: string[];
  subscriptionRequired?: boolean;
  serviceUrl?: string;
  description?: string;
  format?: string;
  value?: string;
  apiType?: string;
}

function shapeApi(raw: any): ApimApiSummary {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    displayName: p.displayName,
    path: p.path,
    protocols: p.protocols || [],
    serviceUrl: p.serviceUrl,
    subscriptionRequired: p.subscriptionRequired,
    type: p.type || p.apiType,
  };
}

export async function listApis(): Promise<ApimApiSummary[]> {
  const res = await apimFetch(`/apis`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map(shapeApi);
}

export async function getApi(apiId: string): Promise<ApimApiSummary | null> {
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}`);
  const j = await readJson<any>(res);
  return j ? shapeApi(j) : null;
}

export async function upsertApi(
  apiId: string,
  body: ApimApiBody,
): Promise<ApimApiSummary> {
  const properties: any = {
    displayName: body.displayName,
    path: body.path,
    protocols: body.protocols && body.protocols.length ? body.protocols : ['https'],
    subscriptionRequired: body.subscriptionRequired ?? true,
  };
  if (body.serviceUrl) properties.serviceUrl = body.serviceUrl;
  if (body.description) properties.description = body.description;
  if (body.format) properties.format = body.format;
  if (body.value) properties.value = body.value;
  if (body.apiType) properties.apiType = body.apiType;
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'PUT apim api returned null');
  return shapeApi(j);
}

export async function deleteApi(apiId: string): Promise<void> {
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}`, {
    method: 'DELETE',
  });
  if (res.status === 404 || res.ok) return;
  await readJson<unknown>(res);
}

/**
 * Publish a GraphQL API to APIM the SCHEMA-FIRST way (the only correct way for
 * an inline SDL):
 *   1. PUT the API with `type:'graphql'` (synthetic GraphQL when no backend
 *      `serviceUrl`, pass-through when one is supplied).
 *   2. PUT the SDL to the API's `schemas/{id}` sub-resource with contentType
 *      `application/vnd.ms-azure-apim.graphql.schema`.
 *
 * This replaces the broken `format:'graphql-link'` import, whose `value` must
 * be an absolute URI APIM fetches (so an inline SDL is rejected with
 * ValidationError). Grounded in Microsoft Learn:
 *   https://learn.microsoft.com/azure/api-management/graphql-schema-resolve-api
 *   https://learn.microsoft.com/cli/azure/apim/api/schema  (schema-type)
 */
export async function publishGraphqlApi(
  apiId: string,
  body: {
    displayName: string;
    path: string;
    sdl: string;
    /** Optional backend GraphQL endpoint → pass-through; omitted → synthetic. */
    serviceUrl?: string;
    description?: string;
    subscriptionRequired?: boolean;
    protocols?: string[];
  },
): Promise<ApimApiSummary> {
  // 1) Create / update the GraphQL API itself.
  const properties: any = {
    displayName: body.displayName,
    path: body.path,
    // `type` is the API-kind discriminator; `apiType` is the legacy alias —
    // set both so every supported api-version accepts the GraphQL kind.
    type: 'graphql',
    apiType: 'graphql',
    protocols: body.protocols && body.protocols.length ? body.protocols : ['https'],
    subscriptionRequired: body.subscriptionRequired ?? true,
  };
  if (body.serviceUrl) properties.serviceUrl = body.serviceUrl;
  if (body.description) properties.description = body.description;
  const apiRes = await apimFetch(`/apis/${encodeURIComponent(apiId)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties }),
  });
  const apiJson = await readJson<any>(apiRes);
  if (!apiJson) throw new ApimError(404, null, 'PUT apim graphql api returned null');
  const api = shapeApi(apiJson);

  // 2) Upload the SDL to the GraphQL schema sub-resource.
  const schemaRes = await apimFetch(`/apis/${encodeURIComponent(apiId)}/schemas/graphql`, {
    method: 'PUT',
    body: JSON.stringify({
      properties: {
        contentType: 'application/vnd.ms-azure-apim.graphql.schema',
        document: { value: body.sdl },
      },
    }),
  });
  // PUT schema is 200/201 sync or 202 async (Location header). Any other
  // non-2xx throws APIM's own validation message.
  if (!schemaRes.ok && schemaRes.status !== 202) {
    await readJson<unknown>(schemaRes); // throws ApimError(status, body, msg)
  }
  return api;
}

/**
 * Import (create or replace) an API from an OpenAPI / Swagger definition —
 * the "Create from definition → OpenAPI" flow in the Azure portal's APIM blade.
 *
 * Does a real ARM PUT to
 *   .../service/{apim}/apis/{apiId}?api-version=2024-06-01-preview
 * with the standard APIM import body:
 *   { properties: { format, value, path, displayName? } }
 *
 * `format` selects how APIM interprets `value`:
 *   - 'openapi' / 'openapi+json' → `value` is the INLINE spec document (YAML/JSON)
 *   - 'swagger-link-json' / 'openapi-link' → `value` is a URL APIM fetches
 *
 * APIM parses the spec and materialises the API's operations + schemas. The
 * resolves to the shaped, created/updated API (id, name, path, displayName,…).
 * Honors apimConfigGate (throws the same Error other methods would when the
 * service is unconfigured) and surfaces APIM's own validation via ApimError.
 */
export async function importApiFromOpenApi(opts: {
  apiId: string;
  displayName?: string;
  path: string;
  format: 'openapi' | 'openapi+json' | 'swagger-link-json' | 'openapi-link';
  value: string;
  /** Override backend origin APIM proxies to (else the spec's servers[0].url). */
  serviceUrl?: string;
}): Promise<ApimApiSummary> {
  const gate = apimConfigGate();
  if (gate) throw new Error(`APIM service not configured: set ${gate.missing}.`);
  const properties: any = {
    format: opts.format,
    value: opts.value,
    path: opts.path,
  };
  if (opts.displayName) properties.displayName = opts.displayName;
  if (opts.serviceUrl) properties.serviceUrl = opts.serviceUrl;
  const res = await apimFetch(`/apis/${encodeURIComponent(opts.apiId)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'import OpenAPI returned null');
  return shapeApi(j);
}

/**
 * An APIM URL-template / query / header parameter (ParameterContract). Mirrors
 * https://learn.microsoft.com/rest/api/apimanagement/api-operation/create-or-update
 * → properties.templateParameters[] / request.queryParameters[] / request.headers[].
 */
export interface ApimParameter {
  name: string;
  type?: string;          // 'string' | 'number' | 'integer' | 'boolean' | …
  required?: boolean;
  description?: string;
  defaultValue?: string;
  values?: string[];
}

/** A request/response body example by content type (RepresentationContract). */
export interface ApimRepresentation {
  contentType: string;            // e.g. 'application/json'
  example?: string;               // sample payload (string; JSON serialised by caller)
  schemaId?: string;
  typeName?: string;
}

/** RequestContract — query/header params + representations for the operation. */
export interface ApimOperationRequest {
  description?: string;
  queryParameters?: ApimParameter[];
  headers?: ApimParameter[];
  representations?: ApimRepresentation[];
}

/** ResponseContract — one declared HTTP status the operation can return. */
export interface ApimOperationResponse {
  statusCode: number;
  description?: string;
  representations?: ApimRepresentation[];
  headers?: ApimParameter[];
}

export interface ApimOperation {
  id: string;
  name: string;
  displayName: string;
  method: string;
  urlTemplate: string;
  description?: string;
  templateParameters?: ApimParameter[];
  request?: ApimOperationRequest;
  responses?: ApimOperationResponse[];
}

/** Body accepted by upsertOperation — the authorable subset of OperationContract. */
export interface ApimOperationBody {
  displayName: string;
  method: string;
  urlTemplate: string;
  description?: string;
  templateParameters?: ApimParameter[];
  request?: ApimOperationRequest;
  responses?: ApimOperationResponse[];
}

function shapeParameter(raw: any): ApimParameter {
  return {
    name: raw?.name,
    type: raw?.type,
    required: raw?.required,
    description: raw?.description,
    defaultValue: raw?.defaultValue,
    values: raw?.values,
  };
}

function shapeRepresentation(raw: any): ApimRepresentation {
  return {
    contentType: raw?.contentType,
    example: typeof raw?.example === 'string' ? raw.example : (raw?.example != null ? JSON.stringify(raw.example) : undefined),
    schemaId: raw?.schemaId,
    typeName: raw?.typeName,
  };
}

function shapeOperation(raw: any): ApimOperation {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    displayName: p.displayName,
    method: p.method,
    urlTemplate: p.urlTemplate,
    description: p.description,
    templateParameters: Array.isArray(p.templateParameters) ? p.templateParameters.map(shapeParameter) : [],
    request: p.request
      ? {
          description: p.request.description,
          queryParameters: (p.request.queryParameters || []).map(shapeParameter),
          headers: (p.request.headers || []).map(shapeParameter),
          representations: (p.request.representations || []).map(shapeRepresentation),
        }
      : undefined,
    responses: Array.isArray(p.responses)
      ? p.responses.map((r: any) => ({
          statusCode: r.statusCode,
          description: r.description,
          representations: (r.representations || []).map(shapeRepresentation),
          headers: (r.headers || []).map(shapeParameter),
        }))
      : [],
  };
}

export async function listOperations(apiId: string): Promise<ApimOperation[]> {
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}/operations`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map((r) => ({
    id: r.id,
    name: r.name,
    displayName: r.properties?.displayName,
    method: r.properties?.method,
    urlTemplate: r.properties?.urlTemplate,
    description: r.properties?.description,
  }));
}

/** GET a single operation with its full template/request/response detail. */
export async function getOperation(apiId: string, operationId: string): Promise<ApimOperation | null> {
  const res = await apimFetch(
    `/apis/${encodeURIComponent(apiId)}/operations/${encodeURIComponent(operationId)}`,
  );
  const j = await readJson<any>(res);
  return j ? shapeOperation(j) : null;
}

/**
 * Build the ParameterContract / RepresentationContract / RequestContract /
 * ResponseContract[] payload for an operation PUT, dropping empty arrays so we
 * don't transmit noise APIM would reject (e.g. a representation with no
 * contentType). Method is upper-cased — APIM stores GET/POST/… in caps.
 */
function operationProperties(body: ApimOperationBody): any {
  const cleanParams = (params?: ApimParameter[]): ApimParameter[] | undefined => {
    const out = (params || [])
      .filter((p) => p.name && p.name.trim())
      .map((p) => {
        const o: ApimParameter = { name: p.name.trim(), type: p.type || 'string', required: !!p.required };
        if (p.description) o.description = p.description;
        if (p.defaultValue) o.defaultValue = p.defaultValue;
        if (p.values && p.values.length) o.values = p.values;
        return o;
      });
    return out.length ? out : undefined;
  };
  const cleanReps = (reps?: ApimRepresentation[]): ApimRepresentation[] | undefined => {
    const out = (reps || [])
      .filter((r) => r.contentType && r.contentType.trim())
      .map((r) => {
        const o: ApimRepresentation = { contentType: r.contentType.trim() };
        if (r.example) o.example = r.example;
        if (r.schemaId) o.schemaId = r.schemaId;
        if (r.typeName) o.typeName = r.typeName;
        return o;
      });
    return out.length ? out : undefined;
  };

  const properties: any = {
    displayName: body.displayName,
    method: (body.method || 'GET').toUpperCase(),
    urlTemplate: body.urlTemplate || '/',
  };
  if (body.description) properties.description = body.description;

  const tps = cleanParams(body.templateParameters);
  // APIM requires a templateParameter entry for every {token} in urlTemplate.
  properties.templateParameters = tps || [];

  if (body.request) {
    const request: any = {};
    if (body.request.description) request.description = body.request.description;
    const q = cleanParams(body.request.queryParameters);
    const h = cleanParams(body.request.headers);
    const r = cleanReps(body.request.representations);
    if (q) request.queryParameters = q;
    if (h) request.headers = h;
    if (r) request.representations = r;
    if (Object.keys(request).length) properties.request = request;
  }

  const responses = (body.responses || [])
    .filter((r) => Number.isFinite(r.statusCode))
    .map((r) => {
      const o: any = { statusCode: r.statusCode };
      if (r.description) o.description = r.description;
      const reps = cleanReps(r.representations);
      const hdrs = cleanParams(r.headers);
      if (reps) o.representations = reps;
      if (hdrs) o.headers = hdrs;
      return o;
    });
  if (responses.length) properties.responses = responses;

  return properties;
}

/**
 * PUT /apis/{apiId}/operations/{operationId} — create or replace an API
 * operation. Real ARM REST (api-version 2024-06-01-preview), mirroring the
 * portal's API → Design → "+ Add operation" / edit-operation surface.
 *
 * Grounded in Microsoft Learn (OperationContract /
 * OperationUpdateContractProperties): properties = { displayName, method,
 * urlTemplate, description?, templateParameters[], request?, responses[] }.
 */
export async function upsertOperation(
  apiId: string,
  operationId: string,
  body: ApimOperationBody,
): Promise<ApimOperation> {
  const res = await apimFetch(
    `/apis/${encodeURIComponent(apiId)}/operations/${encodeURIComponent(operationId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ properties: operationProperties(body) }),
    },
  );
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'PUT apim operation returned null');
  return shapeOperation(j);
}

/** DELETE /apis/{apiId}/operations/{operationId}. If-Match '*' = any ETag. */
export async function deleteOperation(apiId: string, operationId: string): Promise<void> {
  const res = await apimFetch(
    `/apis/${encodeURIComponent(apiId)}/operations/${encodeURIComponent(operationId)}`,
    { method: 'DELETE', headers: { 'If-Match': '*' } },
  );
  if (res.status === 404 || res.ok || res.status === 204) return;
  await readJson<unknown>(res);
}

/**
 * Returns the OpenAPI export for an API as a JSON/YAML string,
 * or null if the API has no spec / does not exist.
 */
export async function getApiSpec(
  apiId: string,
  format: 'openapi' | 'openapi+json' | 'swagger' = 'openapi+json',
): Promise<{ format: string; value: string } | null> {
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}`, {
    query: { format, export: 'true' },
  });
  const j = await readJson<any>(res);
  if (!j) return null;
  const value = j?.properties?.value;
  const fmt = j?.properties?.format || format;
  if (typeof value !== 'string') return null;
  return { format: fmt, value };
}

// ---------------- Products ----------------

export interface ApimProductSummary {
  id: string;
  name: string;
  displayName: string;
  description?: string;
  subscriptionRequired?: boolean;
  approvalRequired?: boolean;
  state?: 'published' | 'notPublished' | string;
}

export interface ApimProductBody {
  displayName: string;
  description?: string;
  subscriptionRequired?: boolean;
  approvalRequired?: boolean;
  state?: 'published' | 'notPublished';
  terms?: string;
}

function shapeProduct(raw: any): ApimProductSummary {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    displayName: p.displayName,
    description: p.description,
    subscriptionRequired: p.subscriptionRequired,
    approvalRequired: p.approvalRequired,
    state: p.state,
  };
}

export async function listProducts(): Promise<ApimProductSummary[]> {
  const res = await apimFetch(`/products`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map(shapeProduct);
}

export async function getProduct(id: string): Promise<ApimProductSummary | null> {
  const res = await apimFetch(`/products/${encodeURIComponent(id)}`);
  const j = await readJson<any>(res);
  return j ? shapeProduct(j) : null;
}

export async function upsertProduct(
  id: string,
  body: ApimProductBody,
): Promise<ApimProductSummary> {
  const properties: any = {
    displayName: body.displayName,
    description: body.description ?? '',
    subscriptionRequired: body.subscriptionRequired ?? true,
    state: body.state || 'notPublished',
  };
  // approvalRequired only valid when subscriptionRequired === true
  if (properties.subscriptionRequired) {
    properties.approvalRequired = body.approvalRequired ?? false;
    properties.subscriptionsLimit = 100;
  }
  if (body.terms) properties.terms = body.terms;
  const res = await apimFetch(`/products/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'PUT apim product returned null');
  return shapeProduct(j);
}

export async function deleteProduct(id: string): Promise<void> {
  const res = await apimFetch(
    `/products/${encodeURIComponent(id)}?deleteSubscriptions=true`,
    { method: 'DELETE' },
  );
  if (res.status === 404 || res.ok) return;
  await readJson<unknown>(res);
}

// ---------------- Policies ----------------

/**
 * Scope is either:
 *   'service'             — global policy
 *   'apis/{apiId}'        — API-level policy
 *   'products/{productId}'— product-level policy
 *
 * APIM URL convention:
 *   /policies/policy      — global
 *   /apis/{id}/policies/policy
 *   /products/{id}/policies/policy
 */
export type PolicyScope = string;

function policyPath(scope: PolicyScope): string {
  if (scope === 'service' || scope === '') return `/policies/policy`;
  return `/${scope}/policies/policy`;
}

export async function getPolicy(
  scope: PolicyScope,
): Promise<{ value: string; format: string } | null> {
  // Read back with format=rawxml so the persisted policy XML is returned verbatim.
  // The audit (B8) found that requesting format=xml read back an empty value even
  // though the PUT (which sends format=xml/raw value) persisted the policy — the
  // editor showed blank over an existing policy. ARM's `rawxml` representation
  // returns the same literal XML body the PUT stored.
  const res = await apimFetch(policyPath(scope), {
    query: { format: 'rawxml' },
  });
  const j = await readJson<any>(res);
  if (!j) return null;
  return {
    value: j?.properties?.value || '',
    format: j?.properties?.format || 'rawxml',
  };
}

export async function upsertPolicy(
  scope: PolicyScope,
  value: string,
): Promise<{ value: string; format: string }> {
  // PUT the literal policy XML as rawxml so the GET (format=rawxml) round-trips
  // the exact same body (audit B8). `value` is unescaped XML, which is precisely
  // what the rawxml format expects.
  const res = await apimFetch(policyPath(scope), {
    method: 'PUT',
    body: JSON.stringify({
      properties: { format: 'rawxml', value },
    }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'PUT apim policy returned null');
  return {
    value: j?.properties?.value || value,
    format: j?.properties?.format || 'rawxml',
  };
}

// ---------------- Subscriptions (APIM consumer subscriptions) ----------------

export interface ApimSubscriptionSummary {
  id: string;
  name: string;
  displayName?: string;
  scope?: string;
  state?: string;
  createdDate?: string;
}

function shapeSubscription(raw: any): ApimSubscriptionSummary {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    displayName: p.displayName,
    scope: p.scope,
    state: p.state,
    createdDate: p.createdDate,
  };
}

export async function listSubscriptions(): Promise<ApimSubscriptionSummary[]> {
  const res = await apimFetch(`/subscriptions`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map(shapeSubscription);
}

export async function getSubscription(
  id: string,
): Promise<ApimSubscriptionSummary | null> {
  const res = await apimFetch(`/subscriptions/${encodeURIComponent(id)}`);
  const j = await readJson<any>(res);
  return j ? shapeSubscription(j) : null;
}

/**
 * Build the fully-qualified ARM scope string a subscription requires.
 * APIM accepts an absolute ARM id; the portal sends the absolute id, so we
 * mirror that. Scope kinds:
 *   product:{id}  → .../products/{id}
 *   api:{id}      → .../apis/{id}
 *   allApis       → .../apis   (all APIs)
 */
export function subscriptionScope(target: { product?: string; api?: string; allApis?: boolean }): string {
  const base = stripArmBase(apimBase());
  if (target.product) return `${base}/products/${encodeURIComponent(target.product)}`;
  if (target.api) return `${base}/apis/${encodeURIComponent(target.api)}`;
  return `${base}/apis`;
}

export function slugSid(s: string): string {
  const base = trimEdges(s.toLowerCase().replace(/[^a-z0-9-]+/g, '-'), '-').slice(0, 200);
  return base ? `sub-${base}` : `sub-${Date.now()}`;
}

export interface CreateSubscriptionInput {
  /** Subscription entity id (sid). Generated from displayName when omitted. */
  sid?: string;
  displayName: string;
  /** One of product / api / allApis must be provided. */
  product?: string;
  api?: string;
  allApis?: boolean;
  /** /users/{id} relative path; the owner the subscription is created for. */
  ownerId?: string;
  /**
   * Initial state. APIM defaults to 'submitted' (pending approval). A
   * marketplace where the caller is an admin may pass 'active' to auto-grant.
   */
  state?: 'submitted' | 'active';
  allowTracing?: boolean;
}

/**
 * PUT /subscriptions/{sid} — request/create a subscription to a product or API.
 * Mirrors the developer-portal "Subscribe" flow. When the product has
 * approvalRequired=true and the request is created with 'submitted' state, the
 * subscription stays pending until an administrator approves it. Returns the
 * shaped subscription (keys are NOT returned here — use getSubscriptionKeys).
 */
export async function createSubscription(input: CreateSubscriptionInput): Promise<ApimSubscriptionSummary> {
  const sid = input.sid || slugSid(input.displayName);
  const scope = subscriptionScope({ product: input.product, api: input.api, allApis: input.allApis });
  const properties: any = { displayName: input.displayName, scope };
  if (input.ownerId) properties.ownerId = input.ownerId;
  if (input.state) properties.state = input.state;
  if (typeof input.allowTracing === 'boolean') properties.allowTracing = input.allowTracing;
  const res = await apimFetch(`/subscriptions/${encodeURIComponent(sid)}`, {
    method: 'PUT',
    query: { notify: 'true' },
    body: JSON.stringify({ properties }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'PUT apim subscription returned null');
  return shapeSubscription(j);
}

export async function deleteSubscription(sid: string): Promise<void> {
  const res = await apimFetch(`/subscriptions/${encodeURIComponent(sid)}`, {
    method: 'DELETE',
    headers: { 'If-Match': '*' },
  });
  if (res.status === 404 || res.ok || res.status === 204) return;
  await readJson<unknown>(res);
}

/**
 * PATCH /subscriptions/{sid} — edit a subscription's display name and/or state.
 * State transitions (active ⇄ suspended, → cancelled) mirror the portal's
 * subscription management. Returns the updated subscription.
 */
export async function updateSubscription(
  sid: string,
  patch: { displayName?: string; state?: 'active' | 'suspended' | 'cancelled' },
): Promise<ApimSubscriptionSummary> {
  const properties: any = {};
  if (patch.displayName) properties.displayName = patch.displayName;
  if (patch.state) properties.state = patch.state;
  const res = await apimFetch(`/subscriptions/${encodeURIComponent(sid)}`, {
    method: 'PATCH',
    headers: { 'If-Match': '*' },
    body: JSON.stringify({ properties }),
  });
  const j = await readJson<any>(res);
  if (j) return shapeSubscription(j);
  // PATCH can return 204 No Content — re-read for the updated entity.
  const got = await getSubscription(sid);
  if (got) return got;
  throw new ApimError(res.status, null, 'PATCH apim subscription returned no entity');
}

/**
 * Regenerate a subscription's primary or secondary key.
 *   POST .../subscriptions/{sid}/regeneratePrimaryKey | regenerateSecondaryKey
 * Keys are not returned by this call — re-fetch via getSubscriptionKeys.
 */
export async function regenerateSubscriptionKey(sid: string, which: 'primary' | 'secondary'): Promise<void> {
  const op = which === 'secondary' ? 'regenerateSecondaryKey' : 'regeneratePrimaryKey';
  const res = await apimFetch(`/subscriptions/${encodeURIComponent(sid)}/${op}`, { method: 'POST' });
  if (res.ok || res.status === 204) return;
  await readJson<unknown>(res);
}

// ---------------- API revisions + releases ----------------

export interface ApimApiRevision {
  apiId: string;
  apiRevision: string;
  isCurrent?: boolean;
  isOnline?: boolean;
  description?: string;
  createdDateTime?: string;
  updatedDateTime?: string;
}

/** GET /apis/{id}/revisions — all revisions of an API. */
export async function listApiRevisions(apiId: string): Promise<ApimApiRevision[]> {
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}/revisions`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map((r) => ({
    apiId: r.apiId,
    apiRevision: r.apiRevision,
    isCurrent: r.isCurrent,
    isOnline: r.isOnline,
    description: r.description,
    createdDateTime: r.createdDateTime,
    updatedDateTime: r.updatedDateTime,
  }));
}

/**
 * Create a new API revision by copying an existing one. APIM revisions are
 * created by PUTting /apis/{id};rev={n} with sourceApiId pointing at the
 * current revision. Returns the shaped new revision API.
 */
export async function createApiRevision(
  apiId: string,
  apiRevision: string,
  opts: { sourceApiRevision?: string; description?: string } = {},
): Promise<ApimApiSummary> {
  // Determine the source revision id. If a source revision is given, target
  // its ;rev= suffix; otherwise APIM clones the current revision.
  const sourceRev = opts.sourceApiRevision
    ? `;rev=${opts.sourceApiRevision}`
    : '';
  const sourceApiId = `${stripArmBase(apimBase())}/apis/${encodeURIComponent(apiId)}${sourceRev}`;
  const targetId = `${encodeURIComponent(apiId)};rev=${encodeURIComponent(apiRevision)}`;
  const res = await apimFetch(`/apis/${targetId}`, {
    method: 'PUT',
    body: JSON.stringify({
      properties: {
        sourceApiId,
        apiRevisionDescription: opts.description || `Revision ${apiRevision}`,
      },
    }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'create revision returned null');
  return shapeApi(j);
}

export interface ApimApiRelease {
  id: string;
  name: string;
  apiId?: string;
  notes?: string;
  createdDateTime?: string;
}

/** GET /apis/{id}/releases — change-log releases for the API. */
export async function listApiReleases(apiId: string): Promise<ApimApiRelease[]> {
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}/releases`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map((r) => ({
    id: r.id,
    name: r.name,
    apiId: r.properties?.apiId,
    notes: r.properties?.notes,
    createdDateTime: r.properties?.createdDateTime,
  }));
}

/**
 * Create a release of a revision — makes that revision current and adds a
 * change-log entry. PUT /apis/{id}/releases/{releaseId}.
 */
export async function createApiRelease(
  apiId: string,
  apiRevision: string,
  notes?: string,
): Promise<ApimApiRelease> {
  const releaseId = `rel-${Date.now()}`;
  const fullApiId = `${stripArmBase(apimBase())}/apis/${encodeURIComponent(apiId)};rev=${encodeURIComponent(apiRevision)}`;
  const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}/releases/${encodeURIComponent(releaseId)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties: { apiId: fullApiId, notes: notes || '' } }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'create release returned null');
  return { id: j.id, name: j.name, apiId: j.properties?.apiId, notes: j.properties?.notes, createdDateTime: j.properties?.createdDateTime };
}

// ---------------- Product ↔ API associations ----------------

/** GET /products/{id}/apis — APIs associated with a product. */
export async function listProductApis(productId: string): Promise<ApimApiSummary[]> {
  const res = await apimFetch(`/products/${encodeURIComponent(productId)}/apis`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map(shapeApi);
}

/** PUT /products/{pid}/apis/{aid} — add an API to a product. */
export async function addApiToProduct(productId: string, apiId: string): Promise<void> {
  const res = await apimFetch(
    `/products/${encodeURIComponent(productId)}/apis/${encodeURIComponent(apiId)}`,
    { method: 'PUT', body: JSON.stringify({}) },
  );
  if (res.ok || res.status === 201) return;
  await readJson<unknown>(res);
}

/** DELETE /products/{pid}/apis/{aid} — remove an API from a product. */
export async function removeApiFromProduct(productId: string, apiId: string): Promise<void> {
  const res = await apimFetch(
    `/products/${encodeURIComponent(productId)}/apis/${encodeURIComponent(apiId)}`,
    { method: 'DELETE' },
  );
  if (res.status === 404 || res.ok || res.status === 204) return;
  await readJson<unknown>(res);
}

/** GET /products/{id}/subscriptions — subscriptions scoped to a product. */
export async function listProductSubscriptions(productId: string): Promise<ApimSubscriptionSummary[]> {
  const res = await apimFetch(`/products/${encodeURIComponent(productId)}/subscriptions`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map(shapeSubscription);
}

// ---------------- Test console (gateway call) ----------------

/**
 * List subscription keys for a subscription via POST .../listSecrets. Used to
 * fetch the all-access (master) key for the in-portal test console.
 */
export async function getSubscriptionKeys(subscriptionId: string): Promise<{ primaryKey?: string; secondaryKey?: string }> {
  const res = await apimFetch(`/subscriptions/${encodeURIComponent(subscriptionId)}/listSecrets`, { method: 'POST' });
  const j = await readJson<any>(res);
  return { primaryKey: j?.primaryKey, secondaryKey: j?.secondaryKey };
}

/** Where the subscription key attached to a test call came from. */
export type TestCallKeySource = 'provided' | 'subscription' | 'master' | 'none';

/**
 * Execute a test request through the APIM gateway, exactly as the portal Test
 * console does: gateway URL + the API path + operation urlTemplate, with the
 * Ocp-Apim-Subscription-Key header.
 *
 * Key resolution (highest precedence first) — fixes the 401 caused by always
 * falling back to the built-in all-access "master" subscription, which an admin
 * can suspend/rename (Microsoft explicitly advises against using it for routine
 * access):
 *   1. `subscriptionKey`  — a caller-supplied key (the marketplace "paste a key"
 *                           / selected-subscription path). Used verbatim.
 *   2. `subscriptionId`   — resolve the active subscription's primary key
 *                           server-side via listSecrets (the key never leaves
 *                           Azure until revealed to the authenticated session).
 *   3. `master`           — the all-access subscription, last-resort only.
 * The chosen source is returned as `keySource` so the UI can show which key the
 * gateway saw (and prompt the user to pick/enter one when none was usable).
 */
export async function testApiCall(args: {
  apiPath: string;
  urlTemplate: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  query?: Record<string, string>;
  /** A subscription (sid) whose key should be resolved + attached server-side. */
  subscriptionId?: string;
  /** A raw subscription key supplied by the caller (manual entry). Wins over id. */
  subscriptionKey?: string;
}): Promise<{
  status: number; statusText: string; headers: Record<string, string>;
  body: string; gatewayUrl: string; keySource: TestCallKeySource;
}> {
  const svc = await getServiceInfo();
  const gatewayUrl = svc?.gatewayUrl;
  if (!gatewayUrl) throw new ApimError(502, null, 'Could not resolve APIM gateway URL');

  let key: string | undefined;
  let keySource: TestCallKeySource = 'none';

  const provided = args.subscriptionKey?.trim();
  if (provided) {
    key = provided;
    keySource = 'provided';
  }
  if (!key && args.subscriptionId) {
    try {
      const keys = await getSubscriptionKeys(args.subscriptionId);
      if (keys.primaryKey) { key = keys.primaryKey; keySource = 'subscription'; }
    } catch { /* fall through to master */ }
  }
  if (!key) {
    // The built-in all-access subscription is named "master".
    try {
      const keys = await getSubscriptionKeys('master');
      if (keys.primaryKey) { key = keys.primaryKey; keySource = 'master'; }
    } catch { /* fall through — call may be anonymous (subscriptionRequired=false) */ }
  }

  // Compose: gateway + path + urlTemplate. Strip a leading slash on the
  // template; replace {path-params} with empty (caller bakes them into query).
  const cleanPath = trimEdges(args.apiPath, '/');
  const cleanTpl = args.urlTemplate.replace(/^\/+/, '');
  const qs = args.query && Object.keys(args.query).length ? `?${new URLSearchParams(args.query).toString()}` : '';
  const url = `${gatewayUrl.replace(/\/+$/, '')}/${cleanPath}/${cleanTpl}${qs}`.replace(/([^:])\/{2,}/g, '$1/');

  const headers: Record<string, string> = { ...(args.headers || {}) };
  if (key) headers['Ocp-Apim-Subscription-Key'] = key;

  const res = await armCountedFetch(url, {
    method: args.method || 'GET',
    headers,
    body: ['GET', 'HEAD'].includes((args.method || 'GET').toUpperCase()) ? undefined : args.body,
  });
  const respHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => { respHeaders[k] = v; });
  const text = await res.text();
  return { status: res.status, statusText: res.statusText, headers: respHeaders, body: text, gatewayUrl, keySource };
}

// ---------------- Service / health ----------------

// ---------------- Named values ----------------

/**
 * A Key Vault reference on a named value (ARM `KeyVaultContractProperties`).
 * `secretIdentifier` is the KV secret URI — versionless
 * (`https://vault.vault.azure.net/secrets/name`) to allow auto-refresh, or
 * versioned to pin. `lastStatus` reflects APIM's most recent fetch attempt so
 * the UI can surface a fetch/permission failure honestly.
 * Requires the APIM service's managed identity to have GET on the secret.
 */
export interface ApimKeyVaultRef {
  secretIdentifier?: string;
  identityClientId?: string;
  lastStatus?: { code?: string; message?: string; timeStampUtc?: string };
}

export interface ApimNamedValueSummary {
  id: string;
  name: string;
  displayName: string;
  secret?: boolean;
  /** Present only for non-secret values (GET omits secret values). */
  value?: string;
  tags?: string[];
  /** Present when the named value is Key Vault-backed instead of inline. */
  keyVault?: ApimKeyVaultRef;
}

export interface ApimNamedValueBody {
  displayName: string;
  /** Inline value (inline mode). Omit when `keyVault` is supplied. */
  value?: string;
  secret?: boolean;
  tags?: string[];
  /**
   * Key Vault-backed mode: reference a KV secret via its secret identifier
   * instead of an inline value. When set, ARM stores `properties.keyVault`
   * and forces `secret:true`; no inline `value` is transmitted.
   */
  keyVault?: { secretIdentifier: string };
}

function shapeNamedValue(raw: any): ApimNamedValueSummary {
  const p = raw?.properties || {};
  const kv = p.keyVault;
  return {
    id: raw?.id,
    name: raw?.name,
    displayName: p.displayName,
    secret: p.secret,
    value: p.value,          // null on secret GETs — use listSecrets to reveal
    tags: p.tags,
    keyVault: kv
      ? {
          secretIdentifier: kv.secretIdentifier,
          identityClientId: kv.identityClientId,
          lastStatus: kv.lastStatus
            ? { code: kv.lastStatus.code, message: kv.lastStatus.message, timeStampUtc: kv.lastStatus.timeStampUtc }
            : undefined,
        }
      : undefined,
  };
}

export async function listNamedValues(): Promise<ApimNamedValueSummary[]> {
  const res = await apimFetch(`/namedValues`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map(shapeNamedValue);
}

export async function getNamedValue(id: string): Promise<ApimNamedValueSummary | null> {
  const res = await apimFetch(`/namedValues/${encodeURIComponent(id)}`);
  const j = await readJson<any>(res);
  return j ? shapeNamedValue(j) : null;
}

/**
 * PUT /namedValues/{id} — create or update a named value (APIM "property").
 * displayName must match ^[A-Za-z0-9-._]+$.
 *
 * Two mutually-exclusive value modes (ARM `NamedValueCreateContractProperties`):
 *   - Inline:    `value` (+ optional `secret:true` to encrypt at rest / hide on GET).
 *   - Key Vault: `keyVault.secretIdentifier` referencing a KV secret. ARM forces
 *                such values to be secret, so we set `secret:true` and send NO
 *                inline `value`. The APIM service's managed identity must hold
 *                GET on the referenced secret (Key Vault Secrets User /
 *                get) — otherwise APIM reports the fetch failure in
 *                `properties.keyVault.lastStatus` (surfaced via shapeNamedValue).
 *                See aka.ms/apimmsi.
 */
export async function upsertNamedValue(
  id: string,
  body: ApimNamedValueBody,
): Promise<ApimNamedValueSummary> {
  const properties: any = { displayName: body.displayName };
  const secretIdentifier = body.keyVault?.secretIdentifier?.trim();
  if (secretIdentifier) {
    // Key Vault-backed: reference the secret; no inline value; always secret.
    properties.keyVault = { secretIdentifier };
    properties.secret = true;
  } else {
    properties.value = body.value ?? '';
    properties.secret = body.secret ?? false;
  }
  if (body.tags && body.tags.length) properties.tags = body.tags;
  const res = await apimFetch(`/namedValues/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'PUT apim namedValue returned null');
  return shapeNamedValue(j);
}

export async function deleteNamedValue(id: string): Promise<void> {
  // APIM requires an If-Match header for namedValue delete; '*' = any ETag.
  const res = await apimFetch(`/namedValues/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'If-Match': '*' },
  });
  if (res.status === 404 || res.ok || res.status === 204) return;
  await readJson<unknown>(res);
}

/** POST /namedValues/{id}/listValue — reveal a secret named value's plaintext. */
export async function getNamedValueSecret(id: string): Promise<{ value?: string }> {
  const res = await apimFetch(`/namedValues/${encodeURIComponent(id)}/listValue`, { method: 'POST' });
  const j = await readJson<any>(res);
  return { value: j?.value };
}

// ---------------- Backends ----------------

/**
 * Authorization-credential shapes for a backend, mapped 1:1 onto the ARM
 * `BackendCredentialsContract` (Microsoft.ApiManagement/service/backends).
 * https://learn.microsoft.com/azure/templates/microsoft.apimanagement/service/backends
 */
export interface ApimBackendCredentials {
  /** Authorization header credentials: { scheme, parameter }, e.g. {scheme:'Bearer', parameter:'<token>'}. */
  authorization?: { scheme: string; parameter: string };
  /** Custom request headers injected toward the backend: { 'x-api-key': ['v1'] }. */
  header?: Record<string, string[]>;
  /** Query-string parameters injected toward the backend: { 'code': ['v1'] }. */
  query?: Record<string, string[]>;
}

/** Backend TLS validation toggles (ARM BackendTlsProperties). */
export interface ApimBackendTls {
  validateCertificateChain?: boolean;
  validateCertificateName?: boolean;
}

export interface ApimBackendSummary {
  id: string;
  name: string;
  url: string;
  protocol: 'http' | 'soap' | string;
  title?: string;
  description?: string;
  resourceId?: string;
  /** Auth credentials configured on the backend (parameter values are returned
   *  masked by ARM for secrets, but the presence/shape round-trips for editing). */
  credentials?: ApimBackendCredentials;
  tls?: ApimBackendTls;
}

export interface ApimBackendBody {
  url: string;
  protocol?: 'http' | 'soap';
  title?: string;
  description?: string;
  resourceId?: string;
  credentials?: ApimBackendCredentials;
  tls?: ApimBackendTls;
}

function shapeBackend(raw: any): ApimBackendSummary {
  const p = raw?.properties || {};
  const creds = p.credentials || undefined;
  const credentials: ApimBackendCredentials | undefined = creds
    ? {
        authorization: creds.authorization
          ? { scheme: creds.authorization.scheme, parameter: creds.authorization.parameter }
          : undefined,
        header: creds.header || undefined,
        query: creds.query || undefined,
      }
    : undefined;
  return {
    id: raw?.id,
    name: raw?.name,
    url: p.url,
    protocol: p.protocol || 'http',
    title: p.title,
    description: p.description,
    resourceId: p.resourceId,
    credentials,
    tls: p.tls
      ? {
          validateCertificateChain: p.tls.validateCertificateChain,
          validateCertificateName: p.tls.validateCertificateName,
        }
      : undefined,
  };
}

export async function listBackends(): Promise<ApimBackendSummary[]> {
  const res = await apimFetch(`/backends`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map(shapeBackend);
}

export async function getBackend(id: string): Promise<ApimBackendSummary | null> {
  const res = await apimFetch(`/backends/${encodeURIComponent(id)}`);
  const j = await readJson<any>(res);
  return j ? shapeBackend(j) : null;
}

/**
 * PUT /backends/{id} — create or update a backend. url + protocol are required
 * for a Single backend; protocol defaults to 'http'.
 */
export async function upsertBackend(
  id: string,
  body: ApimBackendBody,
): Promise<ApimBackendSummary> {
  const properties: any = {
    url: body.url,
    protocol: body.protocol || 'http',
  };
  if (body.title) properties.title = body.title;
  if (body.description) properties.description = body.description;
  if (body.resourceId) properties.resourceId = body.resourceId;
  if (body.credentials) {
    const c: any = {};
    if (body.credentials.authorization?.scheme && body.credentials.authorization?.parameter) {
      c.authorization = {
        scheme: body.credentials.authorization.scheme,
        parameter: body.credentials.authorization.parameter,
      };
    }
    if (body.credentials.header && Object.keys(body.credentials.header).length) c.header = body.credentials.header;
    if (body.credentials.query && Object.keys(body.credentials.query).length) c.query = body.credentials.query;
    if (Object.keys(c).length) properties.credentials = c;
  }
  if (body.tls && (body.tls.validateCertificateChain !== undefined || body.tls.validateCertificateName !== undefined)) {
    properties.tls = {
      validateCertificateChain: body.tls.validateCertificateChain ?? true,
      validateCertificateName: body.tls.validateCertificateName ?? true,
    };
  }
  const res = await apimFetch(`/backends/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties }),
  });
  const j = await readJson<any>(res);
  if (!j) throw new ApimError(404, null, 'PUT apim backend returned null');
  return shapeBackend(j);
}

export async function deleteBackend(id: string): Promise<void> {
  const res = await apimFetch(`/backends/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'If-Match': '*' },
  });
  if (res.status === 404 || res.ok || res.status === 204) return;
  await readJson<unknown>(res);
}

// ---------------- Gateways (self-hosted gateways — read-only here) ----------------

export interface ApimGatewaySummary {
  id: string;
  name: string;
  description?: string;
  region?: string;
}

/** GET /gateways — self-hosted gateway registrations. Read-only in the navigator. */
export async function listGateways(): Promise<ApimGatewaySummary[]> {
  const res = await apimFetch(`/gateways`);
  const j = await readJson<{ value: any[] }>(res);
  return (j?.value || []).map((r) => ({
    id: r.id,
    name: r.name,
    description: r.properties?.description,
    region: r.properties?.locationData?.name,
  }));
}

export async function getServiceInfo(): Promise<{
  name: string;
  rg: string;
  state?: string;
  gatewayUrl?: string;
  developerPortalUrl?: string;
  portalUrl?: string;
  managementApiUrl?: string;
  developerPortalStatus?: string;
} | null> {
  const res = await apimFetch('');
  const j = await readJson<any>(res);
  if (!j) return null;
  return {
    name: j?.name,
    rg: process.env.LOOM_APIM_RG || 'rg-csa-loom-admin-eastus2',
    state: j?.properties?.provisioningState,
    gatewayUrl: j?.properties?.gatewayUrl,
    developerPortalUrl: j?.properties?.developerPortalUrl,
    portalUrl: j?.properties?.portalUrl,
    managementApiUrl: j?.properties?.managementApiUrl,
    developerPortalStatus: j?.properties?.developerPortalStatus,
  };
}

// ---------------- Inventory read helpers (API Gateway Plane, W1-3) ----------------

export const APIM_MCP_API = '2025-09-01-preview';

export interface ApimPagedList {
  items: any[];
  /** false = a page failed or the page cap was hit; the caller must not treat absence as deletion. */
  complete: boolean;
  error?: string;
}

/** Follow nextLink to the end (cap 50 pages). nextLink must stay on the ARM host or it is not followed. */
export async function pagedGet(resourceId: string, path: string, apiVersion: string): Promise<ApimPagedList> {
  return withApimGateway(resourceId, async () => {
    const items: any[] = [];
    let res = await apimFetch(path, { apiVersion });
    for (let page = 0; page < 50; page++) {
      const j = await readJson<{ value?: any[]; nextLink?: string }>(res);
      if (!j) throw new ApimError(404, null, `APIM list ${path} answered 404`);
      items.push(...(j.value || []));
      if (!j.nextLink) return { items, complete: true };
      // nextLink is read out of a RESPONSE BODY and gets the ARM token: pin it by ORIGIN, not by prefix
      // (an ARM host name with a suffix appended passes startsWith). Off-origin is a partial result, not a fetch.
      let next: string;
      try { next = resolveSameOriginUrl(j.nextLink, armBase(), 'the ARM token'); }
      catch { return { items, complete: false, error: 'nextLink left the ARM host; not followed' }; }
      const token = await credential.getToken(ARM_SCOPE);
      if (!token?.token) throw new Error('Failed to acquire ARM token for APIM');
      res = await armCountedFetch(next, { headers: { authorization: `Bearer ${token.token}` } });
    }
    return { items, complete: false, error: 'page cap (50) reached' };
  });
}

/** GET /policyFragments (policy fragments with their XML value). Throws ApimError on non-2xx. */
export function listPolicyFragments(resourceId: string): Promise<ApimPagedList> {
  return pagedGet(resourceId, '/policyFragments', APIM_API);
}

/**
 * GET /apis at api-version 2025-09-01-preview, filtered to type `mcp`. A gateway that
 * has not registered that version rejects the call (400/404/501): that is reported as
 * `{ status: 'unavailable' }`, never as an empty list. Any other failure throws.
 */
export async function listMcpApis(
  resourceId: string,
): Promise<({ status: 'ok' } & ApimPagedList) | { status: 'unavailable'; reason: string }> {
  try {
    const r = await pagedGet(resourceId, '/apis', APIM_MCP_API);
    return {
      status: 'ok',
      complete: r.complete,
      error: r.error,
      items: r.items.filter((a) => String(a?.properties?.type ?? a?.properties?.apiType ?? '').toLowerCase() === 'mcp'),
    };
  } catch (e) {
    if (e instanceof ApimError && [400, 404, 405, 501].includes(e.status)) {
      return { status: 'unavailable', reason: `The gateway rejected api-version ${APIM_MCP_API} (HTTP ${e.status}): ${e.message}` };
    }
    throw e;
  }
}

// ---------------- Developer portal (portalRevisions) ----------------

/**
 * A developer-portal revision (PortalRevisionContract). Each "publish" creates
 * a revision; `isCurrent` marks the publicly-served one. Grounded in:
 *   https://learn.microsoft.com/rest/api/apimanagement/portal-revision
 *   https://learn.microsoft.com/azure/api-management/developer-portal-overview
 */
export interface ApimPortalRevision {
  id: string;
  name: string;
  description?: string;
  isCurrent?: boolean;
  status?: string;             // 'pending' | 'publishing' | 'completed' | 'failed'
  statusDetails?: string;
  createdDateTime?: string;
  updatedDateTime?: string;
}

function shapePortalRevision(raw: any): ApimPortalRevision {
  const p = raw?.properties || {};
  return {
    id: raw?.id,
    name: raw?.name,
    description: p.description,
    isCurrent: p.isCurrent,
    status: p.status,
    statusDetails: p.statusDetails,
    createdDateTime: p.createdDateTime,
    updatedDateTime: p.updatedDateTime,
  };
}

/** GET /portalRevisions — developer-portal publish history (newest first). */
export async function listPortalRevisions(): Promise<ApimPortalRevision[]> {
  const res = await apimFetch(`/portalRevisions`);
  const j = await readJson<{ value: any[] }>(res);
  const rows = (j?.value || []).map(shapePortalRevision);
  // Newest first so the UI shows the latest publish at the top.
  return rows.sort((a, b) => (b.createdDateTime || '').localeCompare(a.createdDateTime || ''));
}

/**
 * PUT /portalRevisions/{revisionId} — publish the developer portal (the "Publish"
 * action on the portal overview). Creates a new revision by running the portal's
 * publishing pipeline; `isCurrent:true` makes it the publicly-served version.
 *
 * This is an async/LRO operation: ARM returns 201/202 with an
 * Azure-AsyncOperation header. We don't block on the poll here — the revision is
 * created and the UI re-lists revisions to show the in-progress/completed state.
 */
export async function publishPortalRevision(
  opts: { revisionId?: string; description?: string; isCurrent?: boolean } = {},
): Promise<ApimPortalRevision> {
  const revisionId = opts.revisionId || `rev-${Date.now()}`;
  const properties: any = {
    description: opts.description || `Published from Loom Console ${new Date().toISOString()}`,
    isCurrent: opts.isCurrent ?? true,
  };
  const res = await apimFetch(`/portalRevisions/${encodeURIComponent(revisionId)}`, {
    method: 'PUT',
    body: JSON.stringify({ properties }),
  });
  // Publish is a long-running op: 201 (created) or 202 (accepted) are success.
  if (res.status === 202) {
    return { id: revisionId, name: revisionId, status: 'publishing', isCurrent: properties.isCurrent, description: properties.description };
  }
  const j = await readJson<any>(res);
  if (!j) return { id: revisionId, name: revisionId, status: 'publishing', isCurrent: properties.isCurrent, description: properties.description };
  return shapePortalRevision(j);
}

// ---------------- Plan-engine write helpers (API Gateway Plane, W2-1) ----------------
//
// New functions only. Every helper takes the target gateway's ARM resource id and runs inside
// withApimGateway, so the plan engine never depends on the LOOM_APIM_* env default.

export interface ApimLroOptions {
  /** Test seam; production waits with setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Max polls of the operation URL before the write is reported as not terminal (default 60). */
  maxPolls?: number;
  /** Poll interval when the service sends no Retry-After (default 2000 ms). */
  intervalMs?: number;
}

export interface ApimLroResult {
  status: number;
  body: unknown;
  /** true when the write answered 201/202 with an operation URL and that URL was polled to a terminal state. */
  polled: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * One APIM write that may be long-running. A 2xx with `Azure-AsyncOperation` / `Location` is polled
 * (same-origin only, since the URL arrives in a RESPONSE header and receives the ARM token) until
 * `Succeeded` / 200 / 204; `Failed` / `Canceled` throws ApimError. A write that never reaches a
 * terminal state throws ApimError(504) rather than being reported as done. NOTE: a terminal write is
 * still not proof the resource is readable (fragment PUT can answer 201 and then 404, W0): callers read back.
 */
export async function apimWriteLro(
  resourceId: string,
  method: 'PUT' | 'DELETE',
  path: string,
  init: { body?: unknown; apiVersion?: string; headers?: Record<string, string>; query?: Record<string, string> } = {},
  opts: ApimLroOptions = {},
): Promise<ApimLroResult> {
  const sleep = opts.sleep ?? defaultSleep;
  const maxPolls = opts.maxPolls ?? 60;
  return withApimGateway(resourceId, async () => {
    const res = await apimFetch(path, {
      method,
      apiVersion: init.apiVersion,
      headers: init.headers,
      query: init.query,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const opUrl = res.headers.get('azure-asyncoperation') || res.headers.get('location');
    const asyncHeader = !!res.headers.get('azure-asyncoperation');
    const body = (await (async () => {
      if (res.status === 404 && method === 'DELETE') return null;
      return readJson<unknown>(res);
    })());
    if (!opUrl || (res.status !== 201 && res.status !== 202)) return { status: res.status, body, polled: false };
    let url: string;
    try { url = resolveSameOriginUrl(opUrl, armBase(), 'the ARM token'); }
    catch { throw new ApimError(502, null, 'APIM returned an operation URL outside the ARM host; not polled'); }
    for (let i = 0; i < maxPolls; i++) {
      const wait = opts.intervalMs ?? 2000;
      await sleep(wait);
      const token = await credential.getToken(ARM_SCOPE);
      if (!token?.token) throw new Error('Failed to acquire ARM token for APIM');
      const poll = await armCountedFetch(url, { headers: { authorization: `Bearer ${token.token}` } });
      if (!asyncHeader) {
        // Location pattern: 202 = running, 200/204 = done.
        if (poll.status === 202) continue;
        if (poll.status === 200 || poll.status === 204) return { status: poll.status, body, polled: true };
        await readJson<unknown>(poll);
        continue;
      }
      const pj = await readJson<{ status?: string; error?: { message?: string } }>(poll);
      const st = String(pj?.status ?? '').toLowerCase();
      if (st === 'succeeded') return { status: res.status, body, polled: true };
      if (st === 'failed' || st === 'canceled' || st === 'cancelled') {
        throw new ApimError(502, null, `APIM operation ${st}: ${String(pj?.error?.message ?? 'no detail').slice(0, 300)}`);
      }
    }
    throw new ApimError(504, null, `APIM operation did not reach a terminal state after ${maxPolls} polls`);
  });
}

export interface ApimPolicyFragment {
  id: string;
  name: string;
  /** Raw policy XML as stored. Callers digest it and discard it (ADR-003). */
  xml: string;
  description?: string;
}

/** GET /policyFragments/{id}?format=rawxml. null on 404 (a fragment that was accepted and then dropped reads 404). */
export async function getPolicyFragment(resourceId: string, id: string): Promise<ApimPolicyFragment | null> {
  return withApimGateway(resourceId, async () => {
    const res = await apimFetch(`/policyFragments/${encodeURIComponent(id)}`, { query: { format: 'rawxml' } });
    const j = await readJson<any>(res);
    if (!j) return null;
    return { id: j.id, name: j.name, xml: j?.properties?.value ?? '', description: j?.properties?.description };
  });
}

/** PUT /policyFragments/{id} with LRO polling. Does NOT prove the fragment is readable: read it back. */
export function putPolicyFragment(
  resourceId: string,
  id: string,
  body: { xml: string; description?: string },
  opts?: ApimLroOptions,
): Promise<ApimLroResult> {
  const properties: Record<string, unknown> = { format: 'rawxml', value: body.xml };
  if (body.description) properties.description = body.description;
  return apimWriteLro(resourceId, 'PUT', `/policyFragments/${encodeURIComponent(id)}`, { body: { properties } }, opts);
}

/** DELETE /policyFragments/{id} (404 = already gone). A policy that still includes the fragment makes APIM refuse (ApimError). */
export function deletePolicyFragment(resourceId: string, id: string, opts?: ApimLroOptions): Promise<ApimLroResult> {
  return apimWriteLro(resourceId, 'DELETE', `/policyFragments/${encodeURIComponent(id)}`, { headers: { 'If-Match': '*' } }, opts);
}

/** DELETE the API-scope policy document (404 = none). */
export async function deleteApiPolicy(resourceId: string, apiId: string): Promise<void> {
  return withApimGateway(resourceId, async () => {
    const res = await apimFetch(`/apis/${encodeURIComponent(apiId)}/policies/policy`, { method: 'DELETE', headers: { 'If-Match': '*' } });
    if (res.status === 404 || res.ok || res.status === 204) return;
    await readJson<unknown>(res);
  });
}

/** One rule of a backend circuit breaker (ARM BackendCircuitBreakerRule). */
export interface ApimCircuitBreakerRule {
  name: string;
  failureCondition: {
    count: number;
    /** ISO 8601 duration, e.g. PT1M. */
    interval: string;
    statusCodeRanges?: Array<{ min: number; max: number }>;
    errorReasons?: string[];
    percentage?: number;
  };
  /** ISO 8601 duration the breaker stays open. */
  tripDuration: string;
  acceptRetryAfter?: boolean;
}

export type ApimBackendPlaneBody =
  | {
      kind: 'single';
      url: string;
      protocol?: 'http' | 'soap';
      title?: string;
      description?: string;
      resourceId?: string;
      credentials?: ApimBackendCredentials;
      circuitBreaker?: { rules: ApimCircuitBreakerRule[] };
    }
  | {
      kind: 'pool';
      title?: string;
      description?: string;
      /** Backend NAMES in this gateway; expanded to ARM ids inside the call. */
      members: Array<{ name: string; weight?: number; priority?: number }>;
    };

/** PUT /backends/{id} for a single backend with an optional circuit breaker, or a Pool. Reads the result back from the PUT response. */
export async function putBackendForPlane(
  resourceId: string,
  id: string,
  body: ApimBackendPlaneBody,
): Promise<ApimBackendSummary> {
  return withApimGateway(resourceId, async () => {
    const properties: Record<string, unknown> = {};
    if (body.title) properties.title = body.title;
    if (body.description) properties.description = body.description;
    if (body.kind === 'pool') {
      if (!body.members.length) throw new ApimError(400, null, 'A backend pool needs at least one member');
      const base = stripArmBase(apimBase());
      properties.type = 'Pool';
      properties.pool = {
        services: body.members.map((m) => ({
          id: `${base}/backends/${encodeURIComponent(m.name)}`,
          ...(m.weight !== undefined ? { weight: m.weight } : {}),
          ...(m.priority !== undefined ? { priority: m.priority } : {}),
        })),
      };
    } else {
      properties.url = body.url;
      properties.protocol = body.protocol || 'http';
      if (body.resourceId) properties.resourceId = body.resourceId;
      if (body.credentials?.header && Object.keys(body.credentials.header).length) properties.credentials = { header: body.credentials.header };
      if (body.circuitBreaker?.rules.length) properties.circuitBreaker = body.circuitBreaker;
    }
    const res = await apimFetch(`/backends/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ properties }) });
    const j = await readJson<any>(res);
    if (!j) throw new ApimError(404, null, 'PUT apim backend returned null');
    return shapeBackend(j);
  });
}

/**
 * PUT /namedValues/{id} backed by a Key Vault secret. Unlike upsertNamedValue it carries the user-assigned
 * identity (`identityClientId`) APIM must use to read the secret; omit it to use the service's system identity.
 */
export async function putKeyVaultNamedValue(
  resourceId: string,
  id: string,
  body: { displayName: string; secretIdentifier: string; identityClientId?: string; tags?: string[] },
): Promise<ApimNamedValueSummary> {
  return withApimGateway(resourceId, async () => {
    const keyVault: Record<string, string> = { secretIdentifier: body.secretIdentifier };
    if (body.identityClientId) keyVault.identityClientId = body.identityClientId;
    const properties: Record<string, unknown> = { displayName: body.displayName, secret: true, keyVault };
    if (body.tags?.length) properties.tags = body.tags;
    const res = await apimFetch(`/namedValues/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ properties }) });
    const j = await readJson<any>(res);
    if (!j) throw new ApimError(404, null, 'PUT apim namedValue returned null');
    return shapeNamedValue(j);
  });
}

/** GET /apis/{apiId}/diagnostics (read only; enabling diagnostics is a separate, audited write in W4). */
export async function getApiDiagnostics(resourceId: string, apiId: string): Promise<ApimPagedList> {
  return pagedGet(resourceId, `/apis/${encodeURIComponent(apiId)}/diagnostics`, APIM_API);
}
