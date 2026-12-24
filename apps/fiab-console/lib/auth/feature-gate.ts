/**
 * Phase 2 — Fabric-style feature-permission gate.
 *
 * Used by every BFF route + every server-rendered admin page to decide
 * whether the calling user is entitled to the surface they're invoking.
 * The check happens on every request — there is NO client-side cache
 * that could leak past a permission revoke.
 *
 * Algorithm:
 *   1. Resolve the caller's principal set: { user oid } ∪ groups[].
 *   2. Resolve the capability id from the route (editor type / admin
 *      page) + walk its ancestors (workload, domain).
 *   3. Look up any FeatureGrant rows in the tenant's
 *      feature-permissions container that match ANY of the principal ids
 *      and ANY of the capability ancestors.
 *   4. If at least one row has role >= 'Reader', allow.  Otherwise 403.
 *
 * Tenant admins (members of the tenant-bootstrap admin group set via
 * env var LOOM_TENANT_ADMIN_GROUP_ID) bypass the gate — they always
 * have full Admin on every capability so they can configure access
 * out of an empty state.
 *
 * Per .claude/rules/no-vaporware.md — this is real Cosmos lookup; no
 * mocked allow-list.
 */
import { NextResponse } from 'next/server';
import { featurePermissionsContainer } from '@/lib/azure/cosmos-client';
import { type SessionPayload, tenantScopeId } from './session';
import { ancestorIds, getCapability } from './feature-catalog';
import {
  deviceCodeAdminRefusal,
  isAdminTierCapability,
  isDeviceCodeSession,
  INTERACTIVE_SIGN_IN_REQUIRED_REASON,
} from './device-code-policy';

export type FeatureRole = 'Reader' | 'Contributor' | 'Admin';

const ROLE_ORDER: Record<FeatureRole, number> = { Reader: 1, Contributor: 2, Admin: 3 };

export interface FeatureGrant {
  id: string;
  tenantId: string;
  capabilityId: string;
  principalId: string;
  principalType: 'user' | 'group';
  principalDisplayName?: string;
  principalUpn?: string;
  role: FeatureRole;
  grantedBy: string;
  grantedAt: string;
}

export interface GateResult {
  allow: boolean;
  /** Highest matched role; 'Admin' when tenant-admin bypass triggered. */
  role?: FeatureRole;
  /** Which capability id was matched (might be the requested id OR an ancestor). */
  matchedCapability?: string;
  /** Diagnostic — populated when allow===false. */
  reason?: string;
}

export function tenantAdminGroupIds(): string[] {
  const raw = process.env.LOOM_TENANT_ADMIN_GROUP_ID || '';
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Tenant admin = caller is in the LOOM_TENANT_ADMIN_GROUP_ID group OR
 * the caller's oid matches LOOM_TENANT_ADMIN_OID (single-user
 * bootstrap). Tenant admins bypass all permission checks.
 *
 * A session from the CLI / VS Code device-code sign-in is NEVER a tenant admin
 * (operator decision 2026-09-30, lib/auth/device-code-policy.ts). Every live
 * tenant-admin check derives its standing from this function, so every bypass
 * and tenant-admin tier check built on it refuses such a session. (The oid-only
 * `isDomainTenantAdmin` in lib/azure/domain-hierarchy.ts is a second derivation
 * with NO production caller; if one is ever added it must take the session.) */
export function isTenantAdmin(session: SessionPayload): boolean {
  if (isDeviceCodeSession(session)) return false;
  const adminGroups = tenantAdminGroupIds();
  if (adminGroups.length > 0 && session.claims.groups?.some((g) => adminGroups.includes(g))) return true;
  const bootstrapOid = process.env.LOOM_TENANT_ADMIN_OID;
  if (bootstrapOid && session.claims.oid === bootstrapOid) return true;
  return false;
}

/** Check whether the session is entitled to a capability. */
export async function checkCapability(
  session: SessionPayload,
  capabilityId: string,
  requiredRole: FeatureRole = 'Reader',
): Promise<GateResult> {
  // Device-code sessions never hold an admin-tier capability, whatever grants exist.
  if (isDeviceCodeSession(session) && isAdminTierCapability(capabilityId, requiredRole)) {
    return { allow: false, reason: INTERACTIVE_SIGN_IN_REQUIRED_REASON };
  }
  // Tenant admin bypass.
  if (isTenantAdmin(session)) {
    return { allow: true, role: 'Admin', matchedCapability: capabilityId };
  }

  const principalIds = [session.claims.oid, ...(session.claims.groups || [])];
  const capabilityChain = ancestorIds(capabilityId);
  // If the requested capability isn't in our static catalog and has no
  // ancestors, fall back to a single-id lookup.
  const effectiveChain = capabilityChain.length > 0 ? capabilityChain : [capabilityId];

  // Feature grants are TENANT-shared (rel-T11): partition by the Entra tenant id
  // (`tid`) so a grant an admin writes for a user resolves for that grantee (both
  // share the tenant). Falls back to `oid` when `tid` is absent (pre-rel-T11
  // sessions / single-operator bootstrap) — identical to the legacy behavior.
  const tenantId = tenantScopeId(session);
  try {
    const c = await featurePermissionsContainer();
    const { resources } = await c.items
      .query<FeatureGrant>({
        query: `SELECT * FROM c WHERE c.tenantId = @t
                AND ARRAY_CONTAINS(@caps, c.capabilityId)
                AND ARRAY_CONTAINS(@principals, c.principalId)`,
        parameters: [
          { name: '@t', value: tenantId },
          { name: '@caps', value: effectiveChain },
          { name: '@principals', value: principalIds },
        ],
      }, { partitionKey: tenantId })
      .fetchAll();

    if (!resources.length) {
      return {
        allow: false,
        reason: `No grant for capability ${capabilityId} on principals [${principalIds.join(', ')}].`,
      };
    }

    // Pick the highest-priority role that satisfies the requirement.
    let best: FeatureGrant | undefined;
    for (const g of resources) {
      if (ROLE_ORDER[g.role] >= ROLE_ORDER[requiredRole]) {
        if (!best || ROLE_ORDER[g.role] > ROLE_ORDER[best.role]) best = g;
      }
    }
    if (!best) {
      return {
        allow: false,
        role: resources[0]?.role,
        reason: `Caller has role ${resources[0]?.role} on ${capabilityId}, requires ${requiredRole}.`,
      };
    }
    return { allow: true, role: best.role, matchedCapability: best.capabilityId };
  } catch (e: any) {
    // Cosmos error — fail closed (return 403) with a structured reason.
    return {
      allow: false,
      reason: `feature-gate Cosmos lookup failed: ${e?.message || String(e)}`,
    };
  }
}

/** Convenience gate for tenant-admin-only BFF routes.
 *
 * Use on surfaces that administer ORG-WIDE / SHARED-TENANT state where the
 * per-user Cosmos self-scoping (`tenantId == oid`) gives ZERO protection —
 * e.g. Microsoft Purview scans/sources/glossary, MIP sensitivity-label
 * policies, and DLP policies. Those backends hit the shared M365/Purview
 * tenant via the Console UAMI's app-level roles, so a session-only check would
 * let ANY authenticated user read + mutate estate-wide policy.
 *
 * Returns null when the caller is a tenant admin (so the handler proceeds), or
 * a structured honest-gate 403 (naming the exact bootstrap remediation) when
 * not. Synchronous — `isTenantAdmin` is a claims-only check, no Cosmos round
 * trip. Mirrors `enforceCapability`'s contract for the admin-tier case.
 *
 * `refusal` (optional) replaces the envelope's `reason` and/or `remediation`
 * text for a route whose admin-only verb is NOT label / DLP / Purview policy,
 * so the 403 a caller renders describes the surface it actually hit (#4619).
 * The status, `error`, `code: 'admin_only'`, `gateId` and `bootstrapEnv`
 * fields are unchanged, and omitting it keeps the body byte-identical. */
export interface TenantAdminRefusal {
  reason?: string;
  remediation?: string;
}

export function requireTenantAdmin(
  session: SessionPayload | null,
  refusal?: TenantAdminRefusal,
): NextResponse | null {
  if (!session) return NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 });
  if (isDeviceCodeSession(session)) return deviceCodeAdminRefusal();
  if (isTenantAdmin(session)) return null;
  return NextResponse.json(
    {
      ok: false,
      error: 'forbidden',
      code: 'admin_only',
      reason:
        refusal?.reason ??
        'This surface administers org-wide / shared-tenant policy (sensitivity labels, ' +
        'DLP, Purview) and is restricted to tenant admins.',
      remediation:
        refusal?.remediation ??
        'Ask an existing tenant admin to grant your account (or a group you belong ' +
        'to) the Admin role at /admin/permissions. If NO ONE in the tenant can open ' +
        'that page either, this deployment shipped without a bootstrap-admin ' +
        'binding — a DEPLOY defect, not a setting to change here: re-run the deploy ' +
        'supplying loomTenantAdminGroupId (wired from the FIAB_ADMIN_GROUP_ID repo ' +
        'variable), which is what renders LOOM_TENANT_ADMIN_GROUP_ID on the console. ' +
        'Per auto-bind-by-default.md §5 the platform produces that value; you are ' +
        'not expected to set it by hand. See /admin/gates → bootstrap-admin.',
      gateId: 'bootstrap-admin',
      bootstrapEnv: { oid: 'LOOM_TENANT_ADMIN_OID', group: 'LOOM_TENANT_ADMIN_GROUP_ID' },
    },
    { status: 403 },
  );
}

/** Convenience helper for BFF route handlers — call at the top of a
 * route to enforce the capability.  Returns null when allowed (so the
 * handler can proceed), or a NextResponse 403 when blocked. */
export async function enforceCapability(
  session: SessionPayload | null,
  capabilityId: string,
  requiredRole: FeatureRole = 'Reader',
): Promise<NextResponse | null> {
  if (!session) return NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 });
  if (isDeviceCodeSession(session) && isAdminTierCapability(capabilityId, requiredRole)) {
    return deviceCodeAdminRefusal();
  }
  const r = await checkCapability(session, capabilityId, requiredRole);
  if (r.allow) return null;
  const cap = getCapability(capabilityId);
  return NextResponse.json(
    {
      ok: false,
      error: 'forbidden',
      capability: capabilityId,
      capabilityName: cap?.name,
      requiredRole,
      reason: r.reason,
      remediation:
        `Ask an existing tenant admin to grant your account (or a group you belong to) ` +
        `at least the ${requiredRole} role on '${cap?.name || capabilityId}' at ` +
        '/admin/permissions. If NO ONE in the tenant can open that page either, this ' +
        'deployment shipped without a bootstrap-admin binding — a DEPLOY defect, not a ' +
        'setting to change here: re-run the deploy supplying loomTenantAdminGroupId ' +
        '(wired from the FIAB_ADMIN_GROUP_ID repo variable), which is what renders ' +
        'LOOM_TENANT_ADMIN_GROUP_ID on the console. Per auto-bind-by-default.md §5 the ' +
        'platform produces that value; you are not expected to set it by hand. ' +
        'See /admin/gates → bootstrap-admin.',
      gateId: 'bootstrap-admin',
      bootstrapEnv: { oid: 'LOOM_TENANT_ADMIN_OID', group: 'LOOM_TENANT_ADMIN_GROUP_ID' },
    },
    { status: 403 },
  );
}
