/**
 * F12 Git integration: mint a PAT into Key Vault.
 *
 * POST /api/admin/workspaces/[id]/git/pat   { provider, githubHost?, pat }
 *   -> { ok: true, patSecretRef }
 *
 * The browser sends the PAT here ONCE, in a POST body, and from then on holds
 * only `patSecretRef` (the Key Vault secret NAME). The value is written to the
 * `loom-git-<workspaceId>-pat` secret and is never echoed, logged or stored in
 * Cosmos. The destination host is checked against the git host policy before
 * anything is written, so a PAT cannot be minted for a host it may not reach.
 */

import { NextRequest, NextResponse } from 'next/server';
import { resolveAdminWorkspace } from '@/lib/auth/workspace-guard';
import { putKeyVaultSecret, kvSecretsConfigGate } from '@/lib/azure/kv-secrets-client';
import { checkGitHost, workspacePendingSecretName } from '@/lib/azure/git-host-policy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_PAT_LENGTH = 1024;

function fail(error: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const resolved = await resolveAdminWorkspace(params.id);
  if (resolved.resp) return resolved.resp;

  const body = await req.json().catch(() => ({}));
  const provider = String(body?.provider || '');
  if (provider !== 'ado' && provider !== 'github') return fail('provider must be "ado" or "github"', 400);
  const pat = typeof body?.pat === 'string' ? body.pat.trim() : '';
  if (!pat) return fail('A Personal Access Token is required.', 400);
  if (pat.length > MAX_PAT_LENGTH || /[\s\u0000-\u001f]/.test(pat)) {
    return fail('That does not look like a Personal Access Token.', 400);
  }

  const host = checkGitHost(provider, provider === 'github' ? String(body?.githubHost || '') : '');
  if (!host.ok) return fail(host.message, 400, { code: 'git_host_not_allowed' });

  const gate = kvSecretsConfigGate();
  if (gate) return fail(gate.detail, 503, { code: 'kv_not_configured', missing: gate.missing });

  try {
    // Staged, not canonical: connect promotes it after the live probe succeeds.
    const { name } = await putKeyVaultSecret(workspacePendingSecretName(params.id), pat);
    return NextResponse.json({ ok: true, patSecretRef: name });
  } catch (e: any) {
    // The message comes from the Key Vault client and never contains the value.
    return fail(e?.message || 'Failed to store the token in Key Vault', typeof e?.status === 'number' ? e.status : 500);
  }
}
