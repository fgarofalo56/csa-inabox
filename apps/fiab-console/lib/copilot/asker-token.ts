/**
 * Who asked, for a tool call that comes back from the agent runtime
 * (`loom-copilot-maf`). The runtime has no sign-in of its own, so the Console
 * signs the claims of its user before it calls the runtime. The runtime sends
 * them back unread, and the Console accepts them only with its own signature,
 * for that user, and for a limited time.
 *
 * The key serves only this purpose. It is derived from `LOOM_INTERNAL_TOKEN` and
 * from `SESSION_SECRET`, which the runtime does not have, so only the Console can
 * sign.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { askerClaims, parseAskerClaims, type AskerClaims } from '@/lib/copilot/asker-session';

/** Longer than an agent turn with slow tools. */
const LIFETIME_S = 30 * 60;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The signature of `payload`, or null when a secret is not set. */
function signature(payload: string): Buffer | null {
  const [token, secret] = [process.env.LOOM_INTERNAL_TOKEN, process.env.SESSION_SECRET];
  if (!token || !secret) return null;
  const key = createHmac('sha256', secret).update(`loom-copilot-asker-v1:${token}`).digest();
  return createHmac('sha256', key).update(payload).digest();
}

/** The signed claims of the request session when it is this user's, to send to the agent runtime. */
export function signedAsker(oid: string): string | undefined {
  const claims = askerClaims(oid);
  if (!claims) return undefined;
  const payload = Buffer.from(JSON.stringify({ ...claims, oid, exp: Math.floor(Date.now() / 1000) + LIFETIME_S })).toString('base64url');
  const mac = signature(payload);
  return mac ? `${payload}.${mac.toString('base64url')}` : undefined;
}

/** The claims in `signed`, or undefined unless this Console signed them for `oid` and they have not expired. */
export function verifiedAsker(signed: unknown, oid: string): AskerClaims | undefined {
  if (typeof signed !== 'string') return undefined;
  const [payload, mac, ...rest] = signed.split('.');
  const expected = signature(payload);
  const given = Buffer.from(mac ?? '', 'base64url');
  if (rest.length || !expected || given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (typeof c.oid !== 'string' || !same(c.oid, oid) || typeof c.exp !== 'number' || c.exp <= Date.now() / 1000) return undefined;
  return parseAskerClaims(c);
}
