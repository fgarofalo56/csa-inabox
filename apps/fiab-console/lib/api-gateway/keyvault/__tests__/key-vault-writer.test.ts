/**
 * W2-4 Key Vault writer. The key used here is an obviously fake, low-entropy value.
 *
 * Breaking values (what turns each test red):
 *  - minted name: a writer that takes the caller's name writes `loom-msal-client-secret`; the regex check fails.
 *  - error text: a message built from the vault body or the transport error carries FAKE_KEY; `not.toContain` fails.
 *  - rotate/delete: a writer that accepts `loom-msal-client-secret` calls the port; the call count is 1, not 0.
 */
import { describe, expect, it } from 'vitest';
import {
  API_KEY_SECRET_PREFIX, KeyVaultWriteError, deleteApiKey, isMintedApiKeyName, mintApiKeySecretName, rotateApiKey, writeApiKey,
  type KeyVaultPort,
} from '../key-vault-writer';

const FAKE_KEY = 'fake-key-for-tests-0000';
const BASE = 'https://kv-test.vault.azure.net';

interface Call { method: string; url: string; body?: string }
function port(status: number | Error = 200, base: string | null = BASE): KeyVaultPort & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    vaultBase: () => base,
    async request(method, url, body) {
      calls.push({ method, url, body });
      if (status instanceof Error) throw status;
      return status;
    },
  };
}
const MINTED = /^loom-apiplane-key-[a-z0-9]{1,24}-[0-9a-f]{12}$/;

describe('mintApiKeySecretName', () => {
  it('mints loom-apiplane-key-<hint>-<hex>, differs per call, and sanitises the hint', () => {
    const a = mintApiKeySecretName('My-Foundry.Account');
    const b = mintApiKeySecretName('My-Foundry.Account');
    expect(a).toMatch(MINTED);
    expect(a.startsWith(API_KEY_SECRET_PREFIX)).toBe(true);
    expect(a).not.toBe(b); // a fixed suffix would collide two endpoints on one secret
    expect(mintApiKeySecretName('../loom-msal-client-secret')).toMatch(MINTED); // path / hyphen characters cannot survive
    expect(mintApiKeySecretName('')).toMatch(/^loom-apiplane-key-endpoint-[0-9a-f]{12}$/);
  });
});

describe('writeApiKey', () => {
  it('PUTs the key once to a minted name and returns the versionless identifier', async () => {
    const p = port();
    const r = await writeApiKey(p, { hint: 'aoai-east', value: `  ${FAKE_KEY}  `, tags: { 'loom-endpoint': 'ep-1' } });
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0].method).toBe('PUT');
    expect(r.secretName).toMatch(MINTED);
    expect(p.calls[0].url).toBe(`${BASE}/secrets/${r.secretName}?api-version=7.4`);
    const sent = JSON.parse(p.calls[0].body as string);
    expect(sent.value).toBe(FAKE_KEY); // trimmed, and it really was written
    expect(sent.tags).toEqual({ 'loom-managed': 'apiplane', 'loom-endpoint': 'ep-1' });
    // versionless: a pinned version would make Replace API key need a re-publish
    expect(r.secretIdentifier).toBe(`${BASE}/secrets/${r.secretName}`);
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
  });

  it.each([[403, 'refused', 403], [401, 'refused', 403], [404, 'failed', 502], [503, 'failed', 502]])(
    'vault answer %i: the error is built from the status alone and never contains the key',
    async (status, code, httpStatus) => {
      const p = port(status);
      const err = await writeApiKey(p, { hint: 'x', value: FAKE_KEY }).catch((e) => e as KeyVaultWriteError);
      expect(err).toBeInstanceOf(KeyVaultWriteError);
      expect((err as KeyVaultWriteError).code).toBe(code);
      expect((err as KeyVaultWriteError).status).toBe(httpStatus);
      expect((err as Error).message).toContain(`HTTP ${status}`);
      expect((err as Error).message).not.toContain(FAKE_KEY);
    },
  );

  it('a transport failure whose text quotes the key does not leak it', async () => {
    const p = port(new Error(`socket hang up while sending ${FAKE_KEY}`));
    const err = await writeApiKey(p, { hint: 'x', value: FAKE_KEY }).catch((e) => e as KeyVaultWriteError);
    expect(err).toBeInstanceOf(KeyVaultWriteError);
    expect((err as KeyVaultWriteError).code).toBe('unreachable');
    expect((err as Error).message).not.toContain(FAKE_KEY);
    expect((err as Error).message).toBe('Key Vault could not be reached when the key was written. Check the Console network path to the vault.');
  });

  it.each([[''], ['   '], ['line\nbreak'], [`tab\there`], [undefined], [42], ['x'.repeat(8193)]])(
    'refuses an invalid key (%j) without calling the vault and without echoing it',
    async (value) => {
      const p = port();
      const err = await writeApiKey(p, { hint: 'x', value }).catch((e) => e as KeyVaultWriteError);
      expect((err as KeyVaultWriteError).code).toBe('invalid_key');
      expect(p.calls).toHaveLength(0);
      if (typeof value === 'string' && value.trim()) expect((err as Error).message).not.toContain(value.trim());
    },
  );

  it('an unconfigured vault is a 503 not_configured naming LOOM_KEY_VAULT_URI, and nothing is sent', async () => {
    const p = port(200, null);
    const err = await writeApiKey(p, { hint: 'x', value: FAKE_KEY }).catch((e) => e as KeyVaultWriteError);
    expect((err as KeyVaultWriteError).code).toBe('not_configured');
    expect((err as KeyVaultWriteError).status).toBe(503);
    expect((err as Error).message).toContain('LOOM_KEY_VAULT_URI');
    expect(p.calls).toHaveLength(0);
  });
});

describe('rotateApiKey / deleteApiKey only touch names this writer minted', () => {
  it('rotate writes a new version of the SAME minted name (identifier unchanged)', async () => {
    const p = port();
    const name = mintApiKeySecretName('aoai');
    const r = await rotateApiKey(p, name, FAKE_KEY);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0].url).toBe(`${BASE}/secrets/${name}?api-version=7.4`);
    expect(r.secretIdentifier).toBe(`${BASE}/secrets/${name}`);
  });

  it.each([['loom-msal-client-secret'], ['loom-conn-1234'], ['loom-apiplane-key-aoai'], ['loom-apiplane-key-aoai-zzzzzzzzzzzz'], [`${'loom-apiplane-key-a-aaaaaaaaaaaa'}-host-key`]])(
    'refuses %s: no vault call for rotate or delete',
    async (name) => {
      const p = port();
      expect(isMintedApiKeyName(name)).toBe(false);
      const err = await rotateApiKey(p, name, FAKE_KEY).catch((e) => e as KeyVaultWriteError);
      expect((err as KeyVaultWriteError).code).toBe('invalid_name');
      expect(await deleteApiKey(p, name)).toEqual({ deleted: false, status: 0 });
      expect(p.calls).toHaveLength(0);
    },
  );

  it('delete: 2xx and 404 are deleted; 403 and a transport failure are not, and never throw', async () => {
    const name = mintApiKeySecretName('aoai');
    expect((await deleteApiKey(port(200), name)).deleted).toBe(true);
    expect((await deleteApiKey(port(404), name)).deleted).toBe(true);
    expect(await deleteApiKey(port(403), name)).toEqual({ deleted: false, status: 403 });
    expect(await deleteApiKey(port(new Error('boom')), name)).toEqual({ deleted: false, status: 0 });
    const p = port(200);
    await deleteApiKey(p, name);
    expect(p.calls[0].method).toBe('DELETE');
    expect(p.calls[0].body).toBeUndefined();
  });
});
