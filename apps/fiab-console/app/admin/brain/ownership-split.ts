/**
 * BRAIN — the owned / observed split of the recommendations list (#4255 W4).
 *
 * The verdict is computed on the SERVER (`classifyResourceOwnership`, shipped on
 * every node as `ownership`); this file only reads it. A finding is:
 *
 *   owned          `ownershipConfirmed` (a resolved `owns` edge covers it).
 *   indeterminate  not confirmed AND at least one subject's tags could not be
 *                  read, or the subject has no node in the snapshot. Not a
 *                  statement that it is someone else's.
 *   observed       not confirmed and every subject node says `observed`: the
 *                  tag is absent, so it is visible but not Loom's to act on.
 *
 * `owned` is taken from the finding's own flag, never re-derived from the node,
 * so this split and the Approve button read the same boolean.
 */

import type { OwnershipVerdict } from '@/lib/brain/graph/extractors/resource-graph';

export type FindingOwnership = OwnershipVerdict;

export interface OwnershipFinding {
  readonly subjects: readonly string[];
  readonly ownershipConfirmed: boolean;
}

export function findingOwnership(
  finding: OwnershipFinding,
  nodeOwnership: ReadonlyMap<string, OwnershipVerdict> | undefined,
): FindingOwnership {
  if (finding.ownershipConfirmed) return 'owned';
  if (!nodeOwnership || finding.subjects.length === 0) return 'indeterminate';
  for (const id of finding.subjects) {
    const v = nodeOwnership.get(id);
    if (v === undefined || v === 'indeterminate') return 'indeterminate';
  }
  return 'observed';
}

export interface OwnershipCounts {
  readonly owned: number;
  readonly observed: number;
  readonly indeterminate: number;
}

export function countByOwnership(
  findings: readonly OwnershipFinding[],
  nodeOwnership: ReadonlyMap<string, OwnershipVerdict> | undefined,
): OwnershipCounts {
  let owned = 0;
  let observed = 0;
  let indeterminate = 0;
  for (const f of findings) {
    const v = findingOwnership(f, nodeOwnership);
    if (v === 'owned') owned += 1;
    else if (v === 'observed') observed += 1;
    else indeterminate += 1;
  }
  return { owned, observed, indeterminate };
}

export type OwnershipFilter = 'all' | FindingOwnership;

/** `all` keeps everything; otherwise exactly the findings with that verdict. */
export function filterByOwnership<T extends OwnershipFinding>(
  findings: readonly T[],
  filter: OwnershipFilter,
  nodeOwnership: ReadonlyMap<string, OwnershipVerdict> | undefined,
): T[] {
  if (filter === 'all') return [...findings];
  return findings.filter((f) => findingOwnership(f, nodeOwnership) === filter);
}
