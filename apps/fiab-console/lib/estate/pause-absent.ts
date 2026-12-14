/**
 * ESTATE PAUSE - "this resource positively does not exist" (#5348).
 *
 * Deliberately NOT `classifyTagReadFailure`. For DISCOVERY an "absent" answer means "do not
 * pause it", the safe side, so that classifier is broad (any `failed 404`, SubscriptionNotFound,
 * ParentResourceNotFound). Here "absent" means FORGET HOW TO RESTORE IT, the unsafe side, so the
 * bar is much higher: an ARM GET of the entry's OWN resource id answered 404 with the error code
 * ResourceNotFound or ResourceGroupNotFound. Nothing else qualifies:
 *
 *   - a 404 on a DIFFERENT path (an app's /revisions list, a parent) says nothing about this resource;
 *   - SubscriptionNotFound / ParentResourceNotFound / a bare 404 with no code are not a statement
 *     that the resource was deleted (a wrong subscription id looks exactly like this);
 *   - a data-plane error (`Databricks GET <path> failed 404: ...`) is not an ARM answer at all.
 *
 * The expected text is the one `arm-client` throws: `ARM GET <path> failed <status>: <body>`.
 */

const OWN_GET_404 = /^ARM GET (\S+) failed 404: ([\s\S]*)$/;
const POSITIVE_CODES = new Set(['resourcenotfound', 'resourcegroupnotfound']);

export function isOwnResourceAbsent(error: string | undefined | null, resourceId: string): boolean {
  if (!error) return false;
  const m = OWN_GET_404.exec(error);
  if (!m) return false;
  const path = m[1].split('?')[0].replace(/\/+$/, '').toLowerCase();
  if (path !== resourceId.replace(/\/+$/, '').toLowerCase()) return false;
  const code = /"code"\s*:\s*"([^"]+)"/.exec(m[2]);
  return code !== null && POSITIVE_CODES.has(code[1].toLowerCase());
}
