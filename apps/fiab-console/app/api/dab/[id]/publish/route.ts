/**
 * POST /api/dab/[id]/publish
 *   body { displayName?, path?, productId?, subscriptionRequired? }
 *   → fetch the running DAB runtime's OpenAPI doc, import it into APIM as a REST
 *     API, optionally add it to a product + create a subscription, surfacing the
 *     keys. All real APIM control-plane via the existing apim-client.
 *
 * Needs write access to the item. Its API is always `dab-<item id>`. An API that
 * already has that id is updated only when the item recorded creating it; a
 * tenant admin can hand it to the item by publishing. The path is `dab/<item id>`
 * or one below it; an API that already has another path keeps it when the
 * request names none. A product needs the access
 * of `lib/api/apim-access`, and the subscription belongs to the caller.
 *
 * Honest gates:
 *   - DAB runtime unset (LOOM_DAB_PREVIEW_URL) → 503 (can't fetch OpenAPI).
 *   - APIM unconfigured (LOOM_SUBSCRIPTION_ID/LOOM_APIM_NAME) → importApiFromOpenApi
 *     throws; surfaced as 503 with the missing var.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withWorkspaceOwner } from '@/lib/api/route-toolkit';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { denyApimObjectAccess } from '@/lib/api/apim-access';
import { ownSubscriptionId } from '@/lib/api/marketplace-access';
import { itemsRecording, NameInUseError, objectRef, recordCreatedObject } from '@/lib/azure/created-objects';
import { jerr } from '../../../items/_lib/item-crud';
import { dabRuntimeGate, fetchOpenApi } from '../../_lib/dab-runtime';
import {
  apimConfigGate,
  importApiFromOpenApi,
  addApiToProduct,
  createSubscription,
  getApi,
  getSubscription,
  getSubscriptionKeys,
} from '@/lib/azure/apim-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withWorkspaceOwner('data-api-builder', async (req: NextRequest, { session, item }) => {
  const { id } = item;

  const dabGate = dabRuntimeGate();
  if (dabGate) {
    return NextResponse.json(
      { ok: false, gate: dabGate, error: `Cannot publish: the DAB runtime is not provisioned (set ${dabGate.missing}). The OpenAPI document is read from the running engine.` },
      { status: 503 },
    );
  }
  const apimGate = apimConfigGate();
  if (apimGate) {
    return NextResponse.json(
      { ok: false, gate: apimGate, error: `APIM not configured: set ${apimGate.missing}.` },
      { status: 503 },
    );
  }

  const body = await req.json().catch(() => ({}));
  const apiId = `dab-${id}`;
  const wanted = String(body.path ?? '').trim();
  const restBasePath = String(body.restBasePath || '/api');

  if (!restBasePath.startsWith('/')) return jerr('restBasePath must start with "/"', 400);
  const productId = body.productId ? String(body.productId) : '';

  try {
    if (productId) {
      const denied = await denyApimObjectAccess(req, session, 'product', productId); if (denied) return denied;
    }
    const ref = objectRef('api', apiId);
    const owners = await itemsRecording(ref);
    const recorded = owners.some((o) => o.id === id);
    const existing = await getApi(apiId);
    if (existing && !recorded && (owners.length || !isTenantAdmin(session))) throw new NameInUseError('API', apiId);
    const root = `dab/${id}`;
    const path = wanted || existing?.path || root;
    if (path !== existing?.path && path !== root && !(path.startsWith(`${root}/`) && /^[\w-]+(\/[\w-]+)*$/.test(path))) {
      return jerr(`The path must be "${root}" or start with "${root}/", with letters, digits, "-", "_" and "/" only.`, 400);
    }

    // 1. Pull the permission-aware OpenAPI doc from the running DAB engine.
    const { status, doc } = await fetchOpenApi(restBasePath);
    if (status >= 400 || !doc || typeof doc !== 'object') {
      return jerr(`DAB runtime returned ${status} for the OpenAPI document; ensure the engine is running this config.`, 502);
    }

    // 2. Import it into APIM as a REST API.
    const api = await importApiFromOpenApi({
      apiId,
      displayName: body.displayName ? String(body.displayName) : apiId,
      path,
      format: 'openapi+json',
      value: JSON.stringify(doc),
    });
    if (!recorded) await recordCreatedObject(item, ref);

    // 3. Optionally add to a product + create a subscription, surface keys.
    let subscription: { id: string; primaryKey?: string; secondaryKey?: string } | undefined;
    if (productId) {
      await addApiToProduct(productId, apiId);
      if (body.subscriptionRequired) {
        const displayName = `${apiId} ${productId}`;
        const sid = ownSubscriptionId(session, displayName);
        const sub = (await getSubscription(sid)) ?? await createSubscription({ sid, displayName, product: productId });
        const subId = sub.name || sub.id || sid;
        const keys = await getSubscriptionKeys(subId);
        subscription = { id: subId, primaryKey: keys.primaryKey, secondaryKey: keys.secondaryKey };
      }
    }

    return NextResponse.json({ ok: true, api, subscription });
  } catch (e: any) {
    const msg = e?.message || String(e);
    if (e instanceof NameInUseError) return NextResponse.json({ ok: false, code: e.code, error: msg }, { status: e.status });
    // apim-client throws "APIM service not configured: set X" — surface as 503.
    if (/not configured/i.test(msg)) {
      return NextResponse.json({ ok: false, error: msg }, { status: 503 });
    }
    return jerr(msg, 502);
  }
});
