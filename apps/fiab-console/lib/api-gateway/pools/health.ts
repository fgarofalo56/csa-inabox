/**
 * Pool health and suggested pools (W7-2).
 *
 * Health is computed from `loom-attempt` traces (telemetry/attempts.ts). No traces is `noData`: a pool nobody
 * called, or a workspace that is not receiving traces, must never read as a healthy pool with zero failures.
 * Suggestions are advisory and read-only: they name endpoints that already host the same deployment.
 */
import type { AttemptRecord } from '../telemetry/attempts';
import { capacityOf, isBatchSku } from './validate';
import type { CapacityType, DeploymentFacts, EndpointFacts, ModelPoolDoc, PoolRouting } from './types';

export interface MemberHealth {
  member: string;
  attempts: number;
  throttled: number;
  serverErrors: number;
}

export type PoolHealth =
  | { state: 'noData'; windowHours: number; reason: string }
  | {
      state: 'healthy' | 'degraded' | 'failing';
      windowHours: number;
      requests: number;
      attempts: number;
      /** Requests that needed more than one attempt. */
      failedOver: number;
      /** Requests whose last attempt was not a 2xx. */
      finalFailures: number;
      byMember: MemberHealth[];
      /** Attempts whose trace could not name a member. */
      unattributed: number;
    };

/** A pool is `failing` when at least this share of requests ended in a non-2xx, `degraded` on any failure or this share of failovers. */
export const FAILING_SHARE = 0.5;
export const DEGRADED_FAILOVER_SHARE = 0.2;

export function computePoolHealth(records: AttemptRecord[], windowHours: number): PoolHealth {
  if (records.length === 0) {
    return { state: 'noData', windowHours, reason: `No loom-attempt traces in the last ${windowHours} h. The pool may not have been called, or the gateway may not be sending traces to Log Analytics.` };
  }
  const requests = new Map<string, AttemptRecord[]>();
  records.forEach((r, i) => {
    const key = r.correlationId ?? `row-${i}`;
    const list = requests.get(key);
    if (list) list.push(r); else requests.set(key, [r]);
  });
  let failedOver = 0;
  let finalFailures = 0;
  for (const attempts of requests.values()) {
    const last = attempts.reduce((a, b) => (b.n > a.n ? b : a));
    if (last.n > 1) failedOver++;
    if (last.status < 200 || last.status >= 300) finalFailures++;
  }
  const members = new Map<string, MemberHealth>();
  let unattributed = 0;
  for (const r of records) {
    if (!r.member) { unattributed++; continue; }
    const m = members.get(r.member) ?? { member: r.member, attempts: 0, throttled: 0, serverErrors: 0 };
    m.attempts++;
    if (r.status === 429) m.throttled++;
    if (r.status >= 500) m.serverErrors++;
    members.set(r.member, m);
  }
  const n = requests.size;
  const state = finalFailures / n >= FAILING_SHARE ? 'failing' : finalFailures > 0 || failedOver / n >= DEGRADED_FAILOVER_SHARE ? 'degraded' : 'healthy';
  return {
    state, windowHours, requests: n, attempts: records.length, failedOver, finalFailures, unattributed,
    byMember: [...members.values()].sort((a, b) => a.member.localeCompare(b.member)),
  };
}

export interface PoolSuggestion {
  publicName: string;
  model?: string;
  endpointIds: string[];
  routing: PoolRouting;
  reason: string;
}

/**
 * Suggest pools from deployments already registered: the same deployment name serving the same model on at least TWO
 * different endpoints, with no existing pool that already covers it. One endpoint never yields a suggestion. Batch
 * deployments are excluded (they cannot serve live requests), as are key-authenticated endpoints (not poolable yet).
 */
export function suggestPools(
  endpoints: EndpointFacts[],
  deployments: DeploymentFacts[],
  pools: Array<Pick<ModelPoolDoc, 'publicName' | 'members'>>,
): PoolSuggestion[] {
  const eligible = new Map(endpoints.filter((e) => e.auth === 'entra').map((e) => [e.id, e]));
  const groups = new Map<string, DeploymentFacts[]>();
  for (const d of deployments) {
    if (!eligible.has(d.endpointId) || isBatchSku(d.skuName)) continue;
    const key = `${d.name.toLowerCase()}|${(d.model ?? '').toLowerCase()}`;
    const list = groups.get(key);
    if (list) list.push(d); else groups.set(key, [d]);
  }
  const out: PoolSuggestion[] = [];
  for (const list of groups.values()) {
    const ids = [...new Set(list.map((d) => d.endpointId))].sort();
    if (ids.length < 2) continue;
    const name = list[0].name;
    const covered = pools.some((p) => p.publicName.toLowerCase() === name.toLowerCase() && ids.every((id) => p.members.some((m) => m.endpointId === id)));
    if (covered) continue;
    const caps: CapacityType[] = list.map((d) => capacityOf(d.skuName));
    const hasPtu = caps.includes('ptu');
    out.push({
      publicName: name,
      ...(list[0].model ? { model: list[0].model } : {}),
      endpointIds: ids,
      routing: hasPtu ? 'preferential' : 'breaker',
      reason: hasPtu
        ? `"${name}" is deployed on ${ids.length} endpoints and at least one is provisioned throughput: a preferential pool uses it first and overflows to pay-as-you-go.`
        : `"${name}" is deployed on ${ids.length} endpoints: a balanced pool spreads load and skips an endpoint that is throttling.`,
    });
  }
  return out.sort((a, b) => a.publicName.localeCompare(b.publicName));
}
