/** Client helpers for the Cost centers pages. Thin: the API owns every rule (code, deletion blockers, revocation). */
import { clientFetch } from '@/lib/client-fetch';
import type { CostCenterDoc } from '@/lib/api-gateway/cost-centers/types';

const BASE = '/api/admin/api-gateway/cost-centers';

export interface ApiResult<T> { ok: boolean; status: number; data?: T; error?: string; code?: string; reasons?: string[] }
export interface ListData { centers: CostCenterDoc[]; defaultCostCenterId: string }
export interface RevokeData { costCenter: CostCenterDoc; revoke: { revoked: number; pending: number; grantsAvailable: boolean } }

export async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<ApiResult<T>> {
  try {
    // A computed URL (wide `string`) passes clientFetch's route check by design (same as the settings api.ts).
    const url: string = `${BASE}${path}`;
    const res = await clientFetch(url, {
      method: init?.method ?? 'GET',
      cache: 'no-store',
      headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: Boolean(json.ok), status: res.status, data: json.data, error: json.error, code: json.code, reasons: json.reasons };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : 'Request failed' };
  }
}

export const listCenters = () => call<ListData>('');
export const getCenter = (id: string) => call<{ costCenter: CostCenterDoc }>(`/${encodeURIComponent(id)}`);
