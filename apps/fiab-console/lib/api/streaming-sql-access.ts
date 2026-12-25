/**
 * Who may use the shared streaming SQL engine: a query needs access to the
 * streaming SQL item, a change needs edit access to it.
 *
 * Each view, source and sink belongs to the item that created it. Reading one, in
 * a query or as the input of a view or sink, needs access to that item; dropping
 * one needs edit access. An object without an owner, and a statement whose
 * objects Loom cannot tell, need a tenant admin.
 *
 * Free text can only create or drop a materialized view. A source or sink comes
 * from the form; a sink also needs a folder of a lakehouse the caller can edit.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { refusalOf } from '@/lib/api/dq-access';
import { createForItem, deleteRecorded, mayUseRecordedObject, readableRecords } from '@/lib/api/recorded-object-access';
import { dfsSuffix } from '@/lib/azure/cloud-endpoints';
import { objectRef, type OwnerItem } from '@/lib/azure/created-objects';
import { streamingObjectExists, type LakeSinkSpec } from '@/lib/azure/risingwave-client';
import { streamingScope } from '@/lib/sql/streaming-sql-scope';
import { admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';

type Allowed = { item: OwnerItem | null; denied?: undefined } | { denied: NextResponse };

const refOf = (name: string) => objectRef('stream', name);

async function streamingItem(session: SessionPayload, itemId: string | undefined, mode: 'read' | 'write'): Promise<Allowed> {
  const access = itemId ? await resolveItemAccessByOid(session, itemId, 'streaming-sql') : null;
  if (access && (mode === 'read' || access.canWrite)) return { item: access.item };
  const denied = requireTenantAdmin(session, {
    reason: mode === 'read'
      ? 'Running a streaming SQL query needs access to the streaming SQL item you are working in.'
      : 'Changing the streaming engine needs edit access to the streaming SQL item you are working in.',
    remediation: 'Save the item first, or ask its owner for access.',
  });
  return denied ? { denied } : { item: null };
}

async function denyObjects(session: SessionPayload, names: readonly string[], mode: 'read' | 'write'): Promise<NextResponse | null> {
  if (!requireTenantAdmin(session)) return null;
  for (const name of names) {
    if (await mayUseRecordedObject(session, refOf(name), mode)) continue;
    return requireTenantAdmin(session, {
      reason: `Loom has no record that a streaming SQL item you can ${mode === 'read' ? 'open' : 'edit'} created "${name}", so only a tenant admin can use it here.`,
      remediation: 'Use a source or view that your item created, ask for access to the item that created it, or ask a tenant admin.',
    });
  }
  return null;
}

/** A refusal, or null when `session` may run this query from the item. */
export async function denyStreamingQuery(session: SessionPayload, itemId: string | undefined, sql: string): Promise<NextResponse | null> {
  const { denied } = await streamingItem(session, itemId, 'read');
  if (denied) return denied;
  const scope = streamingScope(sql);
  if (scope.problem) {
    return requireTenantAdmin(session, {
      reason: `Loom cannot tell which streaming objects this statement reads (${scope.problem}), so only a tenant admin can run it.`,
      remediation: 'Write it as one plain SELECT over your sources and views, or ask a tenant admin.',
    });
  }
  return denyObjects(session, scope.reads, 'read');
}

/** One change: `typed` when the caller wrote the SQL, else `name` and `reads` come from the form that made it. */
export interface StreamingChange {
  sql: string;
  typed: boolean;
  /** The object a form creates. */
  name?: string;
  /** The objects it reads. */
  reads?: string[];
  sink?: LakeSinkSpec;
}

/** Run a change for the item, or refuse it. A new object is recorded on the item, and a dropped one is forgotten. */
export async function runStreamingChange<T>(
  session: SessionPayload, itemId: string | undefined, change: StreamingChange, run: () => Promise<T>,
): Promise<{ result: T; denied?: undefined } | { denied: NextResponse }> {
  const at = await streamingItem(session, itemId, 'write');
  if (at.denied) return { denied: at.denied };
  const scope = change.typed ? streamingScope(change.sql) : { kind: 'create', name: change.name, reads: change.reads ?? [], problem: undefined };
  if (scope.problem || (scope.kind !== 'create' && scope.kind !== 'drop')) {
    const denied = requireTenantAdmin(session, {
      reason: 'Only a tenant admin can run a statement other than one CREATE or DROP MATERIALIZED VIEW whose objects Loom can check'
        + `${scope.problem ? ` (${scope.problem})` : ''}.`,
      remediation: 'Use the source and sink forms, write the view as one plain SELECT, or ask a tenant admin.',
    });
    return denied ? { denied } : { result: await run() };
  }
  const { sink } = change;
  const denied = await denyObjects(session, scope.reads, 'read')
    ?? (sink ? await refusalOf(() => admitStorageRead(
      `abfss://${sink.container}@${sink.account || process.env.LOOM_LAKE_ACCOUNT || ''}.${dfsSuffix()}/${String(sink.path ?? '').trim().replace(/^\/+/, '')}`,
      session, { write: true },
    )) : null);
  if (denied) return { denied };
  const name = scope.name!;
  if (scope.kind === 'create') {
    return { result: await createForItem(session, at.item, refOf(name), 'streaming object', name, () => streamingObjectExists(name), run) };
  }
  let result: { value: T } | undefined;
  const refused = await deleteRecorded(refOf(name), 'streaming object', name, () => denyObjects(session, [name], 'write'), async () => { result = { value: await run() }; });
  return refused ? { denied: refused } : { result: result!.value };
}

/** The views, with the definition only where `session` may read the view. */
export async function withReadableDefinitions<V extends { name: string; schema: string; definition?: string }>(session: SessionPayload, views: readonly V[]): Promise<V[]> {
  if (!requireTenantAdmin(session)) return [...views];
  const open = views.length ? await readableRecords(session, views.map((v) => refOf(v.name))) : new Set<string>();
  return views.map((v) => (v.schema === 'public' && open.has(refOf(v.name)) ? v : { ...v, definition: undefined }));
}
