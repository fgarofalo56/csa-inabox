/**
 * API Gateway Plane - Key Vault writer for pasted model-endpoint API keys (W2-4).
 *
 * WRITE-ONLY BY DESIGN. The security properties are structural, not conventional:
 *  - The writer MINTS the secret name itself (`loom-apiplane-key-<hint>-<hex>`). A caller never picks the
 *    name or the vault, so a request body cannot aim a write at a platform secret.
 *  - The port returns a STATUS CODE only. A response body is never parsed, so it cannot be surfaced.
 *  - Error text is built from the status alone. The key value is never in a message, a log line or a return.
 *  - The key is only ever sent in the PUT body; nothing here reads a secret value back.
 *
 * The vault is the environment vault the Console already uses (LOOM_KEY_VAULT_URI / _NAME), resolved by the
 * production port with the sovereign-aware suffix/scope helpers, so it covers Commercial and Government.
 */
import { randomBytes } from 'node:crypto';
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { kvScope } from '@/lib/azure/cloud-endpoints';
import { fetchWithTimeout } from '@/lib/azure/fetch-with-timeout';
import { isReservedPlatformSecret } from '@/lib/azure/kv-secret-purpose';
import { vaultUrl } from '@/lib/azure/kv-secrets-client';

export const API_KEY_SECRET_PREFIX = 'loom-apiplane-key-';
const KV_API = '7.4';
/** A secret name is 1-127 chars of [0-9a-zA-Z-]. */
const MINTED_RE = /^loom-apiplane-key-[a-z0-9]{1,24}-[0-9a-f]{12}$/;
const MAX_KEY_LENGTH = 8192;

/** What the writer needs from the vault transport. It answers with a status code and nothing else. */
export interface KeyVaultPort {
  /** Vault base URL without a trailing slash, or null when no vault is configured. */
  vaultBase(): string | null;
  /** One request to the vault. Resolves with the HTTP status only; rejects only when the vault was not reached. */
  request(method: 'PUT' | 'DELETE', url: string, jsonBody?: string): Promise<number>;
}

export class KeyVaultWriteError extends Error {
  constructor(
    public readonly code: 'not_configured' | 'invalid_key' | 'invalid_name' | 'refused' | 'unreachable' | 'failed',
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'KeyVaultWriteError';
  }
}

/** Remediation text per status. Built from the status code ONLY: the vault's response body is never read. */
function describeStatus(verb: string, status: number): string {
  if (status === 401 || status === 403) {
    return `Key Vault refused to ${verb} the secret (HTTP ${status}). Grant the Console identity "Key Vault Secrets Officer" on the vault. If the vault has a firewall, allow the Console network path.`;
  }
  if (status === 404) return `Key Vault answered HTTP 404 when asked to ${verb} the secret. Check that the vault named by LOOM_KEY_VAULT_URI exists.`;
  if (status === 429 || status >= 500) return `Key Vault was unavailable (HTTP ${status}) when asked to ${verb} the secret. Try again shortly.`;
  return `Key Vault answered HTTP ${status} when asked to ${verb} the secret.`;
}

function base(port: KeyVaultPort): string {
  const b = port.vaultBase();
  if (!b) {
    throw new KeyVaultWriteError('not_configured', 'No Key Vault is configured for API keys. The deployment sets LOOM_KEY_VAULT_URI; it is missing on this Console.', 503);
  }
  return b;
}

/** Validate a pasted key WITHOUT echoing it: the messages name the rule, never the value. */
export function validateApiKeyValue(value: unknown): string {
  if (typeof value !== 'string') throw new KeyVaultWriteError('invalid_key', 'The API key must be text.', 400);
  const v = value.trim();
  if (!v) throw new KeyVaultWriteError('invalid_key', 'The API key is empty.', 400);
  if (v.length > MAX_KEY_LENGTH) throw new KeyVaultWriteError('invalid_key', `The API key is longer than ${MAX_KEY_LENGTH} characters.`, 400);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new KeyVaultWriteError('invalid_key', 'The API key contains a control character or a line break.', 400);
  return v;
}

/** `loom-apiplane-key-<hint>-<12 hex>`; the hint is lower-cased and reduced to [a-z0-9], at most 24 chars. */
export function mintApiKeySecretName(hint: string, rand: () => string = () => randomBytes(6).toString('hex')): string {
  const h = (hint || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 24) || 'endpoint';
  const name = `${API_KEY_SECRET_PREFIX}${h}-${rand()}`;
  if (!MINTED_RE.test(name) || isReservedPlatformSecret(name)) {
    throw new KeyVaultWriteError('invalid_name', 'A secret name could not be minted for this endpoint.', 500);
  }
  return name;
}

/** True only for a name this writer could have minted. Replace and delete refuse anything else. */
export const isMintedApiKeyName = (name: string): boolean => MINTED_RE.test(name) && !isReservedPlatformSecret(name);

export interface WrittenApiKey {
  secretName: string;
  /** Versionless identifier: APIM resolves the latest version, so a rotation needs no re-publish. */
  secretIdentifier: string;
}

async function put(port: KeyVaultPort, secretName: string, value: string, tags: Record<string, string>): Promise<WrittenApiKey> {
  const b = base(port);
  const url = `${b}/secrets/${encodeURIComponent(secretName)}?api-version=${KV_API}`;
  let status: number;
  try {
    status = await port.request('PUT', url, JSON.stringify({ value, contentType: 'text/plain', tags }));
  } catch {
    // The transport error is NOT forwarded: it is outside this module's control and could quote the request.
    throw new KeyVaultWriteError('unreachable', 'Key Vault could not be reached when the key was written. Check the Console network path to the vault.', 502);
  }
  if (status < 200 || status >= 300) {
    throw new KeyVaultWriteError(status === 401 || status === 403 ? 'refused' : 'failed', describeStatus('write', status), status === 401 || status === 403 ? 403 : 502);
  }
  return { secretName, secretIdentifier: `${b}/secrets/${secretName}` };
}

/** Write a pasted key under a freshly minted name. `tags` are non-secret ownership metadata. */
export async function writeApiKey(port: KeyVaultPort, input: { hint: string; value: unknown; tags?: Record<string, string> }): Promise<WrittenApiKey> {
  const value = validateApiKeyValue(input.value);
  return put(port, mintApiKeySecretName(input.hint), value, { 'loom-managed': 'apiplane', ...(input.tags ?? {}) });
}

/** Write a NEW VERSION of a secret this writer minted earlier (Replace API key). The identifier is unchanged. */
export async function rotateApiKey(port: KeyVaultPort, secretName: string, value: unknown, tags?: Record<string, string>): Promise<WrittenApiKey> {
  if (!isMintedApiKeyName(secretName)) {
    throw new KeyVaultWriteError('invalid_name', 'Only a key this plane stored can be replaced. A referenced secret is rotated in its own vault.', 409);
  }
  return put(port, secretName, validateApiKeyValue(value), { 'loom-managed': 'apiplane', ...(tags ?? {}) });
}

/** Delete a secret this writer minted. Resolves with the HTTP status (or 0 when the vault was not reached); never throws on a vault answer. */
export async function deleteApiKey(port: KeyVaultPort, secretName: string): Promise<{ deleted: boolean; status: number }> {
  if (!isMintedApiKeyName(secretName)) return { deleted: false, status: 0 };
  const b = port.vaultBase();
  if (!b) return { deleted: false, status: 0 };
  try {
    const status = await port.request('DELETE', `${b}/secrets/${encodeURIComponent(secretName)}?api-version=${KV_API}`);
    // 404 = already gone: the goal state.
    return { deleted: (status >= 200 && status < 300) || status === 404, status };
  } catch {
    return { deleted: false, status: 0 };
  }
}

/** Production port: the Console identity against the environment vault. Status code only, redirects not followed. */
export function hostKeyVaultPort(): KeyVaultPort {
  return {
    vaultBase: () => vaultUrl(),
    async request(method, url, jsonBody) {
      const t = await uamiArmCredential().getToken(kvScope());
      if (!t?.token) throw new Error('no token');
      const res = await fetchWithTimeout(url, {
        method,
        headers: { authorization: `Bearer ${t.token}`, ...(jsonBody === undefined ? {} : { 'content-type': 'application/json' }) },
        body: jsonBody,
        cache: 'no-store',
        redirect: 'manual',
      });
      return res.status;
    },
  };
}
