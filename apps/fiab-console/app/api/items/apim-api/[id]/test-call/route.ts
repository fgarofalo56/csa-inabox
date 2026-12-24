/**
 * POST /api/items/apim-api/[id]/test-call
 *   Executes a real request through the APIM gateway (the in-portal Test
 *   console). Body: { method, urlTemplate, headers?, query?, body?,
 *                     subscriptionId?, subscriptionKey? }
 *   The route resolves the API's path + the gateway URL server-side, then
 *   attaches an Ocp-Apim-Subscription-Key chosen by precedence:
 *     subscriptionKey (manual) → subscriptionId (one the caller manages,
 *     resolved via listSecrets) → for a tenant admin, the all-access "master"
 *     subscription (last resort); for everyone else, no key.
 *   The caller needs an active subscription that covers the API, or edit access
 *   to the item that published it; a tenant admin can call any API.
 *   The browser never has to hold a key for the selected-subscription path.
 *   Returns { ok, status, statusText, headers, body, keySource }.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { denyApiCall } from '@/lib/api/apim-call-access';
import { denySubscriptionAccess } from '@/lib/api/marketplace-access';
import { getApi, testApiCall, ApimError } from '@/lib/azure/apim-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const id = params.id;
  const b = await req.json().catch(() => ({}));
  const method = String(b?.method || 'GET').toUpperCase();
  const urlTemplate = String(b?.urlTemplate || '');
  const subscriptionId = typeof b?.subscriptionId === 'string' ? b.subscriptionId.trim() : '';
  try {
    if (subscriptionId) {
      const denied = denySubscriptionAccess(session, subscriptionId); if (denied) return denied;
    }
    const api = await getApi(id);
    if (!api) return NextResponse.json({ ok: false, error: 'API not found' }, { status: 404 });
    const headers = (b?.headers && typeof b.headers === 'object') ? b.headers : undefined;
    const query = (b?.query && typeof b.query === 'object') ? b.query : undefined;
    const denied = await denyApiCall(session, api, urlTemplate, { headers, query }); if (denied) return denied;
    const result = await testApiCall({
      apiPath: api.path || '',
      urlTemplate,
      method,
      headers,
      query,
      body: typeof b?.body === 'string' ? b.body : undefined,
      subscriptionId: subscriptionId || undefined,
      subscriptionKey: typeof b?.subscriptionKey === 'string' && b.subscriptionKey.trim() ? b.subscriptionKey.trim() : undefined,
      masterKey: isTenantAdmin(session),
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (e: any) {
    const status = e instanceof ApimError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), status }, { status });
  }
});
