/**
 * ESTATE PAUSE - conditional (etag) writes to the pause snapshot document (#5348 review).
 *
 * `savePauseSnapshot` is an unconditional whole-document upsert. That is right for the handlers
 * that own the transition they write, and WRONG for a writer that loaded the snapshot before a
 * long ARM fan-out: it overwrites a resume that started meanwhile (RESUMING reverts to PAUSING) and
 * any stamp another reader recorded. Every write on the poll path therefore goes through here:
 * re-read the document with its etag, check it is still the PAUSING snapshot we mean, change ONLY
 * what we mean to change, and replace with `IfMatch`. A lost race is a result (`conflict`), never an
 * error and never a retry-until-it-works: the caller does nothing and the next poll tries again.
 * Same Cosmos pattern as lib/access/grant-intents.ts (`accessCondition: IfMatch`).
 *
 * The logic is written against `SnapshotIO` so tests can interleave two readers deterministically;
 * `cosmosSnapshotIO` is the thin adapter over the real container.
 */
import { ESTATE_PAUSE_DOC_ID, ESTATE_PAUSE_DOC_KIND } from './pause-orchestrator';
import { deserializePauseSnapshot, type EstatePauseSnapshot, type PausedResourceSnapshot } from './pause-state';

export interface SnapshotIO {
  read(): Promise<{ snapshot: EstatePauseSnapshot; etag: string } | null>;
  replace(snapshot: EstatePauseSnapshot, etag: string): Promise<'ok' | 'conflict'>;
}

export type CasFailure = 'gone' | 'not-pausing' | 'no-entry' | 'aborted' | 'conflict' | 'error';
export type CasResult = { ok: true; snapshot: EstatePauseSnapshot; entry?: PausedResourceSnapshot } | { ok: false; reason: CasFailure; detail: string };

const fail = (reason: CasFailure, detail: string): CasResult => ({ ok: false, reason, detail });

/** The real container. A 412 (etag mismatch) is `conflict`; anything else propagates to the caller's catch. */
export function cosmosSnapshotIO(tenantId: string): SnapshotIO {
  return {
    async read() {
      const { maintenanceJobsContainer } = await import('@/lib/azure/cosmos-client');
      const c = await maintenanceJobsContainer();
      const { resource } = await c.item(ESTATE_PAUSE_DOC_ID, tenantId).read<{ kind?: string; snapshot: unknown; _etag?: string }>();
      if (!resource || resource.kind !== ESTATE_PAUSE_DOC_KIND || !resource._etag) return null;
      return { snapshot: deserializePauseSnapshot(resource.snapshot), etag: resource._etag };
    },
    async replace(snapshot, etag) {
      const { maintenanceJobsContainer } = await import('@/lib/azure/cosmos-client');
      const c = await maintenanceJobsContainer();
      try {
        await c.item(ESTATE_PAUSE_DOC_ID, tenantId).replace(
          { id: ESTATE_PAUSE_DOC_ID, tenantId, kind: ESTATE_PAUSE_DOC_KIND, snapshot, updatedAt: new Date().toISOString() },
          { accessCondition: { type: 'IfMatch', condition: etag } },
        );
        return 'ok';
      } catch (e) {
        const code = (e as { code?: number; statusCode?: number })?.code ?? (e as { statusCode?: number })?.statusCode;
        if (code === 412) return 'conflict';
        throw e;
      }
    },
  };
}

async function guarded(io: SnapshotIO, fn: () => Promise<CasResult>): Promise<CasResult> {
  try {
    return await fn();
  } catch (e) {
    return fail('error', e instanceof Error ? e.message.slice(0, 200) : String(e));
  }
}

/**
 * Change ONE entry of the CURRENT snapshot, only while it is the PAUSING snapshot `snapshotId`.
 * `fn` sees the FRESH entry and returns its replacement, or null to change nothing (`aborted`).
 */
export function updatePausingEntry(
  io: SnapshotIO,
  snapshotId: string,
  resourceId: string,
  fn: (fresh: PausedResourceSnapshot) => PausedResourceSnapshot | null,
): Promise<CasResult> {
  return guarded(io, async () => {
    const cur = await io.read();
    if (!cur) return fail('gone', 'the pause snapshot could not be read');
    if (cur.snapshot.id !== snapshotId || cur.snapshot.state !== 'PAUSING') {
      return fail('not-pausing', `the stored snapshot is ${cur.snapshot.id === snapshotId ? '' : 'a different one, '}${cur.snapshot.state}, not the PAUSING snapshot this poll read`);
    }
    const at = cur.snapshot.resources.findIndex((r) => r.resourceId.toLowerCase() === resourceId.toLowerCase());
    if (at < 0) return fail('no-entry', `${resourceId} is not in the stored snapshot`);
    const next = fn(cur.snapshot.resources[at]);
    if (!next) return fail('aborted', 'the stored entry no longer warrants the change');
    const resources = cur.snapshot.resources.map((r, i) => (i === at ? next : r));
    const snapshot = { ...cur.snapshot, resources, updatedAt: new Date().toISOString() };
    if ((await io.replace(snapshot, cur.etag)) === 'conflict') return fail('conflict', 'another writer changed the snapshot first');
    return { ok: true, snapshot, entry: next };
  });
}

/** Is the stored snapshot still PAUSING under `snapshotId` with an entry satisfying `holds`? A read, no write. */
export function confirmPausingEntry(
  io: SnapshotIO,
  snapshotId: string,
  resourceId: string,
  holds: (fresh: PausedResourceSnapshot) => boolean,
): Promise<CasResult> {
  return guarded(io, async () => {
    const cur = await io.read();
    if (!cur) return fail('gone', 'the pause snapshot could not be read');
    if (cur.snapshot.id !== snapshotId || cur.snapshot.state !== 'PAUSING') return fail('not-pausing', `the stored snapshot is ${cur.snapshot.state}`);
    const entry = cur.snapshot.resources.find((r) => r.resourceId.toLowerCase() === resourceId.toLowerCase());
    if (!entry || !holds(entry)) return fail('aborted', 'the stored entry changed');
    return { ok: true, snapshot: cur.snapshot, entry };
  });
}

/** PAUSING -> PAUSED on the FRESH document (its entries, not the poll's stale copy), only while still PAUSING. */
export function promotePausing(io: SnapshotIO, snapshotId: string, now = new Date().toISOString()): Promise<CasResult> {
  return guarded(io, async () => {
    const cur = await io.read();
    if (!cur) return fail('gone', 'the pause snapshot could not be read');
    if (cur.snapshot.id !== snapshotId || cur.snapshot.state !== 'PAUSING') return fail('not-pausing', `the stored snapshot is ${cur.snapshot.state}`);
    const snapshot = { ...cur.snapshot, state: 'PAUSED' as const, pausedAt: now, updatedAt: now };
    if ((await io.replace(snapshot, cur.etag)) === 'conflict') return fail('conflict', 'another writer changed the snapshot first');
    return { ok: true, snapshot };
  });
}

/** The fields a poll-side writer may have added to the stored entries since a resume loaded them. */
export function mergeFreshEntryFields(next: EstatePauseSnapshot, fresh: EstatePauseSnapshot | null): EstatePauseSnapshot {
  if (!fresh || fresh.id !== next.id) return next;
  const byId = new Map(fresh.resources.map((r) => [r.resourceId.toLowerCase(), r]));
  return {
    ...next,
    resources: next.resources.map((r) => {
      const f = byId.get(r.resourceId.toLowerCase());
      if (!f) return r;
      return {
        ...r,
        ...(f.nativeStoppedAt && !r.nativeStoppedAt ? { nativeStoppedAt: f.nativeStoppedAt } : {}),
        ...(f.restoreRangeOnly && !r.restoreRangeOnly ? { restoreRangeOnly: true, prePausePowerState: f.prePausePowerState } : {}),
      };
    }),
  };
}

/**
 * The resume's write. A resume loaded its snapshot, then dispatched for minutes; a poll may have
 * stamped an entry in between, and a plain upsert would erase the stamp (resume would then refuse to
 * start an app Loom stopped). Re-read, merge the stamps in, replace with the etag; retry on a lost race.
 */
export async function saveResumeMerged(io: SnapshotIO, next: EstatePauseSnapshot, attempts = 4): Promise<{ ok: boolean; merged: EstatePauseSnapshot; detail?: string }> {
  let merged = next;
  for (let i = 0; i < attempts; i += 1) {
    const cur = await io.read();
    merged = mergeFreshEntryFields(next, cur?.snapshot ?? null);
    if (!cur) return { ok: false, merged, detail: 'the stored snapshot could not be read' };
    if ((await io.replace(merged, cur.etag)) === 'ok') return { ok: true, merged };
  }
  return { ok: false, merged, detail: `the snapshot kept changing underneath the resume write (${attempts} attempts)` };
}
