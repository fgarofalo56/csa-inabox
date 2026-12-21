/** Client helpers for Pools (W7-1, W7-2). Thin: the API owns every rule. */
import { clientFetch } from '@/lib/client-fetch';
import type { PoolHealth, PoolSuggestion } from '@/lib/api-gateway/pools/health';
import type { ModelPoolDoc } from '@/lib/api-gateway/pools/types';
import type { ModelEndpointDoc } from '@/lib/api-gateway/registry/endpoints';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import type { PlanDoc, RunDoc } from '@/lib/api-gateway/types';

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

export interface PoolCreateBody {
  displayName: string;
  gatewayId: string;
  routing: string;
  breakerPreset: string;
  publicName: string;
  members: Array<{ endpointId: string; deployment: string }>;
}

export const listPools = () => call<{ pools: ModelPoolDoc[] }>('/pools');
export const listGateways = () => call<{ gateways: GatewayDoc[] }>('/gateways');
export const listEndpoints = () => call<{ endpoints: ModelEndpointDoc[] }>('/endpoints');
export const listSuggestions = () => call<{ suggestions: PoolSuggestion[]; endpoints: number }>('/pools/suggestions');
export const createPool = (body: PoolCreateBody) => call<{ pool: ModelPoolDoc; warnings: string[] }>('/pools', { method: 'POST', body });
export const removePool = (id: string) => call<{ id: string }>(`/pools/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const planPool = (id: string, mode: 'present' | 'absent') => call<{ plan: PlanDoc }>(`/pools/${encodeURIComponent(id)}/plan`, { method: 'POST', body: { mode } });
export const applyPool = (id: string, planId: string, reviewedDigest: string) =>
  call<{ pool: ModelPoolDoc; run: RunDoc }>(`/pools/${encodeURIComponent(id)}/apply`, { method: 'POST', body: { planId, reviewedDigest } });
export const getHealth = (id: string, hours = 24) =>
  call<{ health: PoolHealth; skipped: number; truncated: boolean }>(`/pools/${encodeURIComponent(id)}/health?hours=${hours}`);
