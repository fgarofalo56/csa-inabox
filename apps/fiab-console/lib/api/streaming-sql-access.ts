/**
 * Who may use the shared streaming SQL engine: a query needs access to the
 * streaming SQL item, a change needs edit access to it. Free text can only
 * create, alter or drop a materialized view. A source or sink comes from the
 * form; a sink also needs a folder of a lakehouse the caller can edit.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { refusalOf } from '@/lib/api/dq-access';
import { dfsSuffix } from '@/lib/azure/cloud-endpoints';
import type { LakeSinkSpec } from '@/lib/azure/risingwave-client';
import { admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';

export async function denyStreamingItem(session: SessionPayload, itemId: string | undefined, mode: 'read' | 'write'): Promise<NextResponse | null> {
  const refusal = requireTenantAdmin(session, {
    reason: mode === 'read'
      ? 'Running a streaming SQL query needs access to the streaming SQL item you are working in.'
      : 'Changing the streaming engine needs edit access to the streaming SQL item you are working in.',
    remediation: 'Save the item first, or ask its owner for access.',
  });
  if (!refusal || !itemId) return refusal;
  const access = await resolveItemAccessByOid(session, itemId, 'streaming-sql');
  return access && (mode === 'read' || access.canWrite) ? null : refusal;
}

const VIEW_STATEMENT = /^(create|drop)\s+materialized\s+view\b/i;

/** The same for one change: `sql` is what the caller typed, `sink` the sink form. */
export async function denyStreamingChange(
  session: SessionPayload, itemId: string | undefined, change: { sql?: string; sink?: LakeSinkSpec },
): Promise<NextResponse | null> {
  const denied = await denyStreamingItem(session, itemId, 'write');
  if (denied) return denied;
  const text = change.sql?.trim().replace(/;$/, '');
  // The engine runs every statement of a text that holds more than one.
  if (text && (!VIEW_STATEMENT.test(text) || text.includes(';'))) {
    return requireTenantAdmin(session, {
      reason: 'Only a tenant admin can run a statement other than one CREATE or DROP MATERIALIZED VIEW here.',
      remediation: 'Use the source and sink forms, or ask a tenant admin.',
    });
  }
  const { sink } = change;
  if (!sink) return null;
  const account = sink.account || process.env.LOOM_LAKE_ACCOUNT || '';
  return refusalOf(() => admitStorageRead(`abfss://${sink.container}@${account}.${dfsSuffix()}/${String(sink.path ?? '').trim().replace(/^\/+/, '')}`, session, { write: true }));
}
