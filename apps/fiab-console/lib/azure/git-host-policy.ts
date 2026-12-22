/**
 * git-host-policy: which git hosts a workspace PAT may be sent to, and which
 * Key Vault secret a workspace may reference as its PAT. Pure, no I/O.
 *
 * Why: the PAT is a long-lived credential and the host value arrives from the
 * request. Hosts are compared by exact equality on the parsed hostname, never by
 * substring or suffix match on the raw string (`github.com.evil.test` and
 * `github.com@evil.test` both contain `github.com`).
 *
 * Allowed:
 *   - github.com / api.github.com
 *   - `<subdomain>.ghe.com` and `api.<subdomain>.ghe.com` (GitHub Enterprise
 *     Cloud with data residency), or a bare `<subdomain>` as the Git pane sends it
 *   - dev.azure.com (Azure DevOps; the ADO client hard-codes this host)
 *   - any host the operator lists in LOOM_GIT_ALLOWED_HOSTS (comma separated,
 *     exact hostnames, for GitHub Enterprise Server)
 */

import { sanitizeSecretName } from '@/lib/azure/kv-secret-name';

export const BUILTIN_GIT_HOSTS = ['github.com', 'api.github.com', 'dev.azure.com'] as const;

export type GitHostDecision =
  | { ok: true; host: string }
  | { ok: false; message: string };

function operatorHosts(): string[] {
  return (process.env.LOOM_GIT_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** The allowed-host list as shown in a refusal message. */
export function allowedGitHostsLabel(): string {
  return [...BUILTIN_GIT_HOSTS, '<subdomain>.ghe.com', ...operatorHosts()].join(', ');
}

/** Extract the lowercase hostname from `host`, `https://host/path` or `host/path`; null if unparseable. */
function parseHost(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withScheme);
    if (u.username || u.password || u.port) return null;
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Decide whether a PAT may be sent to `hostValue`. Empty means github.com for the
 * GitHub provider and dev.azure.com for ADO. A dotless value is a ghe.com
 * subdomain (the Git pane's data-residency field).
 */
export function checkGitHost(provider: 'ado' | 'github', hostValue?: string | null): GitHostDecision {
  const raw = (hostValue || '').trim();
  const refuse = (): GitHostDecision => ({
    ok: false,
    message: `A PAT can only be sent to an allowed git host. Allowed: ${allowedGitHostsLabel()}.`,
  });
  if (!raw) return { ok: true, host: provider === 'ado' ? 'dev.azure.com' : 'github.com' };
  if (provider === 'ado') {
    const h = parseHost(raw);
    return h === 'dev.azure.com' ? { ok: true, host: h } : refuse();
  }
  if (!/[.\/:@]/.test(raw)) {
    return /^[a-z0-9-]+$/i.test(raw) ? { ok: true, host: `${raw.toLowerCase()}.ghe.com` } : refuse();
  }
  const h = parseHost(raw);
  if (!h) return refuse();
  if (h === 'github.com' || h === 'api.github.com') return { ok: true, host: h };
  if (/^(api\.)?[a-z0-9-]+\.ghe\.com$/.test(h)) return { ok: true, host: h };
  if (operatorHosts().includes(h)) return { ok: true, host: h };
  return refuse();
}

/** The Key Vault secret name a workspace's PAT is minted under (git-credential purpose). */
export function workspacePatSecretName(workspaceId: string, authMethod: 'pat' | 'spn' = 'pat'): string {
  return sanitizeSecretName(`loom-git-${workspaceId}-${authMethod}`);
}

/**
 * The STAGING secret a freshly typed PAT is minted into. It is overwritten on
 * each attempt (at most one per workspace) and promoted to the canonical secret
 * only after connect's live probe succeeds, so a failed reconnect or an abandoned
 * wizard run never replaces the PAT a working binding reads.
 */
export function workspacePendingSecretName(workspaceId: string): string {
  return sanitizeSecretName(`loom-git-${workspaceId}-pat-pending`);
}

/**
 * A `patSecretRef` from a request may only name THIS workspace's own minted
 * secret (or the secret its existing binding already holds). Anything else would
 * let an admin of workspace A reference workspace B's PAT.
 */
export function isOwnPatSecretRef(ref: string, workspaceId: string, existingSecretRef?: string): boolean {
  const r = (ref || '').trim();
  if (!r) return false;
  const own = [
    workspacePatSecretName(workspaceId, 'pat'),
    workspacePatSecretName(workspaceId, 'spn'),
    workspacePendingSecretName(workspaceId),
  ];
  if (existingSecretRef) own.push(existingSecretRef);
  return own.includes(r);
}
