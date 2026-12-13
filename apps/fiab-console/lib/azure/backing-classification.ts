/**
 * #5614 AC10 - how an item's backing service is placed, for the editors' badge
 * and the migration docs. Pure.
 *
 *   shared           the workspace hub / database (the default)
 *   dedicated        the item's own hub / database, an explicit opt-in
 *   dedicated-legacy the item's own hub / database from BEFORE #5614 (a flat
 *                    receipt with no `shared` key); kept as is, never migrated
 *   unbound          no server-owned record names a backing resource
 *
 * Reads ONLY the server-owned `state.provisioning` receipt. Top-level state
 * keys (`transportHub`, `ehId`, `kqlDatabase`, `database`) are writable through
 * PUT/PATCH, so a user could forge "legacy" with them; they are never read here.
 * The name readers are the existing ones (`eventstreamRecordedHub`,
 * `kqlReceiptDatabase`), applied to the receipt's fields.
 */
import {
  eventstreamRecordedHub,
  eventstreamDedicatedOptIn,
  isSharedWorkspaceHubName,
} from './backing-name';
import { kqlReceiptDatabase, kqlDedicatedOptIn, isWorkspaceDatabaseName } from './kql-workspace-db-core';

export type BackingClassification = 'shared' | 'dedicated' | 'dedicated-legacy' | 'unbound';

type StateBag = Record<string, unknown> | null | undefined;

function receiptOf(state: StateBag): { prov: Record<string, any>; sids: Record<string, unknown> } | null {
  const prov = (state as Record<string, any> | null | undefined)?.provisioning;
  if (!prov || typeof prov !== 'object') return null;
  const sids = prov.secondaryIds && typeof prov.secondaryIds === 'object' ? prov.secondaryIds : {};
  return { prov, sids };
}

/** The receipt's own marker: `'true'` shared, `'false'` dedicated opt-in, else no marker (pre-#5614). */
function sharedMarker(sids: Record<string, unknown>): boolean | null {
  const v = sids.shared;
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return null;
}

/** An eventstream item's placement, from its receipt. */
export function classifyEventstreamBacking(state: StateBag): BackingClassification {
  const r = receiptOf(state);
  if (!r) return 'unbound';
  // The existing reader, over the receipt's fields instead of the writable top-level keys.
  const hub = eventstreamRecordedHub({ transportHub: r.sids.eventHub, ehId: r.sids.ehId });
  if (!hub) return 'unbound';
  const marker = sharedMarker(r.sids);
  if (marker === true) return 'shared';
  if (marker === false || eventstreamDedicatedOptIn(state)) return 'dedicated';
  return isSharedWorkspaceHubName(hub) ? 'shared' : 'dedicated-legacy';
}

/** A KQL item's placement, from its receipt. */
export function classifyKqlBacking(state: StateBag, workspaceId: unknown): BackingClassification {
  const db = kqlReceiptDatabase(state, workspaceId);
  const r = receiptOf(state);
  if (!db || !r) return 'unbound';
  const marker = sharedMarker(r.sids);
  if (marker === true) return 'shared';
  if (marker === false || kqlDedicatedOptIn(state)) return 'dedicated';
  return isWorkspaceDatabaseName(db) ? 'shared' : 'dedicated-legacy';
}

/** Classify an item by type; types with no shared/dedicated split are `unbound`. */
export function classifyBacking(
  item: { type?: string; workspaceId?: unknown; state?: StateBag },
): BackingClassification {
  switch (item.type) {
    case 'eventstream':
      return classifyEventstreamBacking(item.state);
    case 'kql-database':
    case 'eventhouse':
      return classifyKqlBacking(item.state, item.workspaceId);
    default:
      return 'unbound';
  }
}
