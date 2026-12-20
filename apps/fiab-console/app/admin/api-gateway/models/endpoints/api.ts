/** Client helpers for Models -> Endpoints (W2-3). Thin: the API owns every rule. */
import { clientFetch } from '@/lib/client-fetch';
import type { EndpointScanResult, ModelEndpointDoc, ObservedModelDeploymentDoc } from '@/lib/api-gateway/registry/endpoints';
import type { ReadinessVerdict } from '@/lib/api-gateway/registry/readiness';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';

const BASE = '/api/admin/api-gateway';

export interface ApiResult<T> { ok: boolean; status: number; data?: T; error?: string; code?: string }

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<ApiResult<T>> {
  try {
    // Computed URL (wide `string`) passes clientFetch's route check by design; the R17 guard matches the literal prefix in BASE.
    const url: string = `${BASE}${path}`;
    const res = await clientFetch(url, {
      method: init?.method ?? 'GET',
      cache: 'no-store',
      headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: Boolean(json.ok), status: res.status, data: json.data, error: json.error, code: json.code };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : 'Request failed' };
  }
}

export const listEndpoints = () => call<{ endpoints: ModelEndpointDoc[] }>('/endpoints');
export const listGatewaysForAccess = () => call<{ gateways: GatewayDoc[] }>('/gateways');
export const scanCandidates = () => call<EndpointScanResult>('/endpoints/candidates');
export const registerEndpoint = (resourceId: string, displayName?: string) =>
  call<ModelEndpointDoc>('/endpoints', { method: 'POST', body: { resourceId, displayName } });
export const getEndpoint = (id: string) =>
  call<{ endpoint: ModelEndpointDoc; deployments: ObservedModelDeploymentDoc[] }>(`/endpoints/${encodeURIComponent(id)}`);
export const syncEndpoint = (id: string) => call<ModelEndpointDoc>(`/endpoints/${encodeURIComponent(id)}/sync`, { method: 'POST' });
export const removeEndpoint = (id: string) => call<{ id: string }>(`/endpoints/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const getReadiness = (id: string, gatewayId: string) =>
  call<{ gatewayId: string; verdict: ReadinessVerdict }>(`/endpoints/${encodeURIComponent(id)}/readiness?gatewayId=${encodeURIComponent(gatewayId)}`);
