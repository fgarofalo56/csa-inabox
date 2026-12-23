/**
 * GET  /api/items/lakebase-postgres/[id]/replicas
 *   List read replicas of the item's bound Flexible Server (ARM .../replicas).
 *
 * POST /api/items/lakebase-postgres/[id]/replicas
 *   Create an async read replica (createMode: Replica) for DR / read-scale.
 *   Body: { newServerName, resourceGroup?, location? }
 */
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { apiOk, apiError, apiServerError, apiHonestError } from '@/lib/api/respond';
import { listReplicas, createReplica, PostgresError } from '@/lib/azure/postgres-flex-client';
import { PROVISION_TAG } from '@/lib/azure/postgres-connection-record';
import { assertNewPostgresServer, copyRefusal, withCreatedServer } from '@/lib/azure/postgres-server-binding';
import { saveLakebase } from '@/lib/lakebase/lakebase-store';
import { authItem, isError, requireBoundServer } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const r = await authItem(id);
  if (isError(r)) return r.error;
  const bound = await requireBoundServer(r.state);
  if ('error' in bound) return bound.error;
  try {
    const replicas = await listReplicas(bound.server.id || bound.server.name);
    return apiOk({ replicas });
  } catch (e) {
    if (e instanceof PostgresError) return apiHonestError(e.message, e.status >= 400 && e.status < 600 ? e.status : 502);
    return apiServerError(e, 'failed to list replicas');
  }
}

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const r = await authItem(id, { write: true });
  if (isError(r)) return r.error;
  const bound = await requireBoundServer(r.state);
  if ('error' in bound) return bound.error;

  let body: any;
  try { body = await req.json(); } catch { return apiError('Invalid JSON', 400, { code: 'bad_json' }); }
  const newServerName = String(body?.newServerName || '').trim();
  if (!newServerName) return apiError('newServerName required', 400);
  const refusal = copyRefusal(r.session, r, bound.server);
  if (refusal) return apiError(refusal, 403, { code: 'admin_only' });

  try {
    await assertNewPostgresServer(
      newServerName,
      (typeof body?.resourceGroup === 'string' && body.resourceGroup) || bound.server.resourceGroup || '',
    );
    const provisionId = randomUUID();
    const result = await createReplica({
      tags: { [PROVISION_TAG]: provisionId },
      sourceServerNameOrId: bound.server.id || bound.server.name,
      newServerName,
      resourceGroup: typeof body?.resourceGroup === 'string' ? body.resourceGroup : undefined,
      location: typeof body?.location === 'string' ? body.location : undefined,
    });
    if (!result.ok) return apiHonestError(result.error, result.status >= 400 && result.status < 600 ? result.status : 502);
    const { createdServers } = await withCreatedServer(r.state.createdServers, result.id, provisionId);
    await saveLakebase(r.item, { createdServers });
    return apiOk({ replica: result }, { status: 202 });
  } catch (e) {
    if (e instanceof PostgresError) return apiHonestError(e.message, e.status >= 400 && e.status < 600 ? e.status : 502);
    return apiServerError(e, 'replica create failed');
  }
}
