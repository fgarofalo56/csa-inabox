/**
 * The shape rule for ARM URLs, and that every transport applies it before a
 * request (and, in the shared clients, before a token).
 *
 * Each refused row names the value; deleting the matching check in
 * arm-request-guard.ts makes that row send a request and go red.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const getToken = vi.hoisted(() => vi.fn(async () => ({ token: 't', expiresOnTimestamp: Date.now() + 3_600_000 })));
vi.mock('@azure/identity', () => {
  class C { getToken = getToken; }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { getToken = getToken; } }));

import { armRequestUrlProblem, assertArmRequestUrl, ArmRequestUrlError, isArmRequestUrl } from '../arm-request-guard';
import { fetchWithTimeout } from '../fetch-with-timeout';
import { armCountedFetch } from '../arm-counted-fetch';
import { armCountedRawFetch } from '@/lib/util/arm-counted-raw-fetch';
import { assertSameOrigin, resolveSameOriginUrl } from '@/lib/util/same-origin-url';
import * as armClient from '../arm-client';
import * as monitorArm from '../monitor-arm';

const ARM = 'https://management.azure.com';
const FACTORY = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-a/providers/Microsoft.DataFactory/factories/adf-a';

const REFUSED: [string, string][] = [
  ['fragment', `${FACTORY}#/pipelines?api-version=1`],
  ['backslash', `${FACTORY}\\x?api-version=1`],
  ['second query separator', `${FACTORY}?x=1/pipelines?api-version=1`],
  ['encoded slash', `${FACTORY}/pipelines/a%2fb?api-version=1`],
  ['encoded slash, upper case', `${FACTORY}/pipelines/a%2Fb?api-version=1`],
  ['encoded backslash', `${FACTORY}/pipelines/a%5cb?api-version=1`],
  ['encoded dot', `${FACTORY}/pipelines/%2e%2e?api-version=1`],
  ['double-encoded slash', `${FACTORY}/pipelines/a%252fb?api-version=1`],
  ['dot with one digit encoded twice', `${FACTORY}/pipelines/%252%65?api-version=1`],
  ['dot with every character encoded', `${FACTORY}/pipelines/%25%32%65?api-version=1`],
  ['slash under nine levels of encoding', `${FACTORY}/pipelines/a%${'25'.repeat(9)}2fb?api-version=1`],
  ['newline', `${FACTORY}/pipe\nlines?api-version=1`],
  ['tab inside a dot segment', `${FACTORY}/.\t./x?api-version=1`],
  ['parent segment', `${FACTORY}/pipelines/../x?api-version=1`],
  ['trailing parent segment', `${FACTORY}/pipelines/..?api-version=1`],
  ['current segment', `${FACTORY}/pipelines/.?api-version=1`],
];

const ACCEPTED: [string, string][] = [
  ['a plain resource', `${FACTORY}/pipelines/p1?api-version=2018-06-01`],
  ['a name with dots', `${FACTORY}/pipelines/a..b.c?api-version=2018-06-01`],
  ['an encoded space', `${FACTORY}/pipelines/my%20pipe?api-version=2018-06-01`],
  ['a raw space from an ARM id', '/subscriptions/s/resourceGroups/rg/providers/microsoft.insights/actionGroups/Ops team?api-version=1'],
  ['a letter outside ASCII', '/subscriptions/s/resourceGroups/rg-\u00e9t\u00e9/resources?api-version=1'],
  ['parentheses and $Default', '/subscriptions/s/resourceGroups/rg(1)/providers/Microsoft.EventHub/namespaces/n/eventhubs/e/consumergroups/$Default?api-version=1'],
  ['the root', '/?api-version=1'],
];

/** nextLink shapes ARM returns: port, encoded skiptoken, raw `$`, `..` and `%2f` in the query. */
const NEXT_LINKS = [
  `${ARM}/subscriptions/s/resources?api-version=2021-04-01&%24skiptoken=eyJuZXh0UGFydGl0aW9uS2V5IjoiMSE4IVJFUTBNdyUzRCUzRCJ9`,
  `${ARM}:443/subscriptions/s/providers/Microsoft.Web/sites?api-version=2022-03-01&$skipToken=a%2Fb%2B%3D%3D`,
  `${ARM}/subscriptions/s/providers/microsoft.insights/eventtypes/management/values?api-version=2015-04-01&$filter=eventTimestamp%20ge%20'2026-01-01T00%3a00%3a00Z'&$skiptoken=zz%7e..%2e`,
];

const fetchMock = vi.fn(async () => new Response('{"value":[]}', { status: 200 }));
beforeEach(() => {
  vi.stubEnv('LOOM_ARM_ENDPOINT', '');
  vi.stubEnv('AZURE_CLOUD', '');
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  getToken.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const TRANSPORTS: [string, (p: string) => Promise<unknown>][] = [
  ['fetchWithTimeout', (p) => fetchWithTimeout(`${ARM}${p}`)],
  ['armCountedFetch', (p) => armCountedFetch(`${ARM}${p}`, { method: 'DELETE' })],
  ['armCountedRawFetch', (p) => armCountedRawFetch(`${ARM}${p}`)],
];
const SHARED: [string, (p: string) => Promise<unknown>][] = [
  ['arm-client armGet', (p) => armClient.armGet(p)],
  ['arm-client armGet, absolute', (p) => armClient.armGet(`${ARM}${p}`)],
  ['arm-client armDelete', (p) => armClient.armDelete(p)],
  ['monitor-arm armGet', (p) => monitorArm.armGet(p)],
  ['monitor-arm armGet, absolute', (p) => monitorArm.armGet(`${ARM}${p}`)],
  ['monitor-arm armPut', (p) => monitorArm.armPut(p, {})],
  ['monitor-arm armPost', (p) => monitorArm.armPost(p, {})],
  ['monitor-arm armPatch', (p) => monitorArm.armPatch(p, {})],
  ['monitor-arm armDelete', (p) => monitorArm.armDelete(p)],
];

describe('ARM request URL shape', () => {
  it.each(REFUSED)('refuses a %s', (_l, p) => {
    expect(armRequestUrlProblem(`${ARM}${p}`)).toEqual(expect.any(String));
    expect(() => assertArmRequestUrl(`${ARM}${p}`)).toThrow(ArmRequestUrlError);
  });
  it.each(ACCEPTED)('accepts %s', (_l, p) => {
    expect(armRequestUrlProblem(`${ARM}${p}`)).toBeNull();
  });
  it.each(NEXT_LINKS)('accepts the nextLink %s', (u) => {
    expect(isArmRequestUrl(u)).toBe(true);
    expect(armRequestUrlProblem(u)).toBeNull();
    expect(() => resolveSameOriginUrl(u, ARM)).not.toThrow();
  });
  it('checks an absolute URL while it is still raw', () => {
    const u = `${ARM}${FACTORY}/pipelines/../x`;
    expect(() => resolveSameOriginUrl(u, ARM)).toThrow(ArmRequestUrlError);
    expect(() => assertSameOrigin(u, ARM)).toThrow(ArmRequestUrlError);
  });
  it('leaves other origins alone', async () => {
    await fetchWithTimeout('https://example.test/a/../b?x=1?y=2#z');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['LOOM_ARM_ENDPOINT', 'https://arm.example.test', 'https://arm.example.test'],
    ['AZURE_CLOUD', 'AzureUSGovernment', 'https://management.usgovcloudapi.net'],
    ['AZURE_ARM_HOST', 'arm2.example.test', 'https://arm2.example.test'],
  ])('covers the ARM origin chosen by %s', async (k, v, origin) => {
    vi.stubEnv(k, v);
    await expect(fetchWithTimeout(`${origin}/subscriptions/a/../b`)).rejects.toThrow(ArmRequestUrlError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('is linear: long inputs of each pattern class finish quickly', () => {
    const t0 = performance.now();
    for (const unit of ['%25', '%', ' ', '\u00e9', '..', './', '?', '%2', '%25%32']) {
      armRequestUrlProblem(`${ARM}/${unit.repeat(300_000)}`);
    }
    // A quadratic pattern needs minutes at this length.
    expect(performance.now() - t0).toBeLessThan(10_000);
  });
});

describe('every ARM transport applies it before the request', () => {
  for (const [name, run] of [...TRANSPORTS, ...SHARED]) {
    it.each(REFUSED)(`${name}: %s sends nothing`, async (_l, p) => {
      await expect(run(p)).rejects.toThrow(/refused/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it(`${name}: a well-formed URL is sent`, async () => {
      await run(ACCEPTED[0][1]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }
  for (const [name, run] of SHARED) {
    it(`${name}: refuses before a token is acquired`, async () => {
      await expect(run(`${FACTORY}/pipelines/..?api-version=1`)).rejects.toThrow(/refused/i);
      expect(getToken).not.toHaveBeenCalled();
    });
  }
});

/**
 * Census: a source file that names the ARM endpoint may reach HTTP only through
 * the transports above. A file with its own `fetch` (called, or passed on as a
 * value) or another HTTP client fails here until it is listed with a reason.
 *
 * Static and file-level: it cannot see an ARM URL that is built in one file and
 * fetched in another that never names the endpoint.
 */
describe('no other path to the ARM origin', () => {
  const ROOT = path.resolve(__dirname, '../../..');
  const MARKER = /\barm(?:Base|Host|Scope|Audience)\b|AZURE_ARM_HOST|management\.azure\.com|management\.usgovcloudapi\.net/;
  const OWN_HTTP = [
    /(?<![\w.$'"`/-])fetch\s*\(/,
    /(?:\?\?|\|\||[=,(:])\s*fetch\s*(?=[;,)\n])/,
    /\b(?:globalThis|window|global)\.fetch\b/,
    /from\s+['"](?:undici|axios|got|node-fetch|node:https?|https?|@azure\/core-rest-pipeline)['"]/,
  ];
  const strip = (s: string) => s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\w'"`])\/\/[^\n]*/g, '$1');
  const hasOwnHttp = (src: string) => { const c = strip(src); return MARKER.test(c) && OWN_HTTP.some((r) => r.test(c)); };

  const ALLOWED: Record<string, string> = {
    'lib/util/arm-counted-raw-fetch.ts': 'the checked transport for a bare fetch',
    'lib/setup/user-arm-deploy.ts': 'sends the signed-in user\'s own ARM token, not the console\'s',
    'lib/admin/health-probes.ts': 'probes Key Vault and app endpoints, never ARM',
    'lib/clients/azure-connections-client.ts': 'the bare fetch is the Log Analytics query endpoint',
    'lib/clients/jupyter-server-client.ts': 'the bare fetch is the compute instance\'s own host',
    'lib/brain/run/cli.ts': 'the scheduled scan runs outside the console with its own reader identity',
  };

  function files(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!['__tests__', 'node_modules', '.next'].includes(e.name)) files(p, out); }
      else if (/\.tsx?$/.test(e.name) && !/\.(test|spec|d)\.tsx?$/.test(e.name)) out.push(p);
    }
    return out;
  }

  it('finds exactly the listed files', () => {
    const all = [...files(path.join(ROOT, 'lib')), ...files(path.join(ROOT, 'app'))];
    expect(all.length).toBeGreaterThan(1000);
    const found = all.filter((f) => hasOwnHttp(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort();
    expect(found).toEqual(Object.keys(ALLOWED).sort());
  });

  it.each([
    'const r = await fetch(`${armBase()}/x`);',
    'const f = opts.fetchImpl ?? fetch;\nawait f(`${armBase()}/x`);',
    'export async function g(u = armBase(), f: typeof fetch = fetch,\n) {}',
    "import { request } from 'undici';\nrequest(armBase());",
    'globalThis.fetch(armBase());',
  ])('recognises a new one: %s', (src) => {
    expect(hasOwnHttp(src)).toBe(true);
  });
  it('does not flag the checked transports or a comment', () => {
    expect(hasOwnHttp('await armCountedFetch(`${armBase()}/x`);\n// fetch(armBase())\nfetchWithTimeout(armBase());')).toBe(false);
  });
});
