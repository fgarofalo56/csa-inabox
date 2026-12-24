/**
 * The item an editor request belongs to, as `<type>/<id>`. `clientFetch` adds it
 * to the Data Factory routes; `lib/api/adf-access` reads the item and the
 * caller's role on it from the store. Shared by browser and server: no imports.
 */
export const LOOM_ITEM_HEADER = 'x-loom-item';

const ITEM = '([a-z-]{1,40})/([A-Za-z0-9_-]{1,80})';
const ITEM_PATH = new RegExp(`^/items/${ITEM}(?:/|$)`);
const ITEM_REF = new RegExp(`^${ITEM}$`);
const ADF_ROUTES = /^\/api\/(?:adf\/|items\/(?:adf-(?:pipeline|dataset|trigger)|mapping-dataflow)(?:[/?]|$))/;

export interface LoomItemRef { type: string; id: string }

function refOf(m: RegExpExecArray | null): LoomItemRef | null {
  return m ? { type: m[1], id: m[2] } : null;
}

/** The item of an editor page path (`/items/<type>/<id>`), or null. */
export function itemOfPath(pathname: string): LoomItemRef | null {
  return refOf(ITEM_PATH.exec(pathname));
}

/** `<type>/<id>` as a reference, or null. */
export function parseItemRef(text: unknown): LoomItemRef | null {
  return typeof text === 'string' ? refOf(ITEM_REF.exec(text)) : null;
}

/** The item a request names in its header, or null. */
export function itemOfRequest(headers: Headers): LoomItemRef | null {
  return parseItemRef(headers.get(LOOM_ITEM_HEADER));
}

/** `init` with the header set, when `target` is a Data Factory route called from an item page. */
export function withItemHeader(target: string | URL, init: RequestInit | undefined, pathname: string | undefined): RequestInit | undefined {
  const item = pathname && typeof target === 'string' && ADF_ROUTES.test(target) ? itemOfPath(pathname) : null;
  if (!item) return init;
  const headers = new Headers(init?.headers);
  headers.set(LOOM_ITEM_HEADER, `${item.type}/${item.id}`);
  return { ...init, headers };
}
