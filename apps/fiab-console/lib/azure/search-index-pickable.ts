/**
 * What a picker may offer. Report-only offers everything; enforced offers the
 * approved indexes and the caller's own index-my-data ones. Throws when the
 * list cannot be read, so a picker never offers on a guess.
 */
import { resolveServiceName } from './search-index-client';
import { isApproved, readApprovalList } from './search-index-approvals-store';
import { findReadableSourceOfIndex } from './search-index-own-source';

export async function pickableIndexes<T extends { name: string }>(
  indexes: T[],
  userOid: string,
): Promise<{ offered: T[]; hidden: number }> {
  const list = await readApprovalList();
  if (!list.enforced) return { offered: indexes, hidden: 0 };
  const service = resolveServiceName();
  const offered: T[] = [];
  for (const i of indexes) {
    if (isApproved(list, service, i.name) || await findReadableSourceOfIndex(i.name, userOid)) offered.push(i);
  }
  return { offered, hidden: indexes.length - offered.length };
}
