/**
 * POST /api/items/eventhouse/[id]/ingest/preview
 *
 * Schema-preview step for the Get-Data wizard. Returns the detected columns +
 * a few sample rows BEFORE the real `.ingest` runs, so the operator can confirm
 * the shape. Three modes (selected the same way as the sibling ingest route):
 *
 *   1. multipart/form-data:  field `file` → parse first bytes, return schema.
 *   2. application/json { url, format? }: peek the first ~16 KB of an ADLS Gen2
 *        / Blob object. The host is a storage host of this cloud. A SAS URL
 *        (sig=) is fetched with its own grant and no token; any other path must
 *        be one the caller may read (`admitStorageRead`), and is then read with
 *        the Console identity. Redirects are not followed.
 *   3. application/json { kind:'eventhub', eventHubName, consumerGroup }: streams
 *        have no static schema, so we return an honest summary instead of rows.
 *
 * Per .claude/rules/no-vaporware.md — real file bytes / real blob fetch, never
 * a mock array. A blob that the cluster/UAMI can't read returns the storage
 * error verbatim so the operator knows exactly which RBAC grant is missing.
 */

import { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { admitSasUrl, admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';
import { detectSchema } from '@/lib/ingest/schema-detect';
import { guardAdxItemRequest } from '../../../../_lib/adx-item-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PREVIEW_BYTES = 16 * 1024; // 16 KB is plenty for header + a few rows
const STORAGE_SCOPE = 'https://storage.azure.com/.default';

// ACA-first UAMI chain (see lib/azure/arm-credential.ts — the ACA MI token bug).
const credential = uamiArmCredential();

async function handleFile(req: NextRequest): Promise<NextResponse> {
  const form = await req.formData();
  const file = form.get('file') as File | null;
  if (!file) return NextResponse.json({ ok: false, error: 'file is required' }, { status: 400 });
  const slice = file.slice(0, PREVIEW_BYTES);
  const text = new TextDecoder().decode(await slice.arrayBuffer());
  const preview = detectSchema(text, file.name || '');
  if (!preview.columns.length) {
    return NextResponse.json({ ok: false, error: 'could not detect any columns in the file' }, { status: 400 });
  }
  return NextResponse.json({ ok: true, ...preview });
}

async function handleUrl(session: SessionPayload, body: any): Promise<NextResponse> {
  const rawUrl = String(body?.url || '').trim();
  if (!rawUrl) return NextResponse.json({ ok: false, error: 'url is required' }, { status: 400 });
  if (!/^(abfss|https):\/\//i.test(rawUrl)) {
    return NextResponse.json({ ok: false, error: 'url must be an abfss:// or https:// path' }, { status: 400 });
  }
  const nameHint = String(body?.format || '') === 'json' ? 'x.json' : rawUrl;
  const sasUrl = admitSasUrl(rawUrl);
  const target = sasUrl ?? (await admitStorageRead(rawUrl, session)).url;

  const headers: Record<string, string> = { Range: `bytes=0-${PREVIEW_BYTES - 1}` };
  if (!sasUrl) {
    // Managed-identity auth against the DFS / Blob endpoint.
    const tok = await credential.getToken(STORAGE_SCOPE);
    if (!tok?.token) {
      return NextResponse.json({ ok: false, error: 'failed to acquire storage token (managed identity)' }, { status: 401 });
    }
    headers['Authorization'] = `Bearer ${tok.token}`;
    headers['x-ms-version'] = '2021-08-06';
  }

  let res: Response;
  try {
    res = await fetch(target, { headers, cache: 'no-store', redirect: 'manual' });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: `fetch failed: ${e?.message || String(e)}` }, { status: 502 });
  }
  if (res.status >= 300 && res.status < 400) {
    return NextResponse.json({ ok: false, error: 'The storage host answered with a redirect, which Loom does not follow.' }, { status: 502 });
  }
  if (!res.ok && res.status !== 206) {
    const detail = (await res.text().catch(() => '')).slice(0, 400);
    const hint = res.status === 403
      ? ' (the Console UAMI / ADX cluster MI likely lacks "Storage Blob Data Reader" on this account — run scripts/csa-loom/grant-adx-storage-rbac.sh)'
      : '';
    return NextResponse.json(
      { ok: false, error: `storage read failed (${res.status})${hint}: ${detail}`, status: res.status },
      { status: res.status },
    );
  }
  const text = await res.text();
  const preview = detectSchema(text, nameHint);
  if (!preview.columns.length) {
    return NextResponse.json({ ok: false, error: 'could not detect any columns in the object preview' }, { status: 422 });
  }
  return NextResponse.json({ ok: true, ...preview });
}

function handleEventHub(body: any): NextResponse {
  const eventHubName = String(body?.eventHubName || '').trim();
  const consumerGroup = String(body?.consumerGroup || '$Default').trim() || '$Default';
  if (!eventHubName) {
    return NextResponse.json({ ok: false, error: 'eventHubName is required' }, { status: 400 });
  }
  return NextResponse.json({
    ok: true,
    kind: 'eventhub',
    streaming: true,
    summary:
      `Streaming connection to "${eventHubName}" / consumer group "${consumerGroup}". ` +
      'Schema is inferred from the first arriving JSON events once the data connection warms up (typically <60s) — no static preview.',
  });
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  // The preview is the first step of the item's ingest, so it asks for the same access.
  const guard = await guardAdxItemRequest({ itemId: id, itemType: 'eventhouse', notFound: 'eventhouse not found' });
  if (guard.res) return guard.res;

  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    try { return await handleFile(req); }
    catch (e: any) { return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 400 }); }
  }
  const body = await req.json().catch(() => ({}));
  const kind = String(body?.kind || '').toLowerCase();
  if (kind === 'eventhub') return handleEventHub(body);
  // default: URL (onelake / blob) preview
  try { return await handleUrl(guard.ctx.session, body); }
  catch (e: any) { return ownStoreResponse(e) ?? NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 }); }
}
