/**
 * LOOM BRAIN ACTIONS — the approval ownership guard (#4255).
 *
 * Approving a recommendation records a decision; it changes nothing in Azure.
 * It must still not be possible for a non-Loom resource: an approval row on a
 * `sentinel-*` service is a human label claiming a recommendation that the
 * Brain itself withholds (`guardOwnership` would refuse the perform leg), and a
 * client that hides the Approve button is not a control — the route is.
 *
 * Everything is re-derived server-side from a fresh, ESTATE-SCOPED snapshot.
 * The caller supplies only a finding id. Anything this cannot establish
 * (unresolvable estate, incomplete pull, finding no longer produced) refuses:
 * an unestablished ownership is not ownership.
 */

import type { BrainSnapshot } from '@/app/api/admin/brain/_lib/wire';
import { resolveMutationEstateId } from './estate-scope';
import { guardSnapshotComplete } from './guards';
import type { GuardRefusal } from './types';

export interface ApprovalDeps {
  readonly loadSnapshot: (opts: { readonly estateId: string }) => Promise<BrainSnapshot>;
  readonly env?: NodeJS.ProcessEnv;
}

/** null = the finding is Loom-owned in a complete, fresh, estate-scoped snapshot. */
export async function guardApprovable(
  findingId: string,
  deps: ApprovalDeps,
): Promise<GuardRefusal | null> {
  const scope = resolveMutationEstateId(deps.env ?? process.env);
  if ('refusal' in scope) return scope.refusal;

  const snapshot = await deps.loadSnapshot({ estateId: scope.estateId });
  const incomplete = guardSnapshotComplete(snapshot);
  if (incomplete) return incomplete;

  const finding = snapshot.findings.find((f) => f.id === findingId);
  if (!finding) {
    return {
      guard: 'finding-present',
      reason:
        `REFUSED: a fresh estate rebuild no longer produces finding '${findingId}', so there ` +
        'is nothing current to approve. Reload the Brain and re-review. No decision was recorded.',
    };
  }
  if (finding.ownershipConfirmed !== true) {
    return {
      guard: 'ownership-confirmed',
      reason:
        "REFUSED: ownership of this finding's resource is not established on a fresh tag read " +
        '(it is observed, not Loom-owned, or its tags could not be read). Only Loom-owned ' +
        'resources can be approved. No decision was recorded.',
    };
  }
  return null;
}
