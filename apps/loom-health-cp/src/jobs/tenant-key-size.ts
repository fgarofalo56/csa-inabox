// Per-tenant CMK key size (#5691).
//
// Every tenant gets its own 4 RSA-HSM keys (tenant.bicep, ADR-012); only their SIZE varies. An RSA-HSM 3072 key bills
// as a Key Vault "Advanced" HSM key ($5 per key-month list), an RSA-HSM 2048 key at the standard HSM price ($1), and
// a key is billed for the month it is created in even when it is deleted that day. Measured 2026-12-10 on dev01: the
// daily "Premium HSM-protected Advanced Key" quantity equals 4 x that day's tenant creates, and about 90% of the
// creates are probe tenants that are destroyed within the run.
//
// So: 2048 ONLY for a synthetic probe tenant on the Commercial cloud. Every real tenant, and every tenant on GCC,
// GCC-High, IL5 or DoD, keeps 3072. tenant.bicep applies the size at key creation only (the keys PUT is
// create-if-not-exist), so this never changes an existing tenant's key.
//
// The synthetic prefixes live in synthetic-tenant-prefixes.json, the ONE list shared with the LHDS tooling
// (scripts/measure/health/synthetic-tenant.mjs imports the same file). Do not transcribe it.

import prefixes from './synthetic-tenant-prefixes.json' with { type: 'json' };
import type { StampDoc } from '../registry/types.js';

export const SYNTHETIC_PREFIXES: readonly string[] = prefixes;
export const SYNTHETIC_TENANT_RE = new RegExp(`^(?:${SYNTHETIC_PREFIXES.join('|')})[0-9]{12}$`);
export const isSyntheticTenant = (id: string): boolean => SYNTHETIC_TENANT_RE.test(id);

/** The size every real tenant and every sovereign-cloud tenant gets (the tenant.bicep default). */
export const TENANT_KEY_BITS = 3072;
/** Synthetic probe tenants on Commercial only. */
export const PROBE_TENANT_KEY_BITS = 2048;

export function tenantKeySize(cloud: StampDoc['cloud'], tenantId: string): number {
  return cloud === 'commercial' && isSyntheticTenant(tenantId) ? PROBE_TENANT_KEY_BITS : TENANT_KEY_BITS;
}
