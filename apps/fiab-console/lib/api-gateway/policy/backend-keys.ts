/**
 * API Gateway Plane - the `<backend>-key` named-value plan step (W2-4).
 *
 * A key-authenticated backend reaches APIM as a NAMED VALUE that REFERENCES the Key Vault secret by its
 * versionless identifier. The plan carries the identifier and nothing else: no key, no inline value (the
 * engine's namedValue handler also refuses `secret` + `value`). Publications (W2c) register this
 * contributor on their registry and take the named-value id from the first step, which has the lowest
 * rank (100) so it exists before the backend and the policy fragment that reference `{{id}}`.
 *
 * Adds a contributor only: the plan engine is consumed, not changed.
 */
import type { ApimClientLike, StepContributor, StepRegistry } from '../plan/registry';
import type { DesiredResource } from '../types';
import { PLANE_PREFIX, slugify } from './common';

export const BACKEND_KEY_CONTRIBUTOR_ID = 'backend-key';

export interface BackendKeyInput {
  /** Backend name or endpoint display name; reduced to a slug. */
  backend: string;
  /** Versionless Key Vault secret identifier of the stored key. */
  secretIdentifier: string;
  /** Client id of the user-assigned identity APIM reads the secret with; omit for the system identity. */
  identityClientId?: string;
}

/** `loom-<backend>-key`: the named-value id a backend/policy refers to as `{{loom-<backend>-key}}`. */
export const backendKeyNamedValueId = (backend: string): string => `${PLANE_PREFIX}-${slugify(backend)}-key`;

const SECRET_ID_RE = /^https:\/\/[a-z0-9-]{3,24}\.[a-z0-9.-]+\/secrets\/[A-Za-z0-9-]{1,127}$/;

export function backendKeyStep(input: BackendKeyInput): DesiredResource {
  // Versionless on purpose: a pinned version would make Replace API key need a re-publish.
  if (!SECRET_ID_RE.test(input.secretIdentifier)) {
    throw new Error('A backend key must reference a versionless Key Vault secret identifier (https://<vault>/secrets/<name>).');
  }
  const name = backendKeyNamedValueId(input.backend);
  return {
    resourceType: 'namedValue',
    name,
    displayName: name,
    // The identifier is not a secret; the key text is never part of a plan, a facet or a digest.
    facets: { secretIdentifier: input.secretIdentifier, secret: true, ...(input.identityClientId ? { identityClientId: input.identityClientId } : {}) },
    payload: {
      displayName: name,
      secret: true,
      keyVault: { secretIdentifier: input.secretIdentifier, ...(input.identityClientId ? { identityClientId: input.identityClientId } : {}) },
      tags: ['loom-managed'],
    },
  };
}

export const backendKeyContributor: StepContributor = {
  id: BACKEND_KEY_CONTRIBUTOR_ID,
  contribute: (input) => [backendKeyStep(input as BackendKeyInput)],
};

export function registerBackendKeyContributor(registry: StepRegistry): void {
  registry.registerContributor(backendKeyContributor);
}

export type KeyVaultResolution =
  | { state: 'ok'; code: string }
  | { state: 'failed'; code: string }
  | { state: 'unknown'; reason: string };

/**
 * Read-back of `properties.keyVault.lastStatus` from a named value GET. APIM resolves the secret
 * asynchronously, so a PUT that returned 2xx proves nothing about whether the gateway can read the key:
 * only `lastStatus.code === 'Success'` does. Status code only; the message text is not carried.
 */
export function interpretKeyVaultLastStatus(namedValue: unknown): KeyVaultResolution {
  type Kv = { keyVault?: { lastStatus?: { code?: unknown } } };
  // The plan client returns the shaped summary (`keyVault` at the top); a raw ARM body nests it under `properties`.
  const nv = namedValue as (Kv & { properties?: Kv }) | null | undefined;
  const code = (nv?.keyVault ?? nv?.properties?.keyVault)?.lastStatus?.code;
  if (typeof code !== 'string' || !code) {
    return { state: 'unknown', reason: 'The gateway has not reported a Key Vault resolution status for this named value yet.' };
  }
  return code === 'Success' ? { state: 'ok', code } : { state: 'failed', code };
}

/** GET the named value and report whether APIM resolved the Key Vault reference. */
export async function readBackKeyVaultStatus(client: Pick<ApimClientLike, 'getNamedValue'>, namedValueId: string): Promise<KeyVaultResolution> {
  let nv: unknown | null;
  try { nv = await client.getNamedValue(namedValueId); } catch (e) {
    return { state: 'unknown', reason: `The named value could not be read${e instanceof Error && 'status' in e ? ` (HTTP ${(e as { status?: number }).status})` : ''}.` };
  }
  if (!nv) return { state: 'unknown', reason: `Named value ${namedValueId} does not exist on the gateway.` };
  return interpretKeyVaultLastStatus(nv);
}
