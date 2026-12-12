/**
 * GET/POST /api/items/kql-database/[id]/dedicated-db - the "Dedicated KQL
 * database" opt-in (#5614). See `app/api/items/_lib/kql-dedicated-db-handlers.ts`.
 */
import { withSession } from '@/lib/api/route-toolkit';
import { kqlDedicatedDbHandlers } from '../../../_lib/kql-dedicated-db-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const h = kqlDedicatedDbHandlers('kql-database');
export const GET = withSession<{ id: string }>(h.GET);
export const POST = withSession<{ id: string }>(h.POST);
