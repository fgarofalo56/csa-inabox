/**
 * API Gateway Plane — runtime readiness of an endpoint for a gateway identity (W2-3).
 *
 * Can THIS principal (the gateway's managed identity) invoke the account's models? Answered from the
 * role definitions' DATA ACTIONS, not from role names, and only as far as the evidence reaches:
 *
 *   ready               an unconditional assignment at the account scope or above grants the data action
 *   narrowerScope       the only grants are below the account (e.g. one project): cannot invoke account-wide
 *   notConfirmed        the only grants carry an ABAC condition we cannot evaluate: three-valued, never "ready"
 *   denied              a deny assignment covers the principal and the data action
 *   noRole              no assignment found (assignments via GROUP membership are not evaluated; said so)
 *   networkUnreachable  public access disabled and no approved private endpoint on the account
 *   unknown             a read failed: nothing is claimed (R7)
 *
 * Reads only. Granting the role is the operator's one-line fix, named exactly in `recommendedRole`.
 */
import { ROLE_READER, actionAllowed, buildMissingRole, type ArmPort } from './preflight';
import { armListPaged, armReason } from './endpoints';
import type { MissingRole } from './types';

const AUTHZ_API = '2022-04-01';

/** The data action a gateway needs to call chat completions on an Azure OpenAI / Foundry account. */
export const INVOKE_DATA_ACTION = 'Microsoft.CognitiveServices/accounts/OpenAI/deployments/chat/completions/action';
export const ROLE_OPENAI_USER = { id: '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd', name: 'Cognitive Services OpenAI User' } as const;

/** The data action APIM's Key Vault named-value reference needs. */
export const SECRET_DATA_ACTION = 'Microsoft.KeyVault/vaults/secrets/getSecret/action';
export const ROLE_KV_SECRETS_USER = { id: '4633458b-17de-408a-b874-0445c86b69e6', name: 'Key Vault Secrets User' } as const;

export type ReadinessState =
  | 'ready' | 'narrowerScope' | 'notConfirmed' | 'denied' | 'noRole' | 'networkUnreachable' | 'unknown';

export type AssignmentRelation = 'direct' | 'inherited' | 'narrower';

export interface AssignmentEvidence {
  scope: string;
  relation: AssignmentRelation;
  roleDefinitionId: string;
  conditional: boolean;
  grantsAction: boolean;
}

export interface ReadinessVerdict {
  state: ReadinessState;
  /** true = may invoke, false = cannot, null = not established. */
  canInvoke: boolean | null;
  reason: string;
  recommendedRole?: MissingRole;
  evidence: AssignmentEvidence[];
  denyChecked: boolean;
  checkedAt: string;
}

interface RawAssignment {
  properties?: { roleDefinitionId?: string; scope?: string; condition?: string | null; principalId?: string };
}
interface RawRoleDefinition {
  properties?: { permissions?: Array<{ dataActions?: string[]; notDataActions?: string[] }> };
}
interface RawDeny {
  properties?: {
    permissions?: Array<{ dataActions?: string[]; notDataActions?: string[] }>;
    principals?: Array<{ id?: string }>;
    excludePrincipals?: Array<{ id?: string }>;
  };
}

const EVERYONE = '00000000-0000-0000-0000-000000000000';
const lc = (s: string): string => s.toLowerCase();

function relationOf(accountScope: string, assignmentScope: string): AssignmentRelation | null {
  const a = lc(accountScope);
  const s = lc(assignmentScope).replace(/\/$/, '') || '/';
  if (s === a) return 'direct';
  if (s === '/' || a.startsWith(`${s}/`)) return 'inherited';
  if (s.startsWith(`${a}/`)) return 'narrower';
  return null;
}

function recommend(role: { id: string; name: string }, scope: string, principalId: string | undefined): MissingRole {
  const m = buildMissingRole(role, scope, principalId);
  // The gateway is a managed identity; the generic builder names ServicePrincipal, which is what ARM accepts for one.
  return m;
}

export interface EvaluateInput {
  /** Scope the grant must cover (the account, or the vault). */
  scope: string;
  principalId: string;
  dataAction: string;
  role: { id: string; name: string };
  /** Account network posture; omit for scopes where the network path is not at issue. */
  network?: { publicNetworkAccess?: string; approvedPrivateEndpoints?: number };
  now?: () => Date;
}

/** Evaluate whether `principalId` holds `dataAction` at `scope`. Reads only; never throws on an ARM failure. */
export async function evaluateDataAccess(arm: ArmPort, i: EvaluateInput): Promise<ReadinessVerdict> {
  const checkedAt = (i.now ?? (() => new Date()))().toISOString();
  const verdict = (v: Omit<ReadinessVerdict, 'checkedAt' | 'evidence' | 'denyChecked'> & Partial<Pick<ReadinessVerdict, 'evidence' | 'denyChecked'>>): ReadinessVerdict =>
    ({ evidence: [], denyChecked: false, ...v, checkedAt });

  if (
    i.network && (i.network.publicNetworkAccess ?? '').toLowerCase() === 'disabled' && (i.network.approvedPrivateEndpoints ?? 0) === 0
  ) {
    return verdict({
      state: 'networkUnreachable', canInvoke: false,
      reason: 'Public network access is disabled on the account and it has no approved private endpoint, so no gateway can reach it. Approve a private endpoint (or enable public access) first.',
    });
  }

  const base = arm.armBase();
  let token: string;
  try { token = await arm.getToken(); } catch (e) {
    return verdict({ state: 'unknown', canInvoke: null, reason: `Could not acquire an ARM token: ${e instanceof Error ? e.message : String(e)}` });
  }
  const recommended = recommend(i.role, i.scope, i.principalId);

  // 1) every assignment of the principal at, above or below the scope
  const filter = encodeURIComponent(`principalId eq '${i.principalId}'`);
  let assignments: RawAssignment[];
  try {
    const r = await armListPaged<RawAssignment>(arm, `${base}${i.scope}/providers/Microsoft.Authorization/roleAssignments?api-version=${AUTHZ_API}&$filter=${filter}`, token);
    if (r.failure) {
      return verdict({ state: 'unknown', canInvoke: null, reason: `Role assignments could not be read completely (${r.failure.reason}). The Console identity needs "${ROLE_READER.name}" at ${i.scope}.` });
    }
    assignments = r.items;
  } catch (e) {
    return verdict({ state: 'unknown', canInvoke: null, reason: `Role assignments could not be read: ${e instanceof Error ? e.message : String(e)}` });
  }

  // 2) role definitions -> data actions
  const defCache = new Map<string, boolean>();
  const evidence: AssignmentEvidence[] = [];
  for (const a of assignments) {
    const roleDefinitionId = a.properties?.roleDefinitionId;
    const scope = a.properties?.scope;
    if (!roleDefinitionId || !scope) continue;
    // a roleDefinitionId comes out of a response body and is concatenated onto the ARM base: it must be an ARM path
    if (!/^\/(subscriptions|providers)\//i.test(roleDefinitionId)) {
      return verdict({ state: 'unknown', canInvoke: null, reason: 'A role assignment carried a role definition id that is not an ARM path; it was not followed.', evidence });
    }
    const relation = relationOf(i.scope, scope);
    if (!relation) continue;
    let grants = defCache.get(lc(roleDefinitionId));
    if (grants === undefined) {
      try {
        const r = await arm.get(`${base}${roleDefinitionId}?api-version=${AUTHZ_API}`, token);
        if (r.status !== 200) {
          return verdict({ state: 'unknown', canInvoke: null, reason: `Role definition ${roleDefinitionId} could not be read (${armReason(r.status, r.body)}).`, evidence });
        }
        const perms = (r.body as RawRoleDefinition)?.properties?.permissions ?? [];
        grants = actionAllowed(perms.map((p) => ({ actions: p.dataActions, notActions: p.notDataActions })), i.dataAction);
      } catch (e) {
        return verdict({ state: 'unknown', canInvoke: null, reason: `Role definition ${roleDefinitionId} could not be read: ${e instanceof Error ? e.message : String(e)}`, evidence });
      }
      defCache.set(lc(roleDefinitionId), grants);
    }
    evidence.push({ scope, relation, roleDefinitionId, conditional: Boolean(a.properties?.condition), grantsAction: grants });
  }

  // 3) deny assignments at the scope (explicit deny beats any grant)
  let denyChecked = false;
  try {
    const r = await armListPaged<RawDeny>(arm, `${base}${i.scope}/providers/Microsoft.Authorization/denyAssignments?api-version=${AUTHZ_API}&$filter=atScope()`, token);
    {
      // a matching deny on any page read is decisive; only a COMPLETE read proves there is none
      denyChecked = !r.failure;
      const denies = r.items;
      const hit = denies.find((x) => {
        const p = x.properties;
        const covers = (p?.principals ?? []).some((q) => q.id && (lc(q.id) === lc(i.principalId) || q.id === EVERYONE));
        const excluded = (p?.excludePrincipals ?? []).some((q) => q.id && lc(q.id) === lc(i.principalId));
        const blocks = actionAllowed((p?.permissions ?? []).map((q) => ({ actions: q.dataActions, notActions: q.notDataActions })), i.dataAction);
        return covers && !excluded && blocks;
      });
      if (hit) {
        return verdict({ state: 'denied', canInvoke: false, reason: 'A deny assignment at this scope blocks the data action for the gateway identity. A role grant cannot override it; remove or exclude the principal in the deny assignment.', evidence, denyChecked });
      }
    }
  } catch {
    denyChecked = false;
  }

  const granting = evidence.filter((e) => e.grantsAction);
  const wide = granting.filter((e) => e.relation !== 'narrower');
  const confirmed = wide.find((e) => !e.conditional);
  if (confirmed && denyChecked) {
    return verdict({ state: 'ready', canInvoke: true, reason: `Role at ${confirmed.relation === 'direct' ? 'the account scope' : 'a parent scope'} grants ${i.dataAction}; no deny assignment names this identity or Everyone (deny assignments targeted at groups are not evaluated).`, evidence, denyChecked });
  }
  if (confirmed && !denyChecked) {
    return verdict({ state: 'notConfirmed', canInvoke: null, reason: 'A role grants the data action, but deny assignments could not be read, so access is not confirmed. Grant the Console identity Reader at the scope.', recommendedRole: undefined, evidence, denyChecked });
  }
  if (wide.length > 0) {
    return verdict({ state: 'notConfirmed', canInvoke: null, reason: 'The only matching assignment carries an ABAC condition, which cannot be evaluated here. Access is not confirmed; add an unconditional assignment or verify with a test call.', recommendedRole: recommended, evidence, denyChecked });
  }
  if (granting.length > 0) {
    return verdict({ state: 'narrowerScope', canInvoke: false, reason: 'The grant is scoped below the account (for example one project), so the gateway cannot invoke account-wide deployments. Assign the role at the account.', recommendedRole: recommended, evidence, denyChecked });
  }
  return verdict({
    state: 'noRole', canInvoke: false,
    reason: 'No role assignment for the gateway identity grants the data action. Assignments made through group membership are not evaluated here.',
    recommendedRole: recommended, evidence, denyChecked,
  });
}

/** Gateway -> endpoint readiness: the identity must invoke models on the account. */
export function assessEndpointReadiness(
  arm: ArmPort,
  ep: { accountScope?: string; publicNetworkAccess?: string; approvedPrivateEndpoints?: number },
  gatewayPrincipalId: string | undefined,
  now?: () => Date,
): Promise<ReadinessVerdict> {
  const at = (now ?? (() => new Date()))().toISOString();
  if (!ep.accountScope) {
    return Promise.resolve({ state: 'unknown', canInvoke: null, reason: 'This endpoint was registered by URL and key; identity-based readiness does not apply.', evidence: [], denyChecked: false, checkedAt: at });
  }
  if (!gatewayPrincipalId) {
    return Promise.resolve({ state: 'unknown', canInvoke: null, reason: 'The gateway has no managed identity principal on record; sync the gateway first.', evidence: [], denyChecked: false, checkedAt: at });
  }
  return evaluateDataAccess(arm, {
    scope: ep.accountScope, principalId: gatewayPrincipalId, dataAction: INVOKE_DATA_ACTION, role: ROLE_OPENAI_USER,
    network: { publicNetworkAccess: ep.publicNetworkAccess, approvedPrivateEndpoints: ep.approvedPrivateEndpoints }, now,
  });
}
