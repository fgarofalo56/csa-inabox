/**
 * F12 Git integration — dependent-dropdown metadata (all GET, no WAF concern).
 *
 * GET /api/admin/workspaces/[id]/git/meta?action=...&...&patSecretRef=...
 *
 * Actions (chained by the connect wizard's dropdowns):
 *   - projects   (ADO)    &org=               → list org projects
 *   - repos      (ADO)    &org=&project=      → list project repos
 *   - branches   (ADO)    &org=&project=&repoId=    → list branches
 *   - gh-repos   (GitHub) &owner=             → list user/org repos
 *   - gh-branches(GitHub) &owner=&repo=       → list branches
 *
 * While the user fills the connect wizard, the PAT has already been minted into
 * Key Vault (POST .../git/pat) and the wizard passes its name as `patSecretRef`.
 * The PAT value itself is never in the URL. With no `patSecretRef`, the PAT is
 * resolved from Key Vault via the stored binding's secretRef.
 */

import { NextRequest, NextResponse } from 'next/server';
import { resolveAdminWorkspace } from '@/lib/auth/workspace-guard';
import { loadBinding, resolveSecret } from '@/lib/azure/git-binding-store';
import { getKeyVaultSecretValue } from '@/lib/azure/kv-secrets-client';
import { checkGitHost, isOwnPatSecretRef } from '@/lib/azure/git-host-policy';
import {
  adoListProjects, adoListRepos, adoListBranches,
  githubListRepos, githubListBranches, githubCloudGate, githubApiBase,
  GitIntegrationError,
} from '@/lib/clients/git-integration-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(error: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

/**
 * Only a secret that is genuinely absent (404) or a binding with no credential
 * (400) is `no_pat`. A Key Vault that is unreachable, forbidden or misconfigured
 * says so instead of claiming the token is missing (deploy-integrity R7).
 */
function kvReadFailure(e: any): NextResponse | null {
  const status = typeof e?.status === 'number' ? e.status : 502;
  if (status === 404 || status === 400) return null;
  const code = status === 403 ? 'kv_forbidden' : status === 503 ? 'kv_not_configured' : 'kv_unreachable';
  return fail(
    `Key Vault could not be read for the git PAT (${status}). ${String(e?.message || '').slice(0, 200)}`,
    status === 403 || status === 503 ? status : 502,
    { code },
  );
}

export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const resolved = await resolveAdminWorkspace(params.id);
  if (resolved.resp) return resolved.resp;

  const q = req.nextUrl.searchParams;
  const action = q.get('action') || '';
  const patSecretRef = (q.get('patSecretRef') || '').trim();

  // The PAT never rides in the URL. Resolve it from Key Vault: the secret minted
  // by the connect wizard (`patSecretRef`, this workspace's own only), else the
  // stored binding's secretRef. A legacy `pat=` query parameter is ignored.
  const binding = await loadBinding(params.id);
  let pat = '';
  if (patSecretRef) {
    if (!isOwnPatSecretRef(patSecretRef, params.id, binding?.secretRef)) {
      return fail('patSecretRef does not belong to this workspace.', 403, { code: 'pat_ref_not_owned' });
    }
    try { pat = await getKeyVaultSecretValue(patSecretRef, 'git-credential'); } catch (e) { const r = kvReadFailure(e); if (r) return r; }
  } else if (binding) {
    try { pat = await resolveSecret(binding); } catch (e) { const r = kvReadFailure(e); if (r) return r; }
  }
  if (!pat) return fail('A Personal Access Token is required to browse the repository.', 400, { code: 'no_pat' });

  // Never send the PAT to a host outside the git host policy.
  const hostDecision = checkGitHost(action.startsWith('gh-') ? 'github' : 'ado', action.startsWith('gh-') ? q.get('host') || '' : '');
  if (!hostDecision.ok) return fail(hostDecision.message, 400, { code: 'git_host_not_allowed' });

  try {
    switch (action) {
      case 'projects': {
        const org = q.get('org') || '';
        if (!org) return fail('org is required', 400);
        return NextResponse.json({ ok: true, projects: await adoListProjects(org, pat) });
      }
      case 'repos': {
        const org = q.get('org') || '';
        const project = q.get('project') || '';
        if (!org || !project) return fail('org and project are required', 400);
        return NextResponse.json({ ok: true, repos: await adoListRepos(org, project, pat) });
      }
      case 'branches': {
        const org = q.get('org') || '';
        const project = q.get('project') || '';
        const repoId = q.get('repoId') || '';
        if (!org || !project || !repoId) return fail('org, project and repoId are required', 400);
        return NextResponse.json({ ok: true, branches: await adoListBranches(org, project, repoId, pat) });
      }
      case 'gh-repos': {
        const gate = githubCloudGate();
        if (gate) return fail(gate.message, gate.status, { code: gate.code });
        const base = githubApiBase(q.get('host') || '');
        return NextResponse.json({ ok: true, repos: await githubListRepos(q.get('owner') || '', pat, base) });
      }
      case 'gh-branches': {
        const gate = githubCloudGate();
        if (gate) return fail(gate.message, gate.status, { code: gate.code });
        const owner = q.get('owner') || '';
        const repo = q.get('repo') || '';
        if (!owner || !repo) return fail('owner and repo are required', 400);
        const base = githubApiBase(q.get('host') || '');
        return NextResponse.json({ ok: true, branches: await githubListBranches(owner, repo, pat, base) });
      }
      default:
        return fail(`unknown action "${action}"`, 400);
    }
  } catch (e: any) {
    if (e instanceof GitIntegrationError) return fail(e.message, e.status, { code: e.code });
    return fail(e?.message || 'metadata lookup failed', 500);
  }
}
