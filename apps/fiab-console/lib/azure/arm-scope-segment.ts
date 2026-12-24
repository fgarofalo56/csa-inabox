/**
 * ARM resource-id segment handling.
 *
 * An ARM resource id is assembled from caller-supplied names (a container, a
 * resource group, an account). Each name must be exactly
 * ONE path segment of that id, so every segment is validated and then
 * percent-encoded before it is placed in the id:
 *
 *   - empty, `.` and `..` are refused (they would collapse or climb the path);
 *   - a literal `/` or `\` is refused (it would add a segment);
 *   - a percent-encoded `/`, `\` or `.` (`%2f`, `%5c`, `%2e`, any case, any
 *     depth of encoding) is refused, because ARM decodes the path before routing it;
 *   - `?`, `#`, whitespace and control characters are refused (they would end
 *     the path or change how it is parsed).
 *
 * Dependency-free so it can be unit-tested without the Azure SDK.
 */

export class ArmScopeSegmentError extends Error {
  readonly status = 400 as const;
  constructor(label: string, value: string, reason: string) {
    super(`Invalid ${label} ${JSON.stringify(value)} for an ARM resource id: ${reason}.`);
    this.name = 'ArmScopeSegmentError';
  }
}

const ENCODED_SEPARATOR = /%(?:2f|5c|2e)/i;
const MAX_DECODE_ROUNDS = 8;

/**
 * True when `s` holds a percent-encoded `/`, `\` or `.` at any depth of
 * encoding (`%2e`, `%252e`, `%25%32%65`). Each round decodes one level of ASCII
 * escapes; text that still changes after the last round counts as encoded.
 */
export function hasEncodedSeparator(s: string): boolean {
  let cur = s;
  for (let i = 0; i < MAX_DECODE_ROUNDS; i++) {
    if (ENCODED_SEPARATOR.test(cur)) return true;
    const next = cur.replace(/%([0-7][0-9a-f])/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === cur) return false;
    cur = next;
  }
  return true;
}
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[/\\?#\s\u0000-\u001f\u007f]/;

/**
 * Validate `value` as a single ARM resource-id segment and return it
 * percent-encoded. Throws {@link ArmScopeSegmentError} when it is not one.
 */
export function armScopeSegment(value: unknown, label: string): string {
  const s = typeof value === 'string' ? value : '';
  if (!s) throw new ArmScopeSegmentError(label, s, 'it is empty');
  if (s === '.' || s === '..') throw new ArmScopeSegmentError(label, s, 'it is a relative path segment');
  if (hasEncodedSeparator(s)) {
    throw new ArmScopeSegmentError(label, s, 'it contains an encoded path separator or dot');
  }
  if (FORBIDDEN_CHARS.test(s)) {
    throw new ArmScopeSegmentError(label, s, 'it must be a single path segment');
  }
  return encodeURIComponent(s);
}

/** {@link armScopeSegment} for a name that may contain spaces (action groups, alert rules). */
export function armNameSegment(value: unknown, label: string): string {
  armScopeSegment(typeof value === 'string' ? value.replaceAll(' ', '_') : value, label);
  return encodeURIComponent(value as string);
}

/** The segments of a validated ARM resource id (no leading empty segment). */
export interface ArmResourceIdParts {
  id: string;
  subscriptionId: string;
  resourceGroup: string;
  /** `Provider.Namespace/type[/childType…]`, lower-cased. */
  type: string;
}

/**
 * Validate a WHOLE resource id supplied as one value:
 * `/subscriptions/{sub}/resourceGroups/{rg}/providers/{ns}/{type}/{name}[/{type}/{name}…]`.
 * Every segment must pass the {@link armScopeSegment} rules, except that a
 * name may contain a space (ARM returns such names). When `types` is given the
 * id's type must be one of them. The id is returned as it was supplied.
 */
export function parseArmResourceId(value: unknown, label: string, types?: readonly string[]): ArmResourceIdParts {
  const id = typeof value === 'string' ? value : '';
  const [lead, ...seg] = id.split('/');
  if (
    lead !== '' || seg.length < 8 || seg.length % 2 !== 0
    || seg[0].toLowerCase() !== 'subscriptions'
    || seg[2].toLowerCase() !== 'resourcegroups'
    || seg[4].toLowerCase() !== 'providers'
  ) {
    throw new ArmScopeSegmentError(label, id, 'it is not a resource id');
  }
  for (const s of seg) armNameSegment(s, label);
  const type = [seg[5], ...seg.slice(6).filter((_, i) => i % 2 === 0)].join('/').toLowerCase();
  if (types && !types.some((t) => t.toLowerCase() === type)) {
    throw new ArmScopeSegmentError(label, id, `its type is not one of ${types.join(', ')}`);
  }
  return { id, subscriptionId: seg[1], resourceGroup: seg[3], type };
}

/**
 * The path of an API Management policy document. `scope` is exactly one of
 * `service` (or empty), `apis/{id}`, `products/{id}` or
 * `apis/{id}/operations/{id}`; an id may already be percent-encoded.
 */
export function apimPolicyPath(scope: unknown): string {
  const s = typeof scope === 'string' ? scope : '-';
  if (s === '' || s === 'service') return '/policies/policy';
  const m = /^(?:(apis|products)\/([^/]+)|apis\/([^/]+)\/operations\/([^/]+))$/.exec(s);
  if (!m) throw new ArmScopeSegmentError('policy scope', s, 'it is not service, apis/{id}, products/{id} or apis/{id}/operations/{id}');
  const name = (v: string) => {
    let raw: string;
    try { raw = decodeURIComponent(v); } catch { throw new ArmScopeSegmentError('policy scope', s, 'it is not valid percent-encoding'); }
    return armScopeSegment(raw, 'policy scope');
  };
  return m[1]
    ? `/${m[1]}/${name(m[2])}/policies/policy`
    : `/apis/${name(m[3])}/operations/${name(m[4])}/policies/policy`;
}

/**
 * Azure Storage container names: 3-63 characters of lowercase letters, digits
 * and single hyphens, starting and ending with a letter or digit — plus the
 * three system containers.
 * https://learn.microsoft.com/rest/api/storageservices/naming-and-referencing-containers--blobs--and-metadata
 */
const CONTAINER_NAME = /^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SYSTEM_CONTAINERS: ReadonlySet<string> = new Set(['$root', '$web', '$logs']);

/**
 * {@link armScopeSegment} for a storage CONTAINER: the name must also be one
 * Azure accepts as a container name. Returns it percent-encoded.
 */
export function containerSegment(value: unknown): string {
  const s = typeof value === 'string' ? value : '';
  if (!CONTAINER_NAME.test(s) && !SYSTEM_CONTAINERS.has(s)) {
    throw new ArmScopeSegmentError(
      'container', s,
      'it is not a storage container name (3-63 lowercase letters, digits or single hyphens)',
    );
  }
  return armScopeSegment(s, 'container');
}

/** A GUID-shaped role-assignment name. */
const GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const CONTAINER_ROLE_ASSIGNMENT_ID = new RegExp(
  '^/subscriptions/([^/]+)/resourceGroups/([^/]+)/providers/Microsoft\\.Storage/storageAccounts/([^/]+)'
    + `/blobServices/default/containers/([^/]+)/providers/Microsoft\\.Authorization/roleAssignments/(${GUID})$`,
  'i',
);

/**
 * Validate a role-assignment ARM id before it is revoked: it must be a
 * container-scoped role assignment on storage account `account`, every segment
 * must pass {@link armScopeSegment}, and the account must match (case-
 * insensitively, as ARM compares it). Returns the id unchanged.
 */
export function assertContainerRoleAssignmentId(id: unknown, account: string): string {
  const s = typeof id === 'string' ? id : '';
  const m = CONTAINER_ROLE_ASSIGNMENT_ID.exec(s);
  if (!m) {
    throw new ArmScopeSegmentError(
      'role-assignment id', s,
      'it is not a container-scoped Storage role assignment',
    );
  }
  const [, sub, rg, acct, container] = m;
  armScopeSegment(sub, 'subscription id');
  armScopeSegment(rg, 'resource group');
  armScopeSegment(acct, 'storage account');
  containerSegment(container);
  if (acct.toLowerCase() !== account.toLowerCase()) {
    throw new ArmScopeSegmentError(
      'role-assignment id', s,
      `it is not on the configured storage account "${account}"`,
    );
  }
  return s;
}
