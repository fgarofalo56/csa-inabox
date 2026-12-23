/**
 * The tenant id the synthetic monitor puts in its minted session when it reads the estate
 * pause record.
 *
 * The record is partitioned by `tenantScopeId(session)`, which is the `tid` claim and only
 * falls back to `oid` without one. The monitor's minted session had no `tid`, so the console
 * looked in the automation identity's own partition, found nothing and answered "running"
 * while the estate was paused. The job runs in the estate tenant as the console UAMI, so the
 * `tid` of its managed-identity token is the right partition.
 */
type Env = Record<string, string | undefined>;

export type TenantResolution = { ok: true; tid: string } | { ok: false; reason: string };

/** The `tid` claim of a JWT, or null. No signature check: it only picks which record to ask for. */
export function tenantIdFromToken(token: unknown): string | null {
  if (typeof token !== 'string') return null;
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const tid = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as { tid?: unknown }).tid;
    return typeof tid === 'string' && tid ? tid : null;
  } catch {
    return null;
  }
}

export async function resolveMonitorTenantId(env: Env, fetchFn: typeof fetch = fetch): Promise<TenantResolution> {
  const explicit = (env.AZURE_TENANT_ID || '').trim();
  if (explicit) return { ok: true, tid: explicit };
  const endpoint = env.IDENTITY_ENDPOINT;
  const header = env.IDENTITY_HEADER;
  if (!endpoint || !header) return { ok: false, reason: 'no AZURE_TENANT_ID and no managed-identity endpoint' };
  try {
    const url = new URL(endpoint);
    // Same resource id in every Azure cloud.
    url.searchParams.set('resource', 'https://storage.azure.com/');
    url.searchParams.set('api-version', '2019-08-01');
    if (env.LOOM_UAMI_CLIENT_ID) url.searchParams.set('client_id', env.LOOM_UAMI_CLIENT_ID);
    const res = await fetchFn(url.toString(), {
      headers: { 'X-IDENTITY-HEADER': header },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { ok: false, reason: `managed-identity token request answered ${res.status}` };
    const tid = tenantIdFromToken(((await res.json()) as { access_token?: unknown }).access_token);
    return tid ? { ok: true, tid } : { ok: false, reason: 'managed-identity token carried no tid' };
  } catch (e) {
    return { ok: false, reason: `managed-identity token request failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}
