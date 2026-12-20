/**
 * API Gateway Plane - key-authenticated model endpoints (W2-4).
 *
 * An endpoint registered by URL (an Azure AI host) with an API key. The key is written ONCE to the
 * environment Key Vault by `keyvault/key-vault-writer.ts` and is never stored in a document, an audit row,
 * a log line or an error body; the record keeps only the versionless secret identifier. Alternatively the
 * operator references a secret that already exists in that vault (`credentialSecretUri`): the key is then
 * never seen by Loom at all, and no key check is run (the secret is deliberately not read: reading an
 * operator-named secret and sending it to a host is the exfiltration shape this design avoids).
 *
 * Reads and writes only through injected ports so the routes and tests share one implementation.
 */
import { isOtherFeatureMintedSecret, isReservedPlatformSecret } from '@/lib/azure/kv-secret-purpose';
import { buildApiplaneAuditRecord } from '../audit';
import { API_KEY_SECRET_PREFIX, deleteApiKey, KeyVaultWriteError, rotateApiKey, validateApiKeyValue, writeApiKey, type KeyVaultPort } from '../keyvault/key-vault-writer';
import type { Actor, ServiceResult } from './gateway-service';
import {
  armListPaged, endpointId, findOverlap, isAiHost, nowOf, type EndpointCredential, type EndpointDeps, type ModelEndpointDoc,
} from './endpoints';
import { evaluateDataAccess, ROLE_KV_SECRETS_USER, SECRET_DATA_ACTION, type ReadinessVerdict } from './readiness';

export const KEY_CHECK_API = '2024-10-01';
const MAX_DEPLOYMENTS = 50;
const DEPLOYMENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A referenced vault secret is an explicit opt-in: only a secret NAMED with this prefix may be referenced. */
export const REFERENCED_SECRET_PREFIX = 'loom-apiplane-ref-';

export interface KeyEndpointDeps extends EndpointDeps {
  vault: KeyVaultPort;
  /** GET {baseUrl}/openai/models with the key. Resolves with the HTTP status only (null = host not reached). */
  probe(baseUrl: string, apiKey: string): Promise<number | null>;
}

export interface KeyEndpointInput {
  baseUrl?: unknown;
  displayName?: unknown;
  /** The pasted key. Exactly one of apiKey / credentialSecretUri. */
  apiKey?: unknown;
  credentialSecretUri?: unknown;
  /** Deployment names the operator declares (immutable after registration). */
  deployments?: unknown;
}

const fail = <T>(status: number, code: string, error: string): ServiceResult<T> => ({ ok: false, status, code, error });

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

/** `https://<label>.openai.azure.com[/]` only: no userinfo, port, path, query or fragment. */
export function parseKeyEndpointUrl(input: unknown): { host: string; baseUrl: string } | { error: string; code: string } {
  if (typeof input !== 'string' || !input.trim()) return { code: 'invalid_url', error: 'baseUrl must be the endpoint URL, for example https://<name>.openai.azure.com.' };
  let u: URL;
  try { u = new URL(input.trim()); } catch { return { code: 'invalid_url', error: 'baseUrl is not a valid URL.' }; }
  if (u.protocol !== 'https:') return { code: 'invalid_url', error: 'baseUrl must use https.' };
  if (u.username || u.password) return { code: 'invalid_url', error: 'baseUrl must not carry credentials.' };
  if (u.port) return { code: 'invalid_url', error: 'baseUrl must not name a port.' };
  if (u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return { code: 'invalid_url', error: 'baseUrl must be the bare endpoint host: no path, query or fragment.' };
  const host = u.hostname.toLowerCase();
  if (!isAiHost(host)) {
    return {
      code: 'host_not_allowed',
      error: `The host "${host}" is not an Azure OpenAI, Cognitive Services or AI Foundry host (*.openai.azure.com, *.cognitiveservices.azure.com, *.services.ai.azure.com, or the .us equivalents).`,
    };
  }
  return { host, baseUrl: `https://${host}` };
}

function parseDeployments(input: unknown): string[] | { error: string } {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[\s,]+/) : [];
  const names = [...new Set(list.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))];
  if (names.length === 0) return { error: 'Declare at least one deployment name: a key endpoint cannot list its deployments, so the names are the operator\'s statement of what it serves.' };
  if (names.length > MAX_DEPLOYMENTS) return { error: `Declare at most ${MAX_DEPLOYMENTS} deployments.` };
  const bad = names.find((n) => !DEPLOYMENT_NAME_RE.test(n));
  if (bad) return { error: `"${bad}" is not a valid deployment name (letters, digits, . _ - ; up to 64 characters).` };
  return names;
}

/** A Key Vault secret identifier on THE environment vault. The comparison is on the parsed origin, never a substring. */
export function parseCredentialSecretUri(input: unknown, vaultBase: string): { secretName: string; secretIdentifier: string } | { error: string; code: string } {
  if (typeof input !== 'string') return { code: 'invalid_secret_uri', error: 'credentialSecretUri must be a Key Vault secret identifier.' };
  let u: URL;
  let vault: URL;
  try { u = new URL(input.trim()); vault = new URL(vaultBase); } catch { return { code: 'invalid_secret_uri', error: 'credentialSecretUri is not a valid URL.' }; }
  if (u.origin !== vault.origin) {
    return { code: 'secret_vault_mismatch', error: `credentialSecretUri must point at the environment Key Vault (${vault.origin}). A secret in another vault is not readable by the gateway identity.` };
  }
  if (u.search || u.hash || u.username || u.password) return { code: 'invalid_secret_uri', error: 'credentialSecretUri must be a plain secret identifier: no query, fragment or credentials.' };
  const m = /^\/secrets\/([A-Za-z0-9-]{1,127})(?:\/[0-9a-fA-F]{32})?\/?$/.exec(u.pathname);
  if (!m) return { code: 'invalid_secret_uri', error: 'credentialSecretUri must look like https://<vault>/secrets/<name> (a version suffix is dropped; the gateway always reads the latest).' };
  const secretName = m[1];
  const lower = secretName.toLowerCase();
  // A minted key secret is owned by ONE endpoint (deleting that endpoint deletes it): it can never be referenced.
  if (lower.startsWith(API_KEY_SECRET_PREFIX) || isReservedPlatformSecret(lower) || isOtherFeatureMintedSecret(lower)) {
    return { code: 'secret_reserved', error: `The secret "${secretName}" belongs to the Loom platform or to another Loom feature (or is a key this plane stored) and cannot be referenced. Create a dedicated secret named ${REFERENCED_SECRET_PREFIX}<name>.` };
  }
  // Opt-in: otherwise a plane admin could have the gateway send any vault secret as an api-key to a host they own.
  if (!lower.startsWith(REFERENCED_SECRET_PREFIX)) {
    return { code: 'secret_not_opted_in', error: `Only a secret whose name starts with "${REFERENCED_SECRET_PREFIX}" can be referenced (an explicit opt-in). Create "${REFERENCED_SECRET_PREFIX}<name>" in the environment vault and reference that.` };
  }
  return { secretName, secretIdentifier: `${vault.origin}/secrets/${secretName}` };
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

async function audit(d: EndpointDeps, actor: Actor, verb: string, target: string, next: unknown, at: Date): Promise<void> {
  await d.writeAudit(buildApiplaneAuditRecord({ ...actor, area: 'endpoint', verb, target, prior: null, next, now: at }));
}

/** Key check: status only. 200 = the key is accepted; anything else is reported as a status, never as a body. */
async function runCheck(d: KeyEndpointDeps, baseUrl: string, apiKey: string, at: Date): Promise<NonNullable<EndpointCredential['check']>> {
  let status: number | null;
  try { status = await d.probe(baseUrl, apiKey); } catch { status = null; }
  return { ok: status === 200, httpStatus: status, at: at.toISOString() };
}

const vaultFailure = <T>(e: unknown): ServiceResult<T> => {
  if (e instanceof KeyVaultWriteError) return fail(e.status, `key_vault_${e.code}`, e.message);
  // An unknown error is NOT forwarded: its text is outside this module's control.
  return fail(502, 'key_vault_failed', 'The key could not be written to Key Vault.');
};

export async function registerKeyEndpoint(d: KeyEndpointDeps, actor: Actor, input: KeyEndpointInput): Promise<ServiceResult<ModelEndpointDoc>> {
  const url = parseKeyEndpointUrl(input.baseUrl);
  if ('error' in url) return fail(url.code === 'host_not_allowed' ? 422 : 400, url.code, url.error);
  const deployments = parseDeployments(input.deployments);
  if (!Array.isArray(deployments)) return fail(400, 'invalid_deployments', deployments.error);

  const hasKey = input.apiKey !== undefined && input.apiKey !== null && input.apiKey !== '';
  const hasRef = input.credentialSecretUri !== undefined && input.credentialSecretUri !== null && input.credentialSecretUri !== '';
  if (hasKey === hasRef) {
    return fail(400, 'credential_required', 'Provide exactly one of apiKey (written once to Key Vault) or credentialSecretUri (an existing secret in the environment vault).');
  }
  const vaultBase = d.vault.vaultBase();
  if (!vaultBase) return fail(503, 'key_vault_not_configured', 'No Key Vault is configured for API keys. The deployment sets LOOM_KEY_VAULT_URI; it is missing on this Console.');

  let referenced: { secretName: string; secretIdentifier: string } | undefined;
  if (hasRef) {
    const r = parseCredentialSecretUri(input.credentialSecretUri, vaultBase);
    if ('error' in r) return fail(422, r.code, r.error);
    referenced = r;
  }

  const id = endpointId(url.host);
  if (await d.repo.get(actor.tenantId, id)) return fail(409, 'already_registered', `${url.host} is already registered as endpoint ${id}.`);
  const overlap = await findOverlap(d, actor.tenantId, url.host);
  if (overlap) return fail(409, 'overlap', `Endpoint ${overlap.id} (${overlap.displayName}) already fronts ${url.host}; remove it first.`);

  const at = nowOf(d);
  let secretName: string;
  let secretIdentifier: string;
  let check: EndpointCredential['check'];
  if (referenced) {
    ({ secretName, secretIdentifier } = referenced);
  } else {
    let written;
    let key: string;
    try {
      key = validateApiKeyValue(input.apiKey);
      written = await writeApiKey(d.vault, { hint: url.host.split('.')[0], value: key, tags: { 'loom-endpoint': id } });
    } catch (e) {
      return vaultFailure(e);
    }
    ({ secretName, secretIdentifier } = written);
    // The key is held in memory only for this call; the probe reads the same value that was just stored.
    check = await runCheck(d, url.baseUrl, key, at);
  }

  const displayName = typeof input.displayName === 'string' && input.displayName.trim() ? input.displayName.trim() : url.host.split('.')[0];
  const doc: ModelEndpointDoc = {
    id, tenantId: actor.tenantId, docType: 'modelEndpoint', kind: 'modelEndpoint',
    displayName, source: 'keyUrl', host: url.host, baseUrl: url.baseUrl, cloud: d.cloud(),
    auth: 'key',
    credential: { secretIdentifier, secretName, referenced: Boolean(referenced), rotatedAt: at.toISOString(), ...(check ? { check } : {}) },
    declaredDeployments: deployments,
    environmentKey: null,
    createdAt: at.toISOString(), createdBy: actor.actorOid,
  };
  try {
    await d.repo.upsert(doc);
    await audit(d, actor, 'register', id, { host: url.host, secretName, referenced: Boolean(referenced), deployments }, at);
  } catch {
    if (!referenced) await deleteApiKey(d.vault, secretName);
    return fail(502, 'store_failed', 'The endpoint record could not be saved' + (referenced ? '.' : '; the stored key was removed again.'));
  }
  return { ok: true, data: doc };
}

// ---------------------------------------------------------------------------
// Replace API key
// ---------------------------------------------------------------------------

/**
 * Write a new VERSION of the endpoint's secret. The versionless identifier does not change, so the
 * named-value plan step stays valid and no re-publish is needed (APIM refreshes Key Vault references on its own schedule).
 */
export async function replaceEndpointKey(d: KeyEndpointDeps, actor: Actor, id: string, input: { apiKey?: unknown }): Promise<ServiceResult<ModelEndpointDoc>> {
  const ep = await d.repo.get(actor.tenantId, id);
  if (!ep || ep.docType !== 'modelEndpoint') return fail(404, 'not_found', `Endpoint ${id} is not registered.`);
  if (ep.auth !== 'key' || !ep.credential) return fail(409, 'not_applicable', 'This endpoint authenticates with the gateway identity, not an API key.');
  if (ep.credential.referenced) {
    return fail(409, 'referenced_credential', 'This endpoint references a secret you manage. Rotate it in Key Vault; the gateway picks up the new version.');
  }
  const at = nowOf(d);
  let key: string;
  try {
    key = validateApiKeyValue(input.apiKey);
    await rotateApiKey(d.vault, ep.credential.secretName, key, { 'loom-endpoint': id });
  } catch (e) {
    return vaultFailure(e);
  }
  const check = await runCheck(d, ep.baseUrl, key, at);
  const next: ModelEndpointDoc = { ...ep, credential: { ...ep.credential, rotatedAt: at.toISOString(), check } };
  try {
    await d.repo.upsert(next);
    await audit(d, actor, 'rotatekey', id, { secretName: ep.credential.secretName, checkOk: check.ok }, at);
  } catch {
    return fail(502, 'store_failed', 'The new key version was written to Key Vault, but the endpoint record could not be updated. Run Replace API key again to refresh the check.');
  }
  return { ok: true, data: next };
}

/** After `removeEndpoint`: delete the stored key (a secret this plane minted; a referenced secret is never touched). */
export async function deleteEndpointSecret(
  vault: KeyVaultPort,
  secretName: string | undefined,
  /** The endpoints that REMAIN after the removal: a secret any of them still names is not deleted. */
  remaining: ReadonlyArray<Pick<ModelEndpointDoc, 'credential'>> = [],
): Promise<'deleted' | 'failed' | 'none' | 'shared'> {
  if (!secretName) return 'none';
  if (remaining.some((e) => e.credential?.secretName === secretName)) return 'shared';
  return (await deleteApiKey(vault, secretName)).deleted ? 'deleted' : 'failed';
}

// ---------------------------------------------------------------------------
// Gateway identity -> vault (Key Vault Secrets User)
// ---------------------------------------------------------------------------

const VAULT_ID_RE = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9_().-]{1,90}\/providers\/Microsoft\.KeyVault\/vaults\/[A-Za-z0-9-]{3,24}$/i;
const SUBSCRIPTIONS_API = '2022-12-01';
const RESOURCES_API = '2021-04-01';

/** The vault's ARM id: LOOM_KEY_VAULT_RESOURCE_ID when set, else found by name across the readable subscriptions. */
export async function resolveVaultScope(d: Pick<EndpointDeps, 'arm'>, vaultBase: string): Promise<{ scope: string } | { reason: string }> {
  const fromEnv = (process.env.LOOM_KEY_VAULT_RESOURCE_ID ?? '').trim();
  if (fromEnv) return VAULT_ID_RE.test(fromEnv) ? { scope: fromEnv } : { reason: 'LOOM_KEY_VAULT_RESOURCE_ID is set but is not a Key Vault resource id.' };
  let name: string;
  try { name = new URL(vaultBase).hostname.split('.')[0]; } catch { return { reason: 'The vault URL is not valid.' }; }
  const token = await d.arm.getToken();
  const base = d.arm.armBase();
  const subs = await armListPaged<{ subscriptionId?: string; state?: string }>(d.arm, `${base}/subscriptions?api-version=${SUBSCRIPTIONS_API}`, token);
  if (subs.failure) return { reason: `Subscriptions could not be listed completely (${subs.failure.reason}); the vault was not located.` };
  const filter = encodeURIComponent(`resourceType eq 'Microsoft.KeyVault/vaults' and name eq '${name}'`);
  for (const s of subs.items.filter((x) => x.subscriptionId && (x.state ?? 'Enabled') === 'Enabled')) {
    const r = await armListPaged<{ id?: string }>(d.arm, `${base}/subscriptions/${s.subscriptionId}/resources?$filter=${filter}&api-version=${RESOURCES_API}`, token);
    const hit = r.items.find((x) => x.id && VAULT_ID_RE.test(x.id));
    if (hit?.id) return { scope: hit.id };
    if (r.failure) return { reason: `Subscription ${s.subscriptionId} could not be searched (${r.failure.reason}); the vault was not located.` };
  }
  return { reason: `The vault "${name}" was not found in any readable subscription. Set LOOM_KEY_VAULT_RESOURCE_ID to its resource id.` };
}

/** Can the gateway identity read secrets from the environment vault (APIM resolves the named value with it)? Reads only. */
export async function assessKeyVaultReadiness(
  d: Pick<EndpointDeps, 'arm' | 'now'>,
  vaultBase: string | null,
  gatewayPrincipalId: string | undefined,
): Promise<ReadinessVerdict> {
  const checkedAt = nowOf(d).toISOString();
  const unknown = (reason: string): ReadinessVerdict => ({ state: 'unknown', canInvoke: null, reason, evidence: [], denyChecked: false, checkedAt });
  if (!vaultBase) return unknown('No Key Vault is configured (LOOM_KEY_VAULT_URI).');
  if (!gatewayPrincipalId) return unknown('The gateway has no managed identity principal on record; sync the gateway first.');
  let scope: Awaited<ReturnType<typeof resolveVaultScope>>;
  try { scope = await resolveVaultScope(d, vaultBase); } catch (e) { return unknown(`The vault could not be located: ${e instanceof Error ? e.message : String(e)}`); }
  if ('reason' in scope) return unknown(scope.reason);
  return evaluateDataAccess(d.arm, { scope: scope.scope, principalId: gatewayPrincipalId, dataAction: SECRET_DATA_ACTION, role: ROLE_KV_SECRETS_USER, now: d.now });
}
