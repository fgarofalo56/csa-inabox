/**
 * #5614 - item-scoped events on a SHARED workspace Event Hub
 * (`.claude/rules/shared-by-default.md` §3: "a filter on the item-id user
 * property, so an item only reads its own events").
 *
 * Pure and dependency-free (type-only imports), so the events route, the
 * Stream Analytics query builder and the tests share ONE definition of the
 * property name and of the stamp/filter.
 */
import type { SendEvent } from './eventhubs-data-client';
import { escapeSqlLiteral } from '@/lib/sql/quoting';

/** The user (application) property every event sent through Loom carries. */
export const LOOM_ITEM_ID_PROPERTY = 'loomItemId';

/**
 * Stamp `loomItemId=<itemId>` on every event. Returns new objects.
 *
 * The SERVER's item id always wins over a caller-supplied `loomItemId`, so a
 * caller cannot address its events to a sibling item's slice. Nothing else is
 * touched - the partition key is a SEND option, not a property, and stays
 * exactly what the caller gave.
 */
export function stampLoomItemId(events: readonly SendEvent[], itemId: string): SendEvent[] {
  return events.map((e) => ({ ...e, properties: { ...(e.properties || {}), [LOOM_ITEM_ID_PROPERTY]: itemId } }));
}

/** Keep only events whose `loomItemId` user property is `itemId` (preview on a shared hub). */
export function eventsForItem<T extends { properties?: Record<string, unknown> }>(events: readonly T[], itemId: string): T[] {
  return events.filter((e) => e?.properties?.[LOOM_ITEM_ID_PROPERTY] === itemId);
}

/**
 * A single-quoted Stream Analytics string literal. SAQL follows the T-SQL
 * literal rule (a quote doubles), so the escape is the shared T-SQL one in
 * `@/lib/sql/quoting` - never an inline copy.
 */
export function saqlStringLiteral(v: string): string {
  return `'${escapeSqlLiteral(String(v))}'`;
}

/**
 * The SAQL predicate that keeps only `itemId`'s events on a shared hub:
 *
 *   GetMetadataPropertyValue([<input>], '[User].[loomItemId]') = '<item id>'
 *
 * `GetMetadataPropertyValue(<input>, '[User].[<name>]')` is Stream Analytics'
 * accessor for an Event Hubs message's custom (application) properties.
 */
export function loomItemIdWhere(inputAlias: string, itemId: string): string {
  return `GetMetadataPropertyValue([${inputAlias}], '[User].[${LOOM_ITEM_ID_PROPERTY}]') = ${saqlStringLiteral(itemId)}`;
}
