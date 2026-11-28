// Guards for client key material (#5134) and for the address a jwksUrl fetch may reach (#5522).
//
// isPublicAddress is the ONE classifier for an IP address. The verify-time JWKS fetch applies it to every
// address the host resolves to, immediately before connecting to the vetted address (backend-auth.ts
// pinnedJwksTransport); registration applies it to an IP-literal jwksUrl host (isPrivateHost), which also
// refuses internal-only NAMES as written. A public name that later resolves privately is caught at fetch time.

import { isIP } from 'node:net';

export const MIN_RSA_BITS = 2048;

/** Bit length of an RSA modulus given as a base64url JWK `n`; 0 if unreadable. */
export function rsaModulusBits(n: unknown): number {
  if (typeof n !== 'string' || n.length === 0) return 0;
  let buf = Buffer.from(n, 'base64url');
  let i = 0;
  while (i < buf.length && buf[i] === 0) i++;
  buf = buf.subarray(i);
  if (buf.length === 0) return 0;
  return (buf.length - 1) * 8 + (32 - Math.clz32(buf[0] as number));
}

function publicV4(o: readonly number[]): boolean {
  if (o.length !== 4 || o.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  const [a, b, c, d] = o as [number, number, number, number];
  if (a === 168 && b === 63 && c === 129 && d === 16) return false; // Azure wireserver
  return !(
    a === 0 || // "this network"
    a === 10 || // RFC1918
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
    (a === 169 && b === 254) || // link-local, incl. IMDS 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // RFC1918
    (a === 192 && b === 168) || // RFC1918
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF assignments, TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // 6to4 relay anycast
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved 240/4, broadcast
  );
}

/** The eight 16-bit groups of an IPv6 address (zone id dropped, a dotted-quad tail folded in); undefined if unreadable. */
function v6Groups(ip: string): number[] | undefined {
  let h = ip.replace(/%.*$/, '');
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (dotted) {
    const v4 = dotted[2] as string;
    if (isIP(v4) !== 4) return undefined;
    const o = v4.split('.').map(Number) as [number, number, number, number];
    h = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return undefined;
  const part = (x: string): number[] => (x === '' ? [] : x.split(':').map((s) => (/^[0-9a-f]{1,4}$/i.test(s) ? parseInt(s, 16) : NaN)));
  const head = part(halves[0] as string);
  const tail = halves.length === 2 ? part(halves[1] as string) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return undefined;
  const g = [...head, ...Array<number>(fill).fill(0), ...tail];
  return g.length === 8 && g.every((x) => Number.isInteger(x)) ? g : undefined;
}

/**
 * True ONLY for a globally routable unicast address. False for loopback, unspecified, RFC1918, CGNAT,
 * link-local, multicast, reserved and documentation ranges, the Azure wireserver, IPv6 ULA / link-local /
 * site-local, and any IPv6 form that embeds an IPv4 address unless the embedded address is itself public:
 * IPv4-mapped ::ffff:0:0/96 is unwrapped and judged as IPv4; NAT64 and IPv4-compatible forms (outside
 * 2000::/3), 6to4 2002::/16, Teredo 2001::/32 and the rest of 2001::/23 are refused outright.
 * Anything that is not an IP literal is false.
 */
export function isPublicAddress(ip: string): boolean {
  const h = ip.replace(/^\[|\]$/g, '').toLowerCase();
  const fam = isIP(h.replace(/%.*$/, ''));
  if (fam === 4) return publicV4(h.split('.').map(Number));
  if (fam !== 6) return false;
  const g = v6Groups(h);
  if (!g) return false;
  const [g0, g1, , , , g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  // IPv4-mapped ::ffff:a.b.c.d: judge the embedded IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && g5 === 0xffff) return publicV4([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]);
  if ((g0 & 0xe000) !== 0x2000) return false; // outside global unicast 2000::/3: ::, ::1, NAT64, ULA, link-local, multicast
  if (g0 === 0x2001 && g1 < 0x0200) return false; // 2001::/23 IETF: Teredo 2001::/32, benchmarking, ORCHID
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation
  if (g0 === 0x2002) return false; // 6to4 embeds an IPv4 address
  if (g0 === 0x3fff && g1 < 0x1000) return false; // documentation 3fff::/20
  return true;
}

/**
 * True when a jwksUrl host must be refused at registration: an IP literal that is not public
 * (isPublicAddress), or an internal-only name (no dot, localhost, .local, .internal).
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (isIP(h)) return !isPublicAddress(h);
  return !h.includes('.') || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
}
