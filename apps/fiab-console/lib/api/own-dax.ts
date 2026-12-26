/**
 * Who may run DAX that a person wrote on the Analysis Services model of the deployment.
 *
 * Loom reads that model with its own identity, so it does not know what the
 * person may read there. The rule is the one of SQL that people write: the author
 * needs the Scale role. DAX that Loom builds from fields (`daxIsWritten` is false)
 * needs no role, because it can only name tables, columns and measures. The same
 * goes for the tile that Loom writes to show the first rows of a table.
 *
 * A dashboard keeps the DAX of its tiles. The server records on each tile who
 * wrote its query, and everyone who can open the dashboard may run it while that
 * person has the Scale role.
 */
import { denyWithoutScaleRole } from '@/lib/api/scale-role';
import { storedUserSession } from '@/lib/auth/pipeline-access';
import type { SessionPayload } from '@/lib/auth/session';
import { isDaxTopRows } from '@/lib/azure/aas-dax';
import type { DashboardOverlay } from '@/lib/azure/dashboard-overlay';

/** A refusal, or null when `session` may run DAX of its own. */
export const denyOwnDax = (session: SessionPayload) =>
  denyWithoutScaleRole(session, 'Running DAX that you write on the Analysis Services model of this deployment needs the Scale role.');

const daxTile = (overlay: DashboardOverlay | null, query: string) =>
  overlay?.loomTiles?.find((t) => t.kind === 'dax' && t.query.trim() === query.trim());

/**
 * Record the author on every DAX tile of `next`. A query that the dashboard
 * already had keeps its record, or its missing record, whoever saves it.
 */
export function recordTileAuthors(session: SessionPayload, next: DashboardOverlay, before: DashboardOverlay | null): void {
  const { oid, tid, upn } = session.claims;
  for (const tile of next.loomTiles) {
    delete tile.writtenBy;
    if (tile.kind !== 'dax') continue;
    const known = daxTile(before, tile.query);
    const author = known ? known.writtenBy : { oid, ...(tid ? { tid } : {}), ...(upn ? { upn } : {}) };
    if (author) tile.writtenBy = author;
  }
}

/** A refusal, or null when `session` may run `query`: its own with the Scale role, or a tile's whose author has it. */
export async function denyTileDax(session: SessionPayload, query: string, overlay: DashboardOverlay | null) {
  if (isDaxTopRows(query)) return null;
  const own = await denyOwnDax(session);
  if (!own) return null;
  const tile = daxTile(overlay, query);
  if (!tile) return own;
  const author = tile.writtenBy;
  if (author && !(await denyOwnDax(await storedUserSession(author.oid, author.tid ?? '')))) return null;
  return denyWithoutScaleRole(
    session,
    author
      ? `Loom could not confirm that ${author.upn || author.oid}, who wrote the query of this tile, has the Scale role, so it was not run. Someone with the Scale role can check the query and save it with a change, such as a comment.`
      : 'Loom has no record of who wrote the query of this tile, so it was not run. Someone with the Scale role can check the query and save it with a change, such as a comment.',
  );
}
