/**
 * The item an editor request belongs to, as `<type>/<id>`. `clientFetch` adds it
 * to every API request made from an item page; `lib/api/page-item-access` reads
 * the item and the caller's role on it from the store. Shared by browser and
 * server: no imports.
 */
export const LOOM_ITEM_HEADER = 'x-loom-item';

const ITEM = '([a-z][a-z0-9-]{0,39})/([A-Za-z0-9_-]{1,80})';
const ITEM_PATH = new RegExp(`^/items/${ITEM}(?:/|$)`);
const ITEM_REF = new RegExp(`^${ITEM}$`);


export interface LoomItemRef { type: string; id: string }

function refOf(m: RegExpExecArray | null): LoomItemRef | null {
  return m && m[2] !== 'new' ? { type: m[1], id: m[2] } : null;
}

/** The item of an editor page path (`/items/<type>/<id>`), or null; a page for a new item has none. */
export function itemOfPath(pathname: string): LoomItemRef | null {
  return refOf(ITEM_PATH.exec(pathname));
}

/** `<type>/<id>` as a reference, or null. */
export function parseItemRef(text: unknown): LoomItemRef | null {
  return typeof text === 'string' ? refOf(ITEM_REF.exec(text.trim())) : null;
}

/** The item a request names in its header, or null. */
export function itemOfRequest(headers: Headers): LoomItemRef | null {
  return parseItemRef(headers.get(LOOM_ITEM_HEADER));
}

/** `init` with the header set, when `target` is an API route called from an item page. */
export function withItemHeader(target: string | URL, init: RequestInit | undefined, pathname: string | undefined): RequestInit | undefined {
  const item = pathname && typeof target === 'string' && target.startsWith('/api/') ? itemOfPath(pathname) : null;
  if (!item) return init;
  const headers = new Headers(init?.headers);
  headers.set(LOOM_ITEM_HEADER, `${item.type}/${item.id}`);
  return { ...init, headers };
}
