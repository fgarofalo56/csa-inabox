/**
 * Production wiring of the key-endpoint ports (W2-4): the W2-3 endpoint deps plus the environment Key Vault
 * writer port and the key probe. Routes import this; tests mock it.
 */
import { fetchWithTimeout } from '@/lib/azure/fetch-with-timeout';
import { hostKeyVaultPort } from '@/lib/api-gateway/keyvault/key-vault-writer';
import { KEY_CHECK_API, type KeyEndpointDeps } from '@/lib/api-gateway/registry/key-endpoints';
import { endpointDeps } from './_deps';

/**
 * GET {baseUrl}/openai/models with the key. Returns the status code ONLY: the response body is never read and a
 * redirect is not followed (the key must not travel to a host the operator did not register).
 */
async function probeKey(baseUrl: string, apiKey: string): Promise<number | null> {
  try {
    const res = await fetchWithTimeout(`${baseUrl}/openai/models?api-version=${KEY_CHECK_API}`, {
      method: 'GET',
      headers: { 'api-key': apiKey },
      cache: 'no-store',
      redirect: 'manual',
    });
    return res.status;
  } catch {
    return null;
  }
}

export function keyEndpointDeps(): KeyEndpointDeps {
  return { ...endpointDeps(), vault: hostKeyVaultPort(), probe: probeKey };
}
