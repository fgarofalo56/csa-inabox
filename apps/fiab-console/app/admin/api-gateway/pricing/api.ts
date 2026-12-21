/** Client helpers for the Pricing page. The API owns matching and validation. */
import { clientFetch } from '@/lib/client-fetch';
import type { GatewayCloud } from '@/lib/api-gateway/registry/types';
import type { PriceRow, PriceSource } from '@/lib/api-gateway/pricing/types';
import type { DeploymentPrice } from '@/lib/api-gateway/pricing/unpriced';

const BASE = '/api/admin/api-gateway/pricing';

export interface ApiResult<T> { ok: boolean; status: number; data?: T; error?: string }
export interface PricingData { readDate: string; currency: string; sources: PriceSource[]; prices: PriceRow[]; overrides: Record<string, GatewayCloud> }
export interface UnpricedData { deployments: DeploymentPrice[]; at: string }

export async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<ApiResult<T>> {
  try {
    const url: string = `${BASE}${path}`;
    const res = await clientFetch(url, {
      method: init?.method ?? 'GET',
      cache: 'no-store',
      headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: Boolean(json.ok), status: res.status, data: json.data, error: json.error };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : 'Request failed' };
  }
}
