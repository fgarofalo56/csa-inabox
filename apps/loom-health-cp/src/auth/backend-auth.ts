// SMART Backend Services client authentication (security.md A6): a signed JWT
// client assertion verified against the client's registered JWKS. Every failure
// is `invalid_client`; no failure reveals which step refused.

import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { Agent, request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import type { Collection } from '../store/types.js';
import { StoreConflictError } from '../http/errors.js';
import { normalizeJwk, normalizeJwks } from './jwk-normalize.js';
import { isPublicAddress } from './jwks-guard.js';
import { OAuthError, sha256hex, type ClientDoc, type ReplayDoc } from './types.js';

export const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const MAX_ASSERTION_LIFETIME_S = 300;
export const CLOCK_SKEW_S = 60;
const ALGS = ['RS384', 'ES384'] as const;

export interface FetchedJwks {
  keys: JWK[];
  /** Seconds the response may be cached (Cache-Control max-age); 0 when absent. */
  maxAgeS: number;
}
export type JwksFetcher = (url: string) => Promise<FetchedJwks>;

/** A fetched JWKS document is at most this many BYTES (UTF-8 on the wire, not UTF-16 string units). */
export const MAX_JWKS_BYTES = 256 * 1024;
/** The same key-count ceiling as an inline JWKS (ClientCreateSchema keys.max(20)). */
export const MAX_FETCHED_KEYS = 20;

/**
 * The body as UTF-8 text, read chunk by chunk and ABORTED as soon as it passes `cap` bytes, so an oversize document
 * is never buffered beyond the cap plus one chunk. A stream error AFTER `signal` fired (the timeout cut the body
 * off mid-read; Node reports it as a bare `Error: aborted`) is a `timeout`, not an unexplained failure.
 */
export async function readCapped(res: Response, cap: number, signal?: AbortSignal): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let step: Awaited<ReturnType<typeof reader.read>>;
    try {
      step = await reader.read();
    } catch (e) {
      if (signal?.aborted) throw new JwksFetchRefused('timeout');
      throw e;
    }
    const { done, value } = step;
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      throw new JwksFetchRefused('too_large', 'jwks document too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Why a jwksUrl fetch was refused, logged as auth.jwks_fetch_refused {clientId, reason}. Never the URL query and
 * never the body. `connect_failed` (refused / reset / unreachable), `timeout` and `invalid_document` (not JSON, no
 * keys array) exist so a non-TLS network fault is never reported as `tls`.
 */
export type JwksRefusalReason =
  | 'private_address'
  | 'dns_failed'
  | 'tls'
  | 'too_large'
  | 'too_many_keys'
  | `http_${number}`
  | 'connect_failed'
  | 'timeout'
  | 'invalid_document';

export class JwksFetchRefused extends Error {
  constructor(
    readonly reason: JwksRefusalReason,
    message = `jwks fetch refused: ${reason}`,
  ) {
    super(message);
    this.name = 'JwksFetchRefused';
  }
}

/** One GET to a vetted https URL; the default is pinnedJwksTransport. A `typeof fetch` also fits (tests). */
export type JwksTransport = (url: URL, init: RequestInit) => Promise<Response>;

export interface PinnedJwksOptions {
  /** Resolves a hostname to ALL its addresses. Default: dns.lookup(host, { all: true }). */
  resolve?: (host: string) => Promise<LookupAddress[]>;
  /** TEST ONLY: the https.request used to connect (a spy proves no socket is opened on a refusal). */
  request?: typeof httpsRequest;
  /** TEST ONLY: PEMs trusted IN ADDITION to Node's default roots. Verification itself is never disabled. */
  ca?: string[];
}

// EPROTO: the peer is not speaking TLS (e.g. plain HTTP on the port); OpenSSL reports "wrong version number".
const TLS_ERROR = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|HOSTNAME|ALTNAME|EPROTO/;

/**
 * `p`, or a `timeout` refusal as soon as `signal` fires. The underlying getaddrinfo cannot be cancelled (it keeps
 * its libuv thread until the OS resolver gives up); this bounds how long the FETCH waits, not that thread.
 */
function raceSignal<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new JwksFetchRefused('timeout'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new JwksFetchRefused('timeout'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/**
 * The SSRF-safe transport (#5522). On EVERY call: resolve the host to all its addresses (an IP literal is used as
 * is; the lookup is raced against the request signal), refuse if ANY is not public, then connect to ONE vetted
 * address (the first IPv4, else the first IPv6) through a lookup that returns only that address, so Node performs
 * no second resolution between the check and the connect. SNI and the Host header stay the hostname and
 * certificate verification runs against the hostname (Node defaults; never disabled). No redirects: any non-2xx
 * is refused as http_<status>. keepAlive is off, so no pooled socket from an earlier resolution is ever reused.
 */
export function pinnedJwksTransport(opts: PinnedJwksOptions = {}): JwksTransport {
  return pinnedTransportWithClassifier(opts, isPublicAddress);
}

/**
 * @internal TEST SEAM ONLY: the same transport with the address classifier replaced, so a local 127.0.0.1 TLS
 * server can be reached. Kept out of PinnedJwksOptions so no production caller can pass it by accident.
 */
export function pinnedTransportWithClassifier(opts: PinnedJwksOptions, isPublic: (ip: string) => boolean): JwksTransport {
  const resolve = opts.resolve ?? ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
  const request = opts.request ?? httpsRequest;
  return async (url, init) => {
    if (url.protocol !== 'https:') throw new Error('jwks url must be https');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const literal = isIP(host);
    const signal = init.signal ?? undefined;
    let addrs: LookupAddress[];
    if (literal) addrs = [{ address: host, family: literal }];
    else {
      try {
        addrs = await raceSignal(resolve(host), signal);
      } catch (e) {
        if (e instanceof JwksFetchRefused) throw e;
        throw new JwksFetchRefused('dns_failed');
      }
    }
    if (addrs.length === 0) throw new JwksFetchRefused('dns_failed');
    // EVERY answer is vetted before any is chosen.
    if (addrs.some((a) => !isPublic(a.address))) throw new JwksFetchRefused('private_address');
    // Prefer IPv4: a public AAAA listed first is unusable where the CP has no IPv6 route.
    const pin = (addrs.find((a) => a.family === 4) ?? addrs[0]) as LookupAddress;
    const pinned: LookupFunction = (_hostname, options, cb) => {
      if (options.all) cb(null, [{ address: pin.address, family: pin.family }]);
      else cb(null, pin.address, pin.family);
    };
    const agent = new Agent({ keepAlive: false, lookup: pinned, ...(opts.ca ? { ca: [...rootCertificates, ...opts.ca] } : {}) });
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    return new Promise<Response>((resolveRes, reject) => {
      const req = request(url, {
        method: 'GET',
        headers,
        agent,
        lookup: pinned,
        ...(literal ? {} : { servername: host }),
        ...(signal ? { signal } : {}),
      });
      req.on('error', (e: NodeJS.ErrnoException) => {
        if (e.name === 'AbortError' || signal?.aborted) reject(new JwksFetchRefused('timeout'));
        else reject(new JwksFetchRefused(TLS_ERROR.test(String(e.code ?? '')) ? 'tls' : 'connect_failed'));
      });
      req.on('response', (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 299) {
          res.resume();
          req.destroy();
          reject(new JwksFetchRefused(`http_${status}`));
          return;
        }
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
        const body = status === 204 || status === 205 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        resolveRes(new Response(body, { status, headers: h }));
      });
      req.end();
    });
  };
}

/** Default fetcher: https only, the pinned transport, no redirects, bounded time, bytes and keys. */
export function httpsJwksFetcher(transport: JwksTransport = pinnedJwksTransport(), timeoutMs = 5000): JwksFetcher {
  return async (url) => {
    const u = new URL(url);
    if (u.protocol !== 'https:') throw new Error('jwks url must be https');
    // One signal bounds DNS, connect, TLS, headers AND the body read.
    const signal = AbortSignal.timeout(timeoutMs);
    const res = await transport(u, { redirect: 'error', signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new JwksFetchRefused(`http_${res.status}`);
    const text = await readCapped(res, MAX_JWKS_BYTES, signal);
    let body: { keys?: unknown };
    try {
      body = JSON.parse(text) as { keys?: unknown };
    } catch {
      throw new JwksFetchRefused('invalid_document');
    }
    if (!body || !Array.isArray(body.keys)) throw new JwksFetchRefused('invalid_document', 'jwks document has no keys array');
    if (body.keys.length > MAX_FETCHED_KEYS) throw new JwksFetchRefused('too_many_keys', `jwks document has more than ${MAX_FETCHED_KEYS} keys`);
    const cc = /max-age=(\d+)/i.exec(res.headers.get('cache-control') ?? '');
    return { keys: body.keys as JWK[], maxAgeS: cc ? Number(cc[1]) : 0 };
  };
}

/** Cache bounded by the client's Cache-Control (the spec says SHALL NOT cache longer). */
export function cachingJwksFetcher(inner: JwksFetcher, now: () => Date): JwksFetcher {
  const cache = new Map<string, { until: number; v: FetchedJwks }>();
  return async (url) => {
    const hit = cache.get(url);
    if (hit && hit.until > now().getTime()) return hit.v;
    const v = await inner(url);
    if (v.maxAgeS > 0) cache.set(url, { until: now().getTime() + v.maxAgeS * 1000, v });
    else cache.delete(url);
    return v;
  };
}

export interface AssertionDeps {
  replay: Collection<ReplayDoc>;
  fetchJwks: JwksFetcher;
  now: () => Date;
  /** Identifiers only (#5518): never key material. */
  log?: (event: string, fields: Record<string, string | number>) => void;
}

/**
 * The keys an assertion may be verified with: ONLY re-derived key material (#5518), never the stored or fetched
 * members as given. A stored inline JWKS is re-normalized on every read: one key that fails (a doc written before
 * the CP normalized, or edited out of band) makes the WHOLE stored set absent, logged as auth.client_jwks_invalid,
 * so the client fails closed. A fetched JWKS is a third party's document that may carry keys for other uses: it is
 * first narrowed to the keys whose `kid` and `kty` fit the assertion header (`pick`), and ONLY those are normalized
 * (with FETCHED_IGNORED_MEMBERS skipped), so the rest of the document is never parsed, on a cache hit or not. A
 * candidate that fails is dropped (logged as a count). More than MAX_FETCHED_KEYS keys yields none.
 */
export function verificationKeys(
  client: ClientDoc,
  fetched: readonly unknown[] | undefined,
  log?: AssertionDeps['log'],
  pick?: { kid: string; alg: string },
): JWK[] {
  if (fetched) {
    if (fetched.length > MAX_FETCHED_KEYS) {
      log?.('auth.client_jwks_too_many_keys', { clientId: client.clientId, keys: fetched.length });
      return [];
    }
    const candidates = pick ? fetched.filter((k) => isObject(k) && k.kid === pick.kid && keyMatchesAlg(k as JWK, pick.alg)) : fetched;
    const keys = candidates.map((k) => normalizeJwk(k, 'jwk', { fetched: true })).flatMap((r) => ('jwk' in r ? [r.jwk] : []));
    if (keys.length < candidates.length) log?.('auth.client_jwks_keys_dropped', { clientId: client.clientId, dropped: candidates.length - keys.length });
    return keys;
  }
  if (!client.jwks) return [];
  const r = normalizeJwks(Array.isArray(client.jwks.keys) ? client.jwks.keys : []);
  if ('error' in r || r.keys.length === 0) {
    log?.('auth.client_jwks_invalid', { clientId: client.clientId });
    return [];
  }
  return r.keys;
}

const refuse = (): OAuthError => new OAuthError('invalid_client', 'client authentication failed');

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function keyMatchesAlg(k: JWK, alg: string): boolean {
  return alg === 'RS384' ? k.kty === 'RSA' : k.kty === 'EC' && k.crv === 'P-384';
}

/**
 * Verify `assertion` for `client` against `tokenUrl`. Order is the A6 order:
 * header, key selection, signature, claims, replay.
 */
export async function verifyClientAssertion(
  assertion: string,
  client: ClientDoc,
  tokenUrl: string,
  deps: AssertionDeps,
): Promise<void> {
  let jti: string;
  let exp: number;
  const nowS = Math.floor(deps.now().getTime() / 1000);
  try {
    // 1. JOSE header
    const header = decodeProtectedHeader(assertion);
    if (header.typ !== 'JWT' || !header.kid || !header.alg || !(ALGS as readonly string[]).includes(header.alg)) throw refuse();
    // 3. jku, when present, must equal the registered URL exactly
    if (header.jku !== undefined && header.jku !== client.jwksUrl) throw refuse();
    // 3/4. key source, then exactly one key with this kid and a kty consistent with alg
    let keys: JWK[];
    if (client.jwksUrl) {
      let fetched: FetchedJwks;
      try {
        fetched = await deps.fetchJwks(client.jwksUrl);
      } catch (e) {
        // Reason only: never the URL (its query may carry a token) and never the body.
        deps.log?.('auth.jwks_fetch_refused', { clientId: client.clientId, reason: e instanceof JwksFetchRefused ? e.reason : 'fetch_failed' });
        throw refuse();
      }
      keys = verificationKeys(client, fetched.keys, deps.log, { kid: header.kid, alg: header.alg });
    }
    else if (client.jwks) keys = verificationKeys(client, undefined, deps.log);
    else throw refuse();
    const matches = keys.filter((k) => k.kid === header.kid && keyMatchesAlg(k, header.alg as string));
    if (matches.length !== 1) throw refuse();
    const key = await importJWK(matches[0] as JWK, header.alg);
    // 5 + 2. signature and claims (iss == sub == client_id, aud == token url, exp, jti)
    const { payload } = await jwtVerify(assertion, key, {
      algorithms: [header.alg],
      typ: 'JWT',
      issuer: client.clientId,
      subject: client.clientId,
      audience: tokenUrl,
      requiredClaims: ['exp', 'jti', 'iss', 'sub', 'aud'],
      clockTolerance: CLOCK_SKEW_S,
      currentDate: deps.now(),
    });
    exp = payload.exp as number;
    if (exp - nowS > MAX_ASSERTION_LIFETIME_S) throw refuse();
    if (typeof payload.jti !== 'string' || payload.jti.length === 0 || payload.jti.length > 256) throw refuse();
    jti = payload.jti;
  } catch {
    // Fail closed: a malformed token, an unreachable JWKS or a bad key all read as a failed assertion.
    throw refuse();
  }
  // 6. replay: create-if-absent in the shared store; 409 means seen before.
  // Outside the try so a store fault surfaces as a server error, not as "bad client".
  try {
    await deps.replay.create({ id: sha256hex(`${client.clientId}|${jti}`), ttl: Math.max(exp - nowS, 0) + CLOCK_SKEW_S });
  } catch (e) {
    if (e instanceof StoreConflictError) throw refuse();
    throw e;
  }
}
