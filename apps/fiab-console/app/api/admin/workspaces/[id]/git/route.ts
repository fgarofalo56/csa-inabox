/**
 * F12 Git integration — workspace binding CRUD.
 *
 * GET    /api/admin/workspaces/[id]/git    → binding (secret stripped) + cloud caps
 * POST   /api/admin/workspaces/[id]/git    → connect: validate live, store PAT in
 *                                            Key Vault, upsert the Cosmos binding
 * DELETE /api/admin/workspaces/[id]/git    → disconnect: clear KV secret + binding
 *
 * Real backend per no-vaporware.md: POST probes the live ADO / GitHub REST with
 * the supplied PAT before saving (rejects bad creds), and the PAT lands in Key
 * Vault (never Cosmos). Azure DevOps is the default in every cloud; GitHub is
 * honestly gated off in GCC-High / IL5 via githubCloudGate().
 *
 * NOTE on the path: this lives under '/api/admin/.../git/*'. Front Door's default
 * OWASP ruleset 403s the 'git' path segment, so front-door.bicep adds a narrow
 * custom Allow rule scoped to the git subpath under /api/admin/workspaces.
 */

import { NextRequest, NextResponse } from 'next/server';
import { resolveAdminWorkspace } from '@/lib/auth/workspace-guard';
import { detectLoomCloud, cloudBoundaryLabel } from '@/lib/azure/cloud-endpoints';
import {
  loadBinding, saveBinding, deleteBinding, toView,
  type GitProvider, type GitAuthMethod,
} from '@/lib/azure/git-binding-store';
import { getKeyVaultSecretValue, deleteKeyVaultSecret } from '@/lib/azure/kv-secrets-client';
import { checkGitHost, isOwnPatSecretRef, workspacePendingSecretName } from '@/lib/azure/git-host-policy';
import {
  adoListBranches, githubListBranches, githubCloudGate, githubAvailable, githubApiBase,
  GitIntegrationError,
} from '@/lib/clients/git-integration-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(error: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

export async function GET(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const resolved = await resolveAdminWorkspace(params.id);
  if (resolved.resp) return resolved.resp;
  const binding = await loadBinding(params.id);
  return NextResponse.json({
    ok: true,
    git: binding ? toView(binding) : null,
    cloud: { boundary: detectLoomCloud(), label: cloudBoundaryLabel(), githubAvailable: githubAvailable() },
  });
}

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const resolved = await resolveAdminWorkspace(params.id);
  if (resolved.resp) return resolved.resp;
  const s = resolved.session;

  const body = await req.json().catch(() => ({}));
  const provider = String(body?.provider || '') as GitProvider;
  const authMethod = (String(body?.authMethod || 'pat') as GitAuthMethod);
  const branch = String(body?.branch || 'main').trim();
  const folder = String(body?.folder || 'loom-workspace').trim();
  // `patSecretRef` (minted via POST .../git/pat) is the supported path: the PAT
  // never travels here. A raw `pat`/`secret`/`spnSecret` body is the legacy path,
  // still accepted so existing clients keep working; it is written to Key Vault
  // by saveBinding and never stored in Cosmos.
  const patSecretRef = String(body?.patSecretRef || '').trim();
  let secret = String(body?.secret || body?.pat || body?.spnSecret || '');

  if (provider !== 'ado' && provider !== 'github') return fail('provider must be "ado" or "github"', 400);
  if (!patSecretRef && !secret) return fail('A Personal Access Token (or SPN secret) is required to connect.', 400);

  try {
    const hostDecision = checkGitHost(provider, provider === 'github' ? String(body?.githubHost || '') : '');
    if (!hostDecision.ok) return fail(hostDecision.message, 400, { code: 'git_host_not_allowed' });

    // Ownership is checked up front (no Key Vault read); the value is read only
    // after the cloud gate and required-field checks below have passed.
    const isPending = patSecretRef === workspacePendingSecretName(params.id);
    if (patSecretRef) {
      const existing = await loadBinding(params.id);
      // Only this workspace's own minted secret: a ref to another workspace's PAT is refused.
      if (!isOwnPatSecretRef(patSecretRef, params.id, existing?.secretRef)) {
        return fail('patSecretRef does not belong to this workspace.', 403, { code: 'pat_ref_not_owned' });
      }
    }
    // The staged (pending) secret is PROMOTED: probed first, then saveBinding
    // writes it to the canonical secret, then the staged copy is deleted. A ref
    // to an already-canonical secret is stored as is.
    const loadCredential = async () => {
      if (patSecretRef) {
        secret = await getKeyVaultSecretValue(patSecretRef, 'git-credential');
        return isPending ? { secret } : { secretRef: patSecretRef };
      }
      return { secret };
    };
    const dropPending = async () => { if (isPending) await deleteKeyVaultSecret(patSecretRef); };

    if (provider === 'github') {
      const gate = githubCloudGate();
      if (gate) return fail(gate.message, gate.status, { code: gate.code });
      const owner = String(body?.githubOwner || '').trim();
      const repo = String(body?.githubRepo || '').trim();
      const githubHost = String(body?.githubHost || '').trim() || undefined;
      // ghe.com requires an explicit dedicated repo (Fabric: mandatory repo, no
      // org-level browse) — owner+repo are always required for either host.
      if (!owner || !repo) return fail('githubOwner and githubRepo are required for GitHub.', 400);
      const base = githubApiBase(githubHost);
      const credential = await loadCredential();
      // Live connectivity probe — rejects a bad PAT / wrong host before persisting.
      await githubListBranches(owner, repo, secret, base);
      const view = await saveBinding({
        workspaceId: params.id, provider, branch, folder, authMethod: 'pat',
        githubOwner: owner, githubRepo: repo, githubHost, ...credential, connectedBy: s.claims.upn || s.claims.email || s.claims.oid,
      });
      await dropPending();
      return NextResponse.json({ ok: true, git: view });
    }

    // Azure DevOps
    const org = String(body?.adoOrg || '').trim();
    const project = String(body?.adoProject || '').trim();
    const repoId = String(body?.repoId || '').trim();
    const repoName = String(body?.repoName || '').trim();
    if (!org || !project || !repoId) return fail('adoOrg, adoProject and repoId are required for Azure DevOps.', 400);
    const credential = await loadCredential();
    // Live connectivity probe.
    await adoListBranches(org, project, repoId, secret);
    const view = await saveBinding({
      workspaceId: params.id, provider, branch, folder, authMethod,
      adoOrg: org, adoProject: project, repoId, repoName,
      spnTenantId: authMethod === 'spn' ? String(body?.spnTenantId || '').trim() : undefined,
      spnClientId: authMethod === 'spn' ? String(body?.spnClientId || '').trim() : undefined,
      ...credential, connectedBy: s.claims.upn || s.claims.email || s.claims.oid,
    });
    await dropPending();
    return NextResponse.json({ ok: true, git: view });
  } catch (e: any) {
    if (e instanceof GitIntegrationError) return fail(e.message, e.status, { code: e.code });
    if (e?.status) return fail(e.message, e.status, { code: e.code, missing: e.missing });
    return fail(e?.message || 'Failed to connect', 500);
  }
}

export async function DELETE(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const resolved = await resolveAdminWorkspace(params.id);
  if (resolved.resp) return resolved.resp;
  await deleteBinding(params.id);
  return NextResponse.json({ ok: true });
}
