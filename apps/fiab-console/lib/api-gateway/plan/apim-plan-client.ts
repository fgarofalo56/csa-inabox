/**
 * Plan-engine APIM helpers (API Gateway Plane, W2-1). Split out of apim-client.ts (file-size ratchet) with no
 * behaviour change: new functions only, built on apim-client's own transport (apimFetch / readJson / credential).
 *
 * Every helper takes the target gateway's ARM resource id and runs inside withApimGateway, so the plan engine
 * never depends on the LOOM_APIM_* env default.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { armBase, stripArmBase } from '@/lib/azure/cloud-endpoints';
import { resolveSameOriginUrl } from '@/lib/util/same-origin-url';
import {
  APIM_API, ARM_SCOPE, ApimError, apimBase, apimFetch, credential, pagedGet, readJson, shapeBackend, shapeNamedValue, withApimGateway,
  type ApimBackendCredentials, type ApimBackendSummary, type ApimNamedValueSummary, type ApimPagedList,
} from '@/lib/azure/apim-client';

/**
 * Plan engine create steps: every PUT inside `fn` carries `If-None-Match: *` (added by apim-client's apimFetch via
 * createOnlyActive), so a resource created by someone else between the engine's read and its write answers 412
 * instead of being overwritten (ADR-002 decision 4). Not verified live against APIM.
 */
const createOnlyScope = new AsyncLocalStorage<boolean>();
export function withApimCreateOnly<T>(fn: () => Promise<T>): Promise<T> {
  return createOnlyScope.run(true, fn);
}
export const createOnlyActive = (): boolean => createOnlyScope.getStore() === true;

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
