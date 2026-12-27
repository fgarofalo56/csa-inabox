/**
 * The name Loom gives a source of an eventstream when the user gives none. All
 * streams share one events table and an alert finds its events by the source
 * name, so the name holds the start of the item id. Without an id: a random part.
 */
export function defaultSourceName(itemId?: string | null, position = 1): string {
  const id = !itemId || itemId === 'new' ? crypto.randomUUID() : itemId;
  return `source-${position}-${id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`;
}
