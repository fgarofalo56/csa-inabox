/**
 * Publish a deployed Loom App's HTTP endpoint as an Azure API Management API
 * (APP-W5 S3 — "publish app as API"). Near-copies the proven
 * ontology-sdk/[id]/publish flow: generate a minimal OpenAPI doc whose
 * serviceUrl is the app's live ACA URL, import it into APIM
 * (importApiFromOpenApi), record a Thread edge, gate on apimConfigGate. The
 * published API then shows up in the /marketplace APIs tab automatically.
 *
 * POST { path?, operations? }  → { ok, api }
 *   - agent-fastapi apps expose the known `POST /invoke` contract by default.
 *   - other apps get a passthrough `GET /` (edit operations in the APIM editor).
 * Azure-native (APIM + Container Apps) — no Fabric/Power BI.
 */
import { slugify } from '@/lib/util/trim';
import { NextRequest } from 'next/server';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { readAppRuntime, saveAppRuntime, LOOM_APP_RUNTIME_TYPE } from '@/lib/apps/runtime-store';
import { importApiFromOpenApi, apimConfigGate, ApimError } from '@/lib/azure/apim-client';
import { publishItemApi } from '@/lib/api/apim-access';
import { NameInUseError } from '@/lib/azure/created-objects';
import { recordThreadEdge } from '@/lib/thread/thread-edges';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function slug(s: string): string {
  return slugify(s || 'app', { allow: /[^a-z0-9]+/g, max: 55, fallback: 'app' });
}

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  if (!id || id === 'new') return apiError('Deploy the app first.', 400, { code: 'no_id' });
  try {
    const access = await resolveItemAccessByOid(session, id, LOOM_APP_RUNTIME_TYPE);
    if (!access) return apiError('Item not found', 404, { code: 'not_found' });
    if (!access.canWrite) return apiError('Read-only access', 403, { code: 'forbidden' });
    const rt = readAppRuntime(access.item);
    // Prefer the persisted URL; fall back to the LIVE container app's URL when
    // state is stale (deployed but rt.url not persisted — live receipt
    // 2026-07-19: the Overview showed the URL from the ACA fetch while rt.url
    // was empty, so publish wrongly reported "not deployed").
    let serviceUrl = (rt.url || '').trim();
    if (!serviceUrl && rt.containerAppName) {
      try { const { getApp } = await import('@/lib/azure/loom-apps-client'); serviceUrl = (await getApp(rt.containerAppName)).url || ''; }
      catch { /* fall through to the honest gate below */ }
    }
    if (!serviceUrl) return apiError('The app is not deployed yet — Deploy it, then publish its API.', 409, { code: 'not_deployed' });

    const gate = apimConfigGate();
    if (gate) {
      return apiError(`Azure API Management not configured: set ${gate.missing}.`, 503, {
        code: 'apim_not_configured',
        gate: { reason: 'The app API is published through Azure API Management (APIM-first).', remediation: `Set ${gate.missing} on the Console. No Microsoft Fabric required.` },
      });
    }

    const body = (await req.json().catch(() => ({}))) as { path?: string };
    const wantedId = slug(body.path || access.item.displayName || 'app') + '-app';
    const displayName = `${access.item.displayName || 'App'} (API)`;

    // Contract: agent-fastapi ships POST /invoke; anything else = root passthrough.
    const isAgent = rt.templateId === 'agent-fastapi';
    const paths: Record<string, unknown> = isAgent
      ? {
          '/invoke': {
            post: {
              summary: 'Invoke the agent',
              operationId: 'invoke',
              requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } } } },
              responses: { '200': { description: 'OK' } },
            },
          },
          '/health': { get: { summary: 'Health', operationId: 'health', responses: { '200': { description: 'OK' } } } },
        }
      : {
          '/': { get: { summary: 'App root', operationId: 'root', responses: { '200': { description: 'OK' } } } },
        };

    const openApi = {
      openapi: '3.0.1',
      info: { title: displayName, version: '1.0', description: `Loom App "${access.item.displayName}" published as an API (${rt.templateId || 'runtime'}).` },
      servers: [{ url: serviceUrl }],
      paths,
    };

    try {
      let apiPath = wantedId;
      const api = await publishItemApi(session, access.item, wantedId, rt.publishedApiId, (apiId) => {
        apiPath = apiId;
        return importApiFromOpenApi({
          apiId, displayName, path: apiId, format: 'openapi+json', value: JSON.stringify(openApi),
          serviceUrl,
        });
      });
      // APIM's import PUT response can omit properties.path/displayName — fall
      // back to the values we SENT (apiPath/displayName) so the receipt never
      // shows 'undefined' (live receipt 2026-07-19: banner said "API 'undefined'").
      const resolvedPath = api.path || apiPath;
      const resolvedName = api.name || apiPath;
      await saveAppRuntime(access.item, { publishedApiId: resolvedName, publishedApiPath: resolvedPath });
      await recordThreadEdge(session, {
        fromItemId: id, fromType: LOOM_APP_RUNTIME_TYPE, fromName: access.item.displayName,
        toItemId: resolvedName, toType: 'apim-api', toName: displayName, action: 'app-publish-apim',
      });
      return apiOk({ api: { id: api.id, name: resolvedName, path: resolvedPath, displayName: api.displayName || displayName }, serviceUrl, note: 'Published to Azure API Management — find it in the Marketplace → APIs tab.' });
    } catch (e: unknown) {
      if (e instanceof NameInUseError) return apiError(e.message, e.status, { code: e.code });
      const status = e instanceof ApimError ? (e.status || 502) : 502;
      return apiError(`APIM publish failed: ${e instanceof Error ? e.message : String(e)}`, status, { code: 'publish_failed' });
    }
  } catch (e) {
    return apiServerError(e, 'failed to publish the app API');
  }
});
