/**
 * Plan digest (ADR-002 decision 1): SHA-256 over the SEMANTIC facets of every step, the environment
 * fingerprint and the applied-state version. Cosmetic fields (display names, payload bodies, warnings)
 * are not hashed, so renaming a display name does not invalidate a review; changing any facet does.
 */
import { createHash } from 'node:crypto';
import type { FacetValue, PlanKind, PlanStep } from '../types';

/** JSON with object keys sorted at every depth, so equal values hash equal regardless of construction order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

export interface DigestInput {
  gatewayId: string;
  kind: PlanKind;
  ownerKey: string;
  steps: Array<Pick<PlanStep, 'resourceType' | 'name' | 'action' | 'found' | 'facets'>>;
  environmentFingerprint: string;
  appliedVersion: number;
}

export function planDigest(input: DigestInput): string {
  const doc = {
    v: 1,
    gatewayId: input.gatewayId,
    kind: input.kind,
    ownerKey: input.ownerKey,
    environmentFingerprint: input.environmentFingerprint,
    appliedVersion: input.appliedVersion,
    steps: input.steps.map((s) => ({
      resourceType: s.resourceType,
      name: s.name,
      action: s.action,
      found: s.found,
      facets: s.facets as Record<string, FacetValue>,
    })),
  };
  return createHash('sha256').update(canonicalJson(doc)).digest('hex');
}

/** Fingerprint of the environment decision a plan was made under (gateway env x resource env x policy). */
export function environmentFingerprint(parts: { gatewayEnv: string | null; resourceEnv: string | null; requireClassification: boolean }): string {
  return createHash('sha256').update(canonicalJson(parts)).digest('hex').slice(0, 16);
}
