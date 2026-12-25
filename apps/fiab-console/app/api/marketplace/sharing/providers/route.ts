/**
 * GET  /api/marketplace/sharing/providers           → inbound providers (orgs / Databricks
 *                                                       Marketplace listings sharing data WITH us)
 *      ?withShares=true                              → also attach each provider's shares (bounded)
 * POST /api/marketplace/sharing/providers            → add an inbound provider from a recipient
 *                                                       activation profile { name, recipient_profile_str, comment? }
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { listProviders, listProviderShares, createProvider } from '@/lib/azure/unity-catalog-client';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { SHARE_SUBSCRIPTIONS_ADMIN_ONLY } from '@/lib/api/databricks-access';
import { resolveShareHost, sharingErrorResponse } from '../_lib';
import { logSafe } from '@/lib/util/log-safe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const s = getSession();
  if (!s) return NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 });
  try {
    const host = await resolveShareHost(req.nextUrl.searchParams.get('host'));
    const providers = await listProviders(host);
    if (req.nextUrl.searchParams.get('withShares') === 'true') {
      // Bounded enrichment — each provider's shares, best-effort, in parallel.
      const enriched = await Promise.all(
        providers.map(async (p) => ({
          ...p,
          shares: await listProviderShares(host, p.name).catch(() => []),
        })),
      );
      return NextResponse.json({ ok: true, host, providers: enriched });
    }
    return NextResponse.json({ ok: true, host, providers });
  } catch (e) {
    return sharingErrorResponse(e);
  }
}

export async function POST(req: NextRequest) {
  const s = getSession();
  if (!s) return NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 });
  const denied = requireTenantAdmin(s, SHARE_SUBSCRIPTIONS_ADMIN_ONLY);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({}));
    const name = String(body?.name || '').trim();
    const profile = String(body?.recipient_profile_str || '').trim();
    if (!name || !profile) {
      return NextResponse.json(
        { ok: false, error: 'name and recipient_profile_str are required' },
        { status: 400 },
      );
    }
    const host = await resolveShareHost(body?.host);
    const provider = await createProvider(host, { name, recipient_profile_str: profile, comment: body?.comment });
    // Keep the activation credential for downstream consumption (best-effort):
    // a lakehouse "Delta Sharing" shortcut can then reference this provider via
    // credentialRef { kind:'deltaSharing', keyVaultSecret:'loom-dsp-<name>' }
    // instead of making the user re-paste the credential file they just used.
    // Skipped silently when no Key Vault is wired — the paste-file path remains.
    let credentialSecret: string | undefined;
    try {
      const { putKeyVaultSecret, kvSecretsConfigGate } = await import('@/lib/azure/kv-secrets-client');
      if (!kvSecretsConfigGate()) {
        const saved = await putKeyVaultSecret(`loom-dsp-${name}`, profile);
        credentialSecret = saved.name;
      }
    } catch (e) {
      console.warn(`[sharing] provider '${logSafe(name)}' added but credential not stored in KV:`, logSafe((e as Error)?.message));
    }
    return NextResponse.json({ ok: true, host, provider, credentialSecret });
  } catch (e) {
    return sharingErrorResponse(e);
  }
}
