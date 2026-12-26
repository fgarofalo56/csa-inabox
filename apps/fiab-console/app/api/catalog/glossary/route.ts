/**
 * Cross-source glossary ops.
 *
 * POST /api/catalog/glossary
 *   Body: {
 *     term: { name, longDescription?, glossaryGuid? },
 *     // optional cross-source apply target:
 *     applyTo?: {
 *       source: 'purview' | 'unity-catalog' | 'onelake',
 *       // purview: pass entityGuid directly
 *       entityGuid?: string,
 *       // unity-catalog / onelake: registerInPurview first via the
 *       // catalog/register route to get a guid, then this endpoint applies.
 *     }
 *   }
 *
 *   Returns: { ok, term: { guid, name }, applied?: boolean }
 *
 * The endpoint creates the term if it does not yet exist (Atlas dedupes
 * on `name` within a glossary) and optionally applies it to a known
 * Purview entity guid in one round-trip.
 *
 * Access: GET needs a session. POST is for a tenant admin, or for someone who
 * adds a term from a saved item they can edit; a term is then linked only to
 * that item's own Purview entry.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  createAtlasGlossaryTerm, applyGlossaryTerm, listGlossaryTerms,
  PurviewNotConfiguredError, PurviewError,
} from '@/lib/azure/purview-client';
import { withSession } from '@/lib/api/route-toolkit';
import { denyTerm } from '@/lib/api/catalog-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/catalog/glossary[?glossaryGuid=<g>]
 *   List business-glossary terms (Apache Atlas 2.2, classic Data Map). When
 *   glossaryGuid is omitted, defaults to the first glossary in the account.
 *   Real REST: GET {account}.purview.azure.com/datamap/api/atlas/v2/glossary/{guid}/terms
 *   https://learn.microsoft.com/purview/data-gov-api-atlas-2-2
 */
export const GET = withSession(async (req: NextRequest, { session: s }) => {
  const glossaryGuid = req.nextUrl.searchParams.get('glossaryGuid') || undefined;
  try {
    const terms = await listGlossaryTerms(glossaryGuid);
    return NextResponse.json({ ok: true, terms });
  } catch (e: any) {
    if (e instanceof PurviewNotConfiguredError) {
      return NextResponse.json({ ok: false, error: e.message, hint: e.hint }, { status: 501 });
    }
    const status = e instanceof PurviewError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: status || 500 });
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  let body: any = {};
  try { body = await req.json(); } catch { /* allow empty */ }
  const term = body.term as { name?: string; longDescription?: string; glossaryGuid?: string } | undefined;
  if (!term?.name) {
    return NextResponse.json({ ok: false, error: 'term.name required' }, { status: 400 });
  }
  const entityGuid = typeof body.applyTo?.entityGuid === 'string' ? body.applyTo.entityGuid : undefined;
  try {
    const denied = await denyTerm(req, session, entityGuid);
    if (denied) return denied;
    const created = await createAtlasGlossaryTerm({
      name: term.name,
      longDescription: term.longDescription,
      glossaryGuid: term.glossaryGuid,
    });
    let applied = false;
    if (entityGuid) {
      await applyGlossaryTerm(created.guid, entityGuid);
      applied = true;
    }
    return NextResponse.json({ ok: true, term: created, applied });
  } catch (e: any) {
    if (e instanceof PurviewNotConfiguredError) {
      return NextResponse.json({ ok: false, error: e.message, hint: e.hint }, { status: 501 });
    }
    const status = e instanceof PurviewError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: status || 500 });
  }
});
