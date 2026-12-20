/** Client helpers for Models -> Register (W2-4). Thin: the API owns every rule, and the key is only ever sent, never kept. */
import { clientFetch } from '@/lib/client-fetch';
import type { ModelEndpointDoc } from '@/lib/api-gateway/registry/endpoints';
import type { ReadinessVerdict } from '@/lib/api-gateway/registry/readiness';
import type { ApiResult } from '../endpoints/api';

export { listEndpoints, listGatewaysForAccess, registerEndpoint, scanCandidates } from '../endpoints/api';

const BASE = '/api/admin/api-gateway';

async function call<T>(path: string, method: string, body?: unknown): Promise<ApiResult<T>> {
  try {
    const url: string = `${BASE}${path}`;
    const res = await clientFetch(url, {
      method,
      cache: 'no-store',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: Boolean(json.ok), status: res.status, data: json.data, error: json.error, code: json.code };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : 'Request failed' };
  }
}

export interface KeyEndpointForm {
  baseUrl: string;
  displayName?: string;
  deployments: string;
  /** Exactly one of these. */
  apiKey?: string;
  credentialSecretUri?: string;
}

export const registerKeyEndpoint = (form: KeyEndpointForm) => call<ModelEndpointDoc>('/endpoints/key', 'POST', form);
export const replaceApiKey = (id: string, apiKey: string) => call<ModelEndpointDoc>(`/endpoints/${encodeURIComponent(id)}/key`, 'POST', { apiKey });
export const getKeyStatus = (id: string, gatewayId: string) =>
  call<{ credential: NonNullable<ModelEndpointDoc['credential']>; vaultReadiness: ReadinessVerdict | null }>(
    `/endpoints/${encodeURIComponent(id)}/key?gatewayId=${encodeURIComponent(gatewayId)}`, 'GET');
