// DICOM purge (W3-5): after the retention window, remove the blobs of soft-deleted instances. Pure planning plus a runner
// over two ports; no host adapter is registered yet (needs a live stamp, see the PR). Rules:
//  - nothing is purged before deletedAt + retention (inclusive at the boundary), and a tenant under legal hold or
//    immutability purges nothing at all (ADR-004: a lifecycle delete never removes a held version);
//  - a blob path outside `<tenant>/` is refused, so a bad row cannot delete another tenant's pixel data;
//  - "purged" is claimed only after a read-back shows the blob absent.
import { JobFailure } from './types.js';

export interface SoftDeletedInstance {
  blobPath: string;
  /** When the DICOM delete (the 404 point) happened. */
  deletedAt: string;
}

export interface PurgeHold {
  legalHold: boolean;
  immutability: boolean;
}

export interface PurgePlan {
  due: SoftDeletedInstance[];
  notDue: number;
  heldBy: 'legal-hold' | 'immutability' | null;
}

export interface PurgeHost {
  /** Soft-deleted instances of the tenant. Throws on a failed read; never returns [] for a failure. */
  listSoftDeleted(tenant: string): Promise<SoftDeletedInstance[]>;
  /** Delete the blob and all its versions. Throws on failure. */
  purgeBlob(blobPath: string): Promise<void>;
  /** Read-back after the delete. */
  blobExists(blobPath: string): Promise<boolean>;
}

export interface PurgeResult {
  purged: string[];
  failed: Array<{ blobPath: string; reason: string }>;
  notDue: number;
  heldBy: PurgePlan['heldBy'];
}

const DAY_MS = 86_400_000;

export function planPurge(args: { tenant: string; items: SoftDeletedInstance[]; retentionDays: number; hold: PurgeHold; now: Date }): PurgePlan {
  const { tenant, items, retentionDays, hold, now } = args;
  if (!Number.isFinite(retentionDays) || retentionDays < 0) throw new JobFailure('bad_retention', 'retentionDays must be a non-negative number');
  for (const i of items) {
    if (!i.blobPath.startsWith(`${tenant}/`) || i.blobPath.includes('..') || i.blobPath.includes('//')) {
      throw new JobFailure('foreign_blob_path', `refusing to plan a purge for a path outside tenant ${tenant}`);
    }
  }
  const heldBy = hold.legalHold ? 'legal-hold' : hold.immutability ? 'immutability' : null;
  if (heldBy) return { due: [], notDue: items.length, heldBy };
  const due: SoftDeletedInstance[] = [];
  for (const i of items) {
    const at = Date.parse(i.deletedAt);
    if (Number.isNaN(at)) throw new JobFailure('bad_deleted_at', 'a soft-deleted row has an unparseable deletedAt; refusing to guess its age');
    if (now.getTime() >= at + retentionDays * DAY_MS) due.push(i);
  }
  return { due, notDue: items.length - due.length, heldBy: null };
}

export async function runPurge(host: PurgeHost, args: { tenant: string; retentionDays: number; hold: PurgeHold; now?: Date }): Promise<PurgeResult> {
  const items = await host.listSoftDeleted(args.tenant);
  const plan = planPurge({ tenant: args.tenant, items, retentionDays: args.retentionDays, hold: args.hold, now: args.now ?? new Date() });
  const purged: string[] = [];
  const failed: PurgeResult['failed'] = [];
  for (const i of plan.due) {
    try {
      await host.purgeBlob(i.blobPath);
      if (await host.blobExists(i.blobPath)) failed.push({ blobPath: i.blobPath, reason: 'blob still present after delete' });
      else purged.push(i.blobPath);
    } catch (e) {
      failed.push({ blobPath: i.blobPath, reason: e instanceof Error ? e.message.slice(0, 200) : 'delete failed' });
    }
  }
  return { purged, failed, notDue: plan.notDue, heldBy: plan.heldBy };
}
