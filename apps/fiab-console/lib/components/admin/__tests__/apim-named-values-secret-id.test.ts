/**
 * Key Vault picker composition for the Named values pane (#5203).
 * Breaking values: a join that keeps a trailing slash yields `...net//secrets/x` (the first test);
 * a join that returns a half-built id with no secret chosen would let Save post an invalid reference
 * (the second); a split that drops the version silently would re-pin on edit (the third).
 */
import { describe, expect, it } from 'vitest';
import { joinSecretIdentifier, splitSecretIdentifier } from '../apim-named-values-pane';

describe('named value Key Vault identifier', () => {
  it('joins a vault URI (trailing slash from the vault picker) and a secret name into a versionless identifier', () => {
    expect(joinSecretIdentifier('https://kv-a.vault.azure.net/', 'db-pass')).toBe('https://kv-a.vault.azure.net/secrets/db-pass');
  });
  it('is empty until BOTH a vault and a secret are chosen', () => {
    expect(joinSecretIdentifier('https://kv-a.vault.azure.net/', null)).toBe('');
    expect(joinSecretIdentifier(null, 'db-pass')).toBe('');
  });
  it('splits a versioned identifier into vault + name and a non-identifier into empties', () => {
    expect(splitSecretIdentifier('https://kv-a.vault.usgovcloudapi.net/secrets/db-pass/0123abcd')).toEqual({
      vault: 'https://kv-a.vault.usgovcloudapi.net',
      name: 'db-pass',
    });
    expect(splitSecretIdentifier('not a uri')).toEqual({ vault: '', name: '' });
  });
});
