import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { getLivySession } from '@/lib/azure/synapse-dev-client';
import { NOT_YOUR_SPARK_SESSION } from '@/lib/api/synapse-access';
import { mayUseNotebookSession, type SparkOwnershipState } from '@/lib/notebook/run-ownership';

/** A 403, or null when `session` started this Spark session or leased it for the notebook. */
export async function denyOthersSession(
  session: SessionPayload, notebookId: string, workspaceId: string, pool: string, sessionId: number,
): Promise<NextResponse | null> {
  const { resource } = await (await itemsContainer()).item(notebookId, workspaceId).read<WorkspaceItem>();
  const state = (resource?.state || {}) as SparkOwnershipState;
  return mayUseNotebookSession(session, state, pool, sessionId, await getLivySession(pool, sessionId))
    ? null
    : NextResponse.json(NOT_YOUR_SPARK_SESSION, { status: 403 });
}
