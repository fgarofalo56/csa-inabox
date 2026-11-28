// jwksUrl DNS-rebinding SSRF (#5522): the verify-time fetch resolves, vets and PINS the address on every call.
// The resolver is a stub (no real DNS); the pinning test uses a real https server on 127.0.0.1 with an
// openssl self-signed certificate for a name that does not resolve anywhere, so the request can only reach it
// through the pinned address.

import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, request as realRequest, type Server } from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { exportJWK, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  JwksFetchRefused,
  httpsJwksFetcher,
  pinnedJwksTransport,
  pinnedTransportWithClassifier,
  readCapped,
  verifyClientAssertion,
} from '../src/auth/backend-auth.js';
import { isPrivateHost, isPublicAddress } from '../src/auth/jwks-guard.js';
import type { ClientDoc, ReplayDoc } from '../src/auth/types.js';
import { MemoryCollection } from './helpers.js';

describe('isPublicAddress (#5522)', () => {
  // Every row names its class; flipping the classification of any one class turns exactly its rows red.
  const cases: Array<[string, boolean, string]> = [
    ['8.8.8.8', true, 'public v4 control'],
    ['20.42.65.92', true, 'public v4 control (Azure public)'],
    ['168.63.129.15', true, 'neighbour of the wireserver'],
    ['168.63.129.16', false, 'Azure wireserver'],
    ['169.254.169.254', false, 'IMDS / link-local'],
    ['169.254.0.1', false, 'link-local'],
    ['169.253.255.255', true, 'just below link-local'],
    ['127.0.0.1', false, 'loopback'],
    ['127.255.255.254', false, 'loopback /8'],
    ['10.0.0.4', false, 'RFC1918 10/8'],
    ['172.16.0.1', false, 'RFC1918 172.16/12 low'],
    ['172.31.255.255', false, 'RFC1918 172.16/12 high'],
    ['172.15.255.255', true, 'below 172.16/12'],
    ['172.32.0.1', true, 'above 172.16/12'],
    ['192.168.1.1', false, 'RFC1918 192.168/16'],
    ['100.64.0.1', false, 'CGNAT low'],
    ['100.127.255.255', false, 'CGNAT high'],
    ['100.63.255.255', true, 'below CGNAT'],
    ['100.128.0.1', true, 'above CGNAT'],
    ['0.0.0.0', false, 'unspecified / this network'],
    ['0.1.2.3', false, '0/8'],
    ['224.0.0.1', false, 'multicast'],
    ['240.0.0.1', false, 'reserved 240/4'],
    ['255.255.255.255', false, 'broadcast'],
    ['192.0.2.10', false, 'TEST-NET-1'],
    ['198.51.100.10', false, 'TEST-NET-2'],
    ['203.0.113.10', false, 'TEST-NET-3'],
    ['198.18.0.1', false, 'benchmarking'],
    ['2606:4700:4700::1111', true, 'public v6 control'],
    ['[2620:1ec:c11::200]', true, 'public v6 control, bracketed'],
    ['::1', false, 'v6 loopback'],
    ['::', false, 'v6 unspecified'],
    ['fc00::1', false, 'ULA fc00::/7 low'],
    ['fdff:ffff::1', false, 'ULA fc00::/7 high'],
    ['fe80::1', false, 'v6 link-local'],
    ['fe80::1%eth0', false, 'v6 link-local with zone'],
    ['fec0::1', false, 'v6 site-local'],
    ['ff02::1', false, 'v6 multicast'],
    ['::ffff:169.254.169.254', false, 'IPv4-mapped IMDS, dotted'],
    ['::ffff:a9fe:a9fe', false, 'IPv4-mapped IMDS, hex'],
    ['::ffff:7f00:1', false, 'IPv4-mapped loopback'],
    ['::ffff:a83f:8110', false, 'IPv4-mapped wireserver'],
    ['::ffff:8.8.8.8', true, 'IPv4-mapped public: unwrapped, not blanket-refused'],
    ['::ffff:808:808', true, 'IPv4-mapped public, hex'],
    ['0:0:0:0:0:ffff:a00:1', false, 'IPv4-mapped 10.0.0.1, uncompressed'],
    ['::a00:1', false, 'IPv4-compatible (deprecated)'],
    ['64:ff9b::a9fe:a9fe', false, 'NAT64 embedding IMDS'],
    ['2002:a9fe:a9fe::1', false, '6to4 embedding IMDS'],
    ['2002:808:808::1', false, '6to4 refused outright'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', false, 'Teredo'],
    ['2001:db8::1', false, 'v6 documentation'],
    ['3fff::1', false, 'v6 documentation 3fff::/20'],
    ['keys.example.com', false, 'a name is not an address'],
    ['', false, 'empty'],
  ];
  for (const [ip, pub, why] of cases) {
    it(`${ip || '(empty)'} -> ${pub ? 'public' : 'refused'} (${why})`, () => {
      expect(isPublicAddress(ip)).toBe(pub);
    });
  }

  it('registration uses the same classifier for an IP-literal jwksUrl host', () => {
    // breaks if isPrivateHost keeps its own v4 table: the wireserver and TEST-NET-1 were "public" there
    expect([isPrivateHost('168.63.129.16'), isPrivateHost('192.0.2.1'), isPrivateHost('[::ffff:a9fe:a9fe]')]).toEqual([true, true, true]);
    expect([isPrivateHost('8.8.8.8'), isPrivateHost('keys.example.com')]).toEqual([false, false]); // paired positive
  });
});

const PUBLIC: LookupAddress = { address: '20.42.65.92', family: 4 };
const IMDS: LookupAddress = { address: '169.254.169.254', family: 4 };

/** A request spy that must never be reached: a call means a socket would have been opened. */
function neverConnect() {
  return vi.fn((): never => {
    throw new Error('connect attempted');
  }) as unknown as typeof realRequest & ReturnType<typeof vi.fn>;
}

describe('pinnedJwksTransport vets at EVERY fetch (#5522)', () => {
  async function signedAssertion(kid: string) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    return new SignJWT({ jti: 'j1' })
      .setProtectedHeader({ alg: 'ES384', kid, typ: 'JWT' })
      .setIssuer('svc')
      .setSubject('svc')
      .setAudience('https://as.test/token')
      .setExpirationTime('2m')
      .sign(privateKey);
  }

  it('public at registration, 169.254.169.254 at verify: refused, private_address logged, no socket opened', async () => {
    const answers = [[PUBLIC], [IMDS]];
    const resolve = vi.fn(async () => answers.shift() ?? []);
    const request = neverConnect();
    // Registration: the name passes, and what DNS said then was public.
    expect(isPrivateHost('keys.rebind.example')).toBe(false);
    expect((await resolve()).every((a) => isPublicAddress(a.address))).toBe(true);
    // Verify: the SAME name now answers IMDS.
    const log = vi.fn();
    const client = { clientId: 'svc', jwksUrl: 'https://keys.rebind.example/jwks?sig=s3cr3t' } as ClientDoc;
    await expect(
      verifyClientAssertion(await signedAssertion('k1'), client, 'https://as.test/token', {
        replay: new MemoryCollection<ReplayDoc>(),
        fetchJwks: httpsJwksFetcher(pinnedJwksTransport({ resolve, request })),
        now: () => new Date(),
        log,
      }),
    ).rejects.toMatchObject({ code: 'invalid_client' });
    expect(log).toHaveBeenCalledWith('auth.jwks_fetch_refused', { clientId: 'svc', reason: 'private_address' }); // breaks without the fetch-time check (reason connect_failed)
    expect(request).not.toHaveBeenCalled(); // breaks if the check is skipped: the spy is reached
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain('s3cr3t'); // the URL query is never logged
    expect(JSON.stringify(log.mock.calls)).toContain('svc'); // paired positive: the log did fire with the client id
  });

  it('several A records with ONE private: refused before connecting', async () => {
    const request = neverConnect();
    const t = pinnedJwksTransport({ resolve: async () => [PUBLIC, { address: '10.1.2.3', family: 4 }, PUBLIC], request });
    await expect(t(new URL('https://multi.example/jwks'), {})).rejects.toMatchObject({ reason: 'private_address' }); // breaks if only addrs[0] is checked
    expect(request).not.toHaveBeenCalled();
  });

  it('a literal private IP in jwksUrl is refused without DNS; a resolver failure is dns_failed', async () => {
    const resolve = vi.fn(async (): Promise<LookupAddress[]> => [PUBLIC]);
    const request = neverConnect();
    const t = pinnedJwksTransport({ resolve, request });
    await expect(t(new URL('https://169.254.169.254/metadata'), {})).rejects.toMatchObject({ reason: 'private_address' });
    await expect(t(new URL('https://[::ffff:a9fe:a9fe]/x'), {})).rejects.toMatchObject({ reason: 'private_address' });
    expect(resolve).not.toHaveBeenCalled();
    const failing = pinnedJwksTransport({ resolve: async () => Promise.reject(new Error('ENOTFOUND')), request });
    await expect(failing(new URL('https://nx.example/jwks'), {})).rejects.toMatchObject({ reason: 'dns_failed' });
    expect(request).not.toHaveBeenCalled();
  });

  it('a resolver that never answers is refused as timeout within the request bound (S1)', async () => {
    const request = neverConnect();
    const f = httpsJwksFetcher(pinnedJwksTransport({ resolve: () => new Promise<LookupAddress[]>(() => {}), request }), 150);
    const t0 = Date.now();
    // breaks without the race: the await never settles and the test times out at 3 s
    await expect(f('https://slow-dns.example/jwks')).rejects.toMatchObject({ reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(request).not.toHaveBeenCalled();
  }, 3000);

  /** A request stub that reports the address the pinned lookup hands to the socket, then stops. */
  function capturePin() {
    const got: unknown[] = [];
    const request = vi.fn((_u: URL, o: { lookup: LookupFunction }) => {
      o.lookup('ignored', { all: true }, (_e, a) => got.push(a));
      o.lookup('ignored', {}, (_e, a, fam) => got.push([a, fam]));
      throw new Error('stop after capture');
    }) as unknown as typeof realRequest;
    return { request, got };
  }
  const PUBLIC_V6: LookupAddress = { address: '2606:4700:4700::1111', family: 6 };

  it('prefers the first vetted IPv4 over an AAAA listed first (S2)', async () => {
    const { request, got } = capturePin();
    await expect(pinnedJwksTransport({ resolve: async () => [PUBLIC_V6, PUBLIC], request })(new URL('https://dual.example/jwks'), {})).rejects.toThrow('stop after capture');
    expect(got).toEqual([[{ address: PUBLIC.address, family: 4 }], [PUBLIC.address, 4]]); // breaks (the v6 address) with pin = addrs[0]
  });

  it('falls back to the first vetted IPv6 when there is no IPv4; a private AAAA beside a public A is still refused (S2)', async () => {
    const { request, got } = capturePin();
    await expect(pinnedJwksTransport({ resolve: async () => [PUBLIC_V6], request })(new URL('https://v6.example/jwks'), {})).rejects.toThrow('stop after capture');
    expect(got).toEqual([[{ address: PUBLIC_V6.address, family: 6 }], [PUBLIC_V6.address, 6]]);
    const spy = neverConnect();
    const mixed = pinnedJwksTransport({ resolve: async () => [PUBLIC, { address: 'fd00::1', family: 6 }], request: spy });
    await expect(mixed(new URL('https://mixed.example/jwks'), {})).rejects.toMatchObject({ reason: 'private_address' }); // breaks if only the chosen v4 is vetted
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('readCapped maps a post-abort stream error to timeout (S3)', () => {
  function erroringBody(ac: AbortController | undefined) {
    let pulls = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(ctl) {
        pulls++;
        if (pulls === 1) return ctl.enqueue(new TextEncoder().encode('{"keys":['));
        ac?.abort();
        ctl.error(new Error('aborted'));
      },
    }, { highWaterMark: 0 }));
  }
  it('after the signal fired: JwksFetchRefused timeout', async () => {
    const ac = new AbortController();
    await expect(readCapped(erroringBody(ac), 1024, ac.signal)).rejects.toMatchObject({ reason: 'timeout' }); // breaks (Error: aborted) without the mapping
  });
  it('the same error with the signal NOT fired stays the raw error (paired: the mapping is keyed on the abort)', async () => {
    const ac = new AbortController();
    const err = await readCapped(erroringBody(undefined), 1024, ac.signal).catch((e: unknown) => e);
    expect([err instanceof JwksFetchRefused, (err as Error).message]).toEqual([false, 'aborted']);
  });
});

describe('pinnedJwksTransport pins the vetted address over real TLS (#5522)', () => {
  const NAME = 'jwks-pin.invalid'; // .invalid never resolves (RFC 6761): only the pinned lookup can reach the server
  let dir: string;
  let server: Server;
  let port: number;
  let pem: string;
  let otherPem: string;
  let otherServer: Server;
  let otherPort: number;
  const seen: Array<{ servername: string | false; host: string | undefined; remote: string | undefined }> = [];

  function selfSigned(name: string, cn: string): { key: string; cert: string } {
    const k = join(dir, `${name}-k`);
    const c = join(dir, `${name}-c`);
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', k, '-out', c, '-days', '2', '-subj', `/CN=${cn}`,
      '-addext', `subjectAltName=DNS:${cn}`, '-addext', 'extendedKeyUsage=serverAuth', '-addext', 'basicConstraints=critical,CA:FALSE',
    ], { stdio: 'pipe' });
    return { key: readFileSync(k, 'utf8'), cert: readFileSync(c, 'utf8') };
  }

  async function listen(p: { key: string; cert: string }): Promise<[Server, number]> {
    const s = createServer({ key: p.key, cert: p.cert }, (req, res) => {
      if (req.url === '/stall') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"keys":[');
        return; // never ends
      }
      seen.push({ servername: (req.socket as TLSSocket).servername, host: req.headers.host, remote: req.socket.localAddress });
      const doc: { keys: Array<Record<string, string>> } = { keys: [jwk] };
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=60' });
      res.end(JSON.stringify(doc));
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return [s, (s.address() as AddressInfo).port];
  }

  let jwk: Record<string, string>;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'jwks-pin-'));
    jwk = { ...((await exportJWK(generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey)) as Record<string, string>), kid: 'k1' };
    const a = selfSigned('a', NAME);
    const b = selfSigned('b', 'other.invalid');
    pem = a.cert;
    otherPem = b.cert;
    [server, port] = await listen(a);
    [otherServer, otherPort] = await listen(b);
  });
  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
    otherServer?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('the hostname mapped to 127.0.0.1 is refused as private by the default classifier: the server sees nothing', async () => {
    const before = seen.length;
    const f = httpsJwksFetcher(pinnedJwksTransport({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], ca: [pem] }));
    await expect(f(`https://${NAME}:${port}/jwks`)).rejects.toMatchObject({ reason: 'private_address' });
    expect(seen.length).toBe(before); // breaks without the fetch-time check: the request lands
  });

  it('with a test-only public override, the connection goes to the RESOLVED IP with SNI and Host = the hostname, resolving once', async () => {
    const before = seen.length;
    const resolve = vi.fn(async (): Promise<LookupAddress[]> => [{ address: '127.0.0.1', family: 4 }]);
    const f = httpsJwksFetcher(pinnedTransportWithClassifier({ resolve, ca: [pem] }, () => true));
    const got = await f(`https://${NAME}:${port}/jwks`);
    expect(got).toEqual({ keys: [jwk], maxAgeS: 60 });
    // breaks if the pin is removed: Node re-resolves jwks-pin.invalid itself and gets ENOTFOUND (connect_failed)
    expect(seen.slice(before)).toEqual([{ servername: NAME, host: `${NAME}:${port}`, remote: '127.0.0.1' }]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('certificate verification stays ON for the hostname: a cert for another name is refused as tls', async () => {
    const before = seen.length;
    const f = httpsJwksFetcher(pinnedTransportWithClassifier({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], ca: [otherPem] }, () => true));
    await expect(f(`https://${NAME}:${otherPort}/jwks`)).rejects.toMatchObject({ reason: 'tls' }); // breaks if verification were disabled
    expect(seen.length).toBe(before);
  });

  it('a timeout that fires mid-body is logged as timeout, not fetch_failed (S3)', async () => {
    const f = httpsJwksFetcher(pinnedTransportWithClassifier({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], ca: [pem] }, () => true), 300);
    // /stall sends headers and half a document, then never ends: the 300 ms signal cuts the body read.
    await expect(f(`https://${NAME}:${port}/stall`)).rejects.toMatchObject({ reason: 'timeout' }); // breaks (plain Error: aborted) without the readCapped mapping
  });

  it('a peer that does not speak TLS (plain HTTP) is refused as tls via EPROTO (S3)', async () => {
    const plain = createHttpServer((_req, res) => res.end('{}'));
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
    try {
      const p = (plain.address() as AddressInfo).port;
      const f = httpsJwksFetcher(pinnedTransportWithClassifier({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] }, () => true));
      await expect(f(`https://${NAME}:${p}/jwks`)).rejects.toMatchObject({ reason: 'tls' }); // breaks (connect_failed) without EPROTO in TLS_ERROR
    } finally {
      plain.close();
    }
  });

  it('JwksFetchRefused carries the reason (positive control for the shape the tests match on)', () => {
    expect(new JwksFetchRefused('http_404')).toMatchObject({ reason: 'http_404', name: 'JwksFetchRefused' });
  });
});
