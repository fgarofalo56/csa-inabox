/** What happens to a pooled Spark session when a user is done with it. */
import { leaseStoreMode, releaseInStore } from '@/lib/azure/spark-lease-store';
import { killLivySession } from '@/lib/azure/synapse-livy-client';
import type { PooledSlot } from './spark-session-pool';

/** True when every lease is this user's, so a further read-only run may join the session. */
export function heldOnlyBy(leases: Array<{ oid?: string }>, oid: string | undefined): boolean {
  return !!oid && leases.every((l) => l.oid === oid);
}

/** Drop a used lease, and end the session when no other run holds it on any replica. */
export async function endWhenLast(slot: PooledSlot, leaseId: string): Promise<void> {
  const local = slot.leases.length > 0;
  slot.state = local ? 'shared' : 'dead';
  const held = leaseStoreMode() === 'cosmos' ? await releaseInStore(slot.leaseId, slot.groupKey, leaseId) : local;
  if (held) return;
  slot.state = 'dead';
  // Whichever replica warmed it: a session left running would be offered again.
  if (slot.backend === 'synapse' && typeof slot.sessionId === 'number') {
    await killLivySession(slot.poolName, slot.sessionId).catch(() => {});
  }
}
