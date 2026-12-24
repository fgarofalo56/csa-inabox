/**
 * POST /api/dab/[id]/preview/rest
 *   body { restBasePath, entityPath, pkSegment?, select?, filter?, orderby?,
 *          first?, after?, role? }
 *   → server-side proxy of a real DAB REST read against the configured runtime
 *     (X-MS-API-ROLE honored). Returns { status, body, url }.
 *
 *   HONEST GATE: when the item's saved DAB config defines ZERO entities, the
 *   runtime can only 404 (EntityNotFound) — return a structured 409 naming the
 *   real cause + the editor flow that fixes it instead of the raw passthrough.
 *   When entities exist but the requested entityPath matches none of them, the
 *   passthrough is kept and the available entity paths are added to the result.
 *
 *   Needs access to the item. An editor can choose a role that the entity defines;
 *   otherwise the read runs as anonymous, except for a tenant admin.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { jerr } from '../../../../items/_lib/item-crud';
import { dabPreviewItem, dabPreviewRole, entityRestPath, isKeySegment } from '../../../_lib/dab-preview-access';
import { dabRuntimeGate, proxyRest } from '../../../_lib/dab-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const found = await dabPreviewItem(session, params.id); if ('denied' in found) return found.denied;
  const gate = dabRuntimeGate();
  if (gate) {
    return NextResponse.json({ ok: false, gate, error: `DAB runtime not provisioned: set ${gate.missing}.` }, { status: 503 });
  }
  const body = await req.json().catch(() => ({}));
  const restBasePath = String(body.restBasePath || '/api');
  const entityPath = String(body.entityPath || '');
  if (!entityPath) return jerr('entityPath is required', 400);
  const pkSegment = body.pkSegment ? String(body.pkSegment) : '';
  if (!isKeySegment(pkSegment)) return jerr('pkSegment must name one row as "/column/value", without "." or ".." segments.', 400);

  const wanted = entityPath.startsWith('/') ? entityPath : `/${entityPath}`;
  const { entities } = found.preview;
  if (entities && entities.length === 0) {
    return NextResponse.json({
      ok: false,
      error: 'This Data API has no entities yet.',
      code: 'no_entities',
      gate: {
        reason: 'This Data API has no entities yet — its DAB config defines zero tables, views, or stored procedures, so every REST read returns EntityNotFound.',
        remediation: 'Open the Data API builder editor\'s "Entities" stage and add at least one table, view, or stored procedure from the schema picker, then save and retry the preview.',
      },
    }, { status: 409 });
  }

  const as = await dabPreviewRole(session, found.preview, body.role, { restBasePath, entityPath: wanted, pkSegment }); if ('denied' in as) return as.denied;

  try {
    const result = await proxyRest(restBasePath, {
      entityPath: wanted,
      pkSegment: pkSegment || undefined,
      select: body.select ? String(body.select) : undefined,
      filter: body.filter ? String(body.filter) : undefined,
      orderby: body.orderby ? String(body.orderby) : undefined,
      first: body.first !== undefined ? Number(body.first) : undefined,
      after: body.after ? String(body.after) : undefined,
      role: as.role,
    });
    // Entities exist but the requested path matches none of them → keep the raw
    // DAB passthrough, and name the entity paths that WOULD work.
    if (entities && entities.length > 0) {
      const available = entities.map(entityRestPath);
      if (!available.some((p) => p.toLowerCase() === wanted.toLowerCase())) {
        return NextResponse.json({
          ok: true,
          ...result,
          availableEntities: available,
          hint: `Requested entityPath "${wanted}" does not match any configured entity. Available entities: ${available.join(', ')}.`,
        });
      }
    }
    return NextResponse.json({ ok: true, ...result });
  } catch (e: any) {
    return jerr(e?.message || String(e), 502);
  }
});
