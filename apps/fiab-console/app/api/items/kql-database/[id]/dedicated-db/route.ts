/**
 * GET/POST /api/items/kql-database/[id]/dedicated-db - the "Dedicated KQL
 * database" opt-in (#5614). See `app/api/items/_lib/kql-dedicated-db-handlers.ts`.
 *
 * Both verbs authorize the caller against the KQL database ITEM
 * (`guardAdxItemRequest`: owner -> tenant admin -> shared ACL). POST is
 * write-roles only; GET also admits read roles.
 */
import type { NextRequest } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { guardAdxItemRequest } from '../../../_lib/adx-item-scope';
import { dedicatedKqlGet, dedicatedKqlPost, DEDICATED_KQL_NOT_FOUND } from '../../../_lib/kql-dedicated-db-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'kql-database';

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { params }) => {
  const guard = await guardAdxItemRequest({
    itemId: params.id, itemType: ITEM_TYPE, notFound: DEDICATED_KQL_NOT_FOUND[ITEM_TYPE], allowReadRoles: true,
  });
  if (guard.res) return guard.res;
  return dedicatedKqlGet(guard.ctx);
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { params }) => {
  const guard = await guardAdxItemRequest({
    itemId: params.id, itemType: ITEM_TYPE, notFound: DEDICATED_KQL_NOT_FOUND[ITEM_TYPE],
  });
  if (guard.res) return guard.res;
  return dedicatedKqlPost(req, guard.ctx);
});
