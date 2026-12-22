/**
 * Git host policy + PAT secret-ref ownership.
 *
 * What value breaks each assertion:
 *   - evil hosts: a check that uses endsWith/includes on the raw string accepts
 *     `github.com.evil.test`, `evil.test/github.com` and `github.com@evil.test`.
 *   - own ref: an `isOwnPatSecretRef` that only checks the `loom-git-` prefix
 *     accepts workspace B's secret name for workspace A.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { checkGitHost, isOwnPatSecretRef, workspacePatSecretName, allowedGitHostsLabel } from '../git-host-policy';
import { assertSecretReadAllowed, KeyVaultSecretPolicyError } from '../kv-secret-purpose';

afterEach(() => { delete process.env.LOOM_GIT_ALLOWED_HOSTS; });

describe('checkGitHost', () => {
  it.each([
    ['github', '', 'github.com'],
    ['github', 'github.com', 'github.com'],
    ['github', 'https://api.github.com/', 'api.github.com'],
    ['github', 'octocorp', 'octocorp.ghe.com'],
    ['github', 'octocorp.ghe.com', 'octocorp.ghe.com'],
    ['github', 'https://api.octocorp.ghe.com/org/repo', 'api.octocorp.ghe.com'],
    ['ado', '', 'dev.azure.com'],
    ['ado', 'dev.azure.com', 'dev.azure.com'],
  ] as const)('allows %s host %j', (provider, host, expected) => {
    expect(checkGitHost(provider, host)).toEqual({ ok: true, host: expected });
  });

  it.each([
    'evil.example',
    'github.com.evil.test',
    'evil.test/github.com',
    'github.com@evil.test',
    'https://user:pw@github.com',
    'github.com:8443',
    'evil.ghe.com.attacker.test',
    'ghe.com',
    'a b',
  ])('refuses GitHub host %j and names the allowed list', (host) => {
    const d = checkGitHost('github', host);
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.message).toContain('github.com');
      expect(d.message).toContain('dev.azure.com');
      expect(d.message).toContain('.ghe.com');
    }
  });

  it('refuses a non-Azure-DevOps host for ado', () => {
    expect(checkGitHost('ado', 'evil.example').ok).toBe(false);
    expect(checkGitHost('ado', 'dev.azure.com.evil.test').ok).toBe(false);
  });

  it('allows an operator-listed GHES host by exact match only', () => {
    process.env.LOOM_GIT_ALLOWED_HOSTS = 'ghes.contoso.com, other.contoso.com';
    expect(checkGitHost('github', 'ghes.contoso.com')).toEqual({ ok: true, host: 'ghes.contoso.com' });
    expect(checkGitHost('github', 'https://other.contoso.com/x')).toEqual({ ok: true, host: 'other.contoso.com' });
    expect(checkGitHost('github', 'sub.ghes.contoso.com').ok).toBe(false);
    expect(checkGitHost('github', 'ghes.contoso.com.evil.test').ok).toBe(false);
    expect(allowedGitHostsLabel()).toContain('ghes.contoso.com');
  });
});

describe('isOwnPatSecretRef', () => {
  const ws = 'ws-aaaa';
  it('accepts this workspace\'s minted names and its existing binding ref', () => {
    expect(isOwnPatSecretRef(workspacePatSecretName(ws, 'pat'), ws)).toBe(true);
    expect(isOwnPatSecretRef('loom-git-ws-aaaa-spn', ws)).toBe(true);
    expect(isOwnPatSecretRef('loom-git-ws-aaaa-pat-pending', ws)).toBe(true);
    expect(isOwnPatSecretRef('loom-git-ws-bbbb-pat-pending', ws)).toBe(false);
    expect(isOwnPatSecretRef('loom-git-pat-ws-aaaa', ws, 'loom-git-pat-ws-aaaa')).toBe(true);
  });
  it('refuses another workspace, a platform secret, and the empty ref', () => {
    expect(isOwnPatSecretRef('loom-git-ws-bbbb-pat', ws)).toBe(false);
    expect(isOwnPatSecretRef('loom-github-mcp-pat', ws)).toBe(false);
    expect(isOwnPatSecretRef('loom-git-pat-ws-aaaa', ws)).toBe(false);
    expect(isOwnPatSecretRef('', ws)).toBe(false);
  });
});

describe('git-credential namespace guard', () => {
  // Break value: a guard that stops enforcing the `loom-git-` / `loom-app-git-`
  // prefixes lets any of these through (readable by the git PAT path).
  it.each(['loom-github-mcp-pat', 'loom-conn-abc123', 'random-operator-secret'])('refuses %s', (name) => {
    expect(() => assertSecretReadAllowed(name, 'git-credential')).toThrow(KeyVaultSecretPolicyError);
  });
  it('allows the names this workspace mints', () => {
    expect(() => assertSecretReadAllowed('loom-git-ws-aaaa-pat', 'git-credential')).not.toThrow();
    expect(() => assertSecretReadAllowed('loom-git-ws-aaaa-pat-pending', 'git-credential')).not.toThrow();
    expect(() => assertSecretReadAllowed('loom-app-git-abcd1234', 'git-credential')).not.toThrow();
  });
});
