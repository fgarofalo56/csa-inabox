/**
 * arm-request-guard: the shape every URL sent to the ARM origin must have.
 *
 * `fetchWithTimeout` and `armCountedRawFetch` (the two transports that reach
 * ARM) check it before the request; the shared clients also check it before
 * they acquire a token. URLs on any other origin pass through untouched.
 *
 * A URL on the ARM origin is refused when it has:
 *   - a control character, a backslash or a `#`;
 *   - more than one `?`;
 *   - an encoded `/`, `\` or `.` in the path (`%2f`, `%5c`, `%2e`, any case,
 *     any depth of encoding), because ARM decodes before routing;
 *   - a path that `new URL` changes, i.e. a `.` or `..` segment.
 *
 * Characters the URL parser only percent-encodes (a space, a letter outside
 * ASCII) are not a change of path: ARM returns such names in resource ids.
 * The query of an ARM `nextLink` may carry encoded characters freely.
 *
 * Every pattern is linear in the URL's length. Relative imports only: this
 * module is in the Brain CLI's emit closure (see fetch-with-timeout.ts).
 */
import { armBase } from './cloud-endpoints';
import { hasEncodedSeparator } from './arm-scope-segment';

export class ArmRequestUrlError extends Error {
  readonly status = 400 as const;
  constructor(readonly reason: string) {
    // The URL itself is left out: it can hold caller text.
    super(`Azure Resource Manager request refused: ${reason}.`);
    this.name = 'ArmRequestUrlError';
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Characters `new URL` percent-encodes in a path (`^` only in newer runtimes). */
const PARSER_ENCODED = /[^\x21-\x7e]+|["<>^`{}]+/g;

function originOf(url: string): string | null {
  try { return new URL(url).origin; } catch { return null; }
}

/** True when `url` parses to this cloud's ARM origin. Never throws. */
export function isArmRequestUrl(url: string): boolean {
  const origin = originOf(url);
  if (!origin) return false;
  try {
    if (origin === originOf(armBase())) return true;
  } catch { /* no ARM base in this runtime */ }
  // synapse-dev-client accepts its own ARM host override.
  const override = process.env.AZURE_ARM_HOST;
  return !!override && origin === originOf(`https://${override}`);
}

/** Why `raw` (an absolute URL) is refused, or null when its shape is fine. */
export function armRequestUrlProblem(raw: string): string | null {
  if (CONTROL.test(raw)) return 'the URL has a control character';
  if (raw.includes('\\')) return 'the URL has a backslash';
  if (raw.includes('#')) return 'the URL has a fragment';
  const q = raw.indexOf('?');
  if (q !== -1 && raw.indexOf('?', q + 1) !== -1) return 'the URL has more than one query separator';
  const head = q === -1 ? raw : raw.slice(0, q);
  const scheme = head.indexOf('://');
  if (scheme === -1) return 'the URL is not absolute';
  const slash = head.indexOf('/', scheme + 3);
  const path = slash === -1 ? '/' : head.slice(slash);
  if (hasEncodedSeparator(path)) return 'the path has an encoded separator or dot';
  try {
    const norm = (s: string) => s.replace(PARSER_ENCODED, encodeURIComponent);
    if (norm(path) !== norm(new URL(raw).pathname)) return 'the path has a relative segment';
  } catch {
    return 'the URL cannot be parsed';
  }
  return null;
}

/** Throw {@link ArmRequestUrlError} when `raw` is on the ARM origin and has a refused shape. */
export function assertArmRequestUrl(raw: string): void {
  if (!isArmRequestUrl(raw)) return;
  const problem = armRequestUrlProblem(raw);
  if (problem) throw new ArmRequestUrlError(problem);
}
