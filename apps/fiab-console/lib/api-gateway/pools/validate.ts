/**
 * Pool validation (W7-1). Pure: the same function runs when a pool is created and again when its plan is
 * built, so a deployment that turned into a batch deployment (or vanished) after creation cannot slip in.
 *
 * Every refusal names the value that caused it, so the operator can fix it without reading a log (R6).
 */
import { slugify } from '../policy/common';
import { assessDeployment } from '../shapes/assess';
import type { ApiShape } from '../shapes/types';
import {
  POOL_LIMITS, type BreakerPreset, type CapacityType, type DeploymentFacts, type EndpointFacts, type ModelPoolDoc, type PoolMember, type PoolRouting,
} from './types';

/** SKU names that mean provisioned throughput (PTU). Matched on the SKU name, never on the deployment name. */
export function capacityOf(skuName: string | undefined): CapacityType {
  if (!skuName) return 'unknown';
  const s = skuName.toLowerCase();
  if (s.includes('provisioned')) return 'ptu';
  return 'standard';
}

/** `GlobalBatch` and `DataZoneBatch` deployments serve the asynchronous batch API only; they cannot answer a live request. */
export const isBatchSku = (skuName: string | undefined): boolean => (skuName ?? '').toLowerCase().includes('batch');

export interface PoolInput {
  displayName?: unknown;
  gatewayId?: unknown;
  routing?: unknown;
  breakerPreset?: unknown;
  publicName?: unknown;
  members?: unknown;
}

export interface ValidatedPool {
  displayName: string;
  slug: string;
  gatewayId: string;
  shape: ApiShape;
  routing: PoolRouting;
  breakerPreset: BreakerPreset;
  publicName: string;
  members: PoolMember[];
  warnings: string[];
}

export type PoolValidation = { ok: true; value: ValidatedPool } | { ok: false; code: string; error: string };

const refuse = (code: string, error: string): PoolValidation => ({ ok: false, code, error });
const ROUTINGS: PoolRouting[] = ['breaker', 'preferential', 'linear'];
const PRESETS: BreakerPreset[] = ['throttling', 'throttlingAndErrors'];

export interface PoolLookup {
  endpoints: Map<string, EndpointFacts>;
  /** key: `${endpointId}|${deploymentName.toLowerCase()}` */
  deployments: Map<string, DeploymentFacts>;
}

export const deploymentKey = (endpointId: string, name: string): string => `${endpointId}|${name.toLowerCase()}`;

export function validatePool(input: PoolInput, lookup: PoolLookup): PoolValidation {
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!displayName) return refuse('invalid_name', 'displayName is required.');
  let slug: string;
  try { slug = slugify(displayName); } catch { return refuse('invalid_name', `displayName "${displayName.slice(0, 60)}" has no letters or digits to build a name from.`); }
  const gatewayId = typeof input.gatewayId === 'string' ? input.gatewayId.trim() : '';
  if (!gatewayId) return refuse('gateway_required', 'gatewayId must name a registered gateway.');
  const routing = (input.routing ?? 'breaker') as PoolRouting;
  if (!ROUTINGS.includes(routing)) return refuse('invalid_routing', `routing must be one of ${ROUTINGS.join(', ')}.`);
  const breakerPreset = (input.breakerPreset ?? 'throttling') as BreakerPreset;
  if (!PRESETS.includes(breakerPreset)) return refuse('invalid_preset', `breakerPreset must be one of ${PRESETS.join(', ')}.`);
  const publicName = typeof input.publicName === 'string' ? input.publicName.trim() : '';
  // The name lands in a URL path (azureOpenAi), a request body field and a C# string literal in trace expressions.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(publicName)) {
    return refuse('invalid_public_name', 'publicName must be the deployment name every member carries: letters, digits, . _ - (at most 64 characters).');
  }
  if (!Array.isArray(input.members)) return refuse('invalid_members', 'members must be a list of { endpointId, deployment }.');
  const raw = input.members as Array<Record<string, unknown>>;
  if (raw.length < POOL_LIMITS.minMembers) return refuse('too_few_members', `A pool needs at least ${POOL_LIMITS.minMembers} members; ${raw.length} given. One endpoint needs no pool.`);
  const cap = routing === 'linear' ? POOL_LIMITS.linearMaxMembers : POOL_LIMITS.backendPoolMaxMembers;
  if (raw.length > cap) {
    return refuse('too_many_members', `A ${routing} pool takes at most ${cap} members; ${raw.length} given.${routing === 'linear' ? ' Linear pools try each member in turn, so the attempt count is bounded.' : ''}`);
  }

  const warnings: string[] = [];
  const members: PoolMember[] = [];
  const seenEndpoints = new Set<string>();
  let shape: ApiShape | undefined;
  for (const [i, m] of raw.entries()) {
    const endpointId = typeof m.endpointId === 'string' ? m.endpointId : '';
    const deployment = typeof m.deployment === 'string' ? m.deployment.trim() : '';
    const where = `Member ${i + 1}`;
    const ep = lookup.endpoints.get(endpointId);
    if (!ep) return refuse('endpoint_not_registered', `${where}: endpoint "${endpointId}" is not registered. Register it under Models, then add it here.`);
    if (ep.auth === 'key') {
      return refuse('key_endpoint_unsupported', `${where}: ${ep.displayName} is registered with an API key. Each pool member would need its own backend credential, which this release does not write; register the account by resource id (Microsoft Entra) to use it in a pool.`);
    }
    if (seenEndpoints.has(endpointId)) {
      return refuse('duplicate_endpoint', `${where}: ${ep.displayName} is already a member. A pool spreads one model over different endpoints; two deployments on one endpoint share its quota.`);
    }
    seenEndpoints.add(endpointId);
    if (deployment.toLowerCase() !== publicName.toLowerCase()) {
      return refuse('deployment_name_mismatch', `${where}: deployment "${deployment}" must be named "${publicName}" like every other member. A backend pool sends one request to any member, so the deployment name in the request has to exist on all of them.`);
    }
    const dep = lookup.deployments.get(deploymentKey(endpointId, deployment));
    if (!dep && !(ep.declaredDeployments ?? []).some((d) => d.toLowerCase() === deployment.toLowerCase())) {
      return refuse('deployment_not_found', `${where}: ${ep.displayName} has no deployment named "${deployment}" in the last read. Re-read the endpoint's deployments under Models, then retry.`);
    }
    if (isBatchSku(dep?.skuName)) {
      return refuse('batch_deployment', `${where}: deployment "${deployment}" on ${ep.displayName} is a batch deployment (${dep?.skuName}). Batch deployments answer the asynchronous batch API only and cannot serve live requests, so they cannot be pool members.`);
    }
    const a = assessDeployment({ deploymentName: deployment, modelName: dep?.model ?? deployment, modelFormat: dep?.format, endpoint: ep.baseUrl });
    if (!a.ok) return refuse('not_publishable', `${where}: ${a.reason}`);
    if (shape && shape !== a.shape) {
      return refuse('mixed_shapes', `${where}: ${ep.displayName} serves the ${a.shape} API shape but earlier members use ${shape}. A pool serves one vendor through one shape.`);
    }
    shape = a.shape;
    const capacity = capacityOf(dep?.skuName);
    if (capacity === 'unknown') warnings.push(`${where}: the capacity type of "${deployment}" on ${ep.displayName} could not be read, so it is treated as pay-as-you-go.`);
    const weight = typeof m.weight === 'number' ? m.weight : 1;
    if (!Number.isInteger(weight) || weight < 1 || weight > POOL_LIMITS.maxWeight) {
      return refuse('invalid_weight', `${where}: weight must be a whole number from 1 to ${POOL_LIMITS.maxWeight}; got ${String(m.weight)}.`);
    }
    // Preferential: PTU first. Linear: the order given. Breaker: one tier.
    const priority = routing === 'preferential' ? (capacity === 'ptu' ? 1 : 2) : routing === 'linear' ? i + 1 : 1;
    members.push({ endpointId, deployment: dep?.name ?? deployment, priority, weight, capacity });
  }
  if (routing === 'preferential' && !members.some((m) => m.capacity === 'ptu')) {
    warnings.push('No member is a provisioned-throughput (PTU) deployment, so every member shares one priority tier and this pool routes like a balanced pool.');
  }
  if (routing === 'preferential' && members.every((m) => m.capacity === 'ptu')) {
    warnings.push('Every member is a PTU deployment, so there is no pay-as-you-go overflow tier.');
  }
  return { ok: true, value: { displayName, slug, gatewayId, shape: shape as ApiShape, routing, breakerPreset, publicName, members, warnings } };
}
