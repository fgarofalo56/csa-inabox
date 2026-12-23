/**
 * Role policy for the Cosmos navigator routes.
 *
 * Route files and their exported methods are read FROM DISK, so a new route or
 * method is covered the day it is added. The two Azure clients are replaced by
 * recorders: every function they export reports its name to `calls`.
 *
 * The admin table is the positive control for the refusal table: it shows the
 * same request reaches a client, so "no client call" on a refusal is not an
 * artefact of a request too thin to get there.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: null as any,
  calls: [] as string[],
  gateChecks: 0,
}));

vi.mock('@/lib/auth/session', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getSession: () => h.session,
}));

function recording(actual: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    const isClass = typeof value === 'function' && /^class\s/.test(Function.prototype.toString.call(value));
    out[name] = typeof value !== 'function' || isClass
      ? value
      : async () => { h.calls.push(name); return { document: {} }; };
  }
  return out;
}

vi.mock('@/lib/azure/cosmos-account-client', async (importActual) => ({
  ...recording(await importActual<Record<string, unknown>>()),
  cosmosConfigGate: () => { h.gateChecks += 1; return null; },
}));
vi.mock('@/lib/azure/cosmos-data-client', async (importActual) =>
  recording(await importActual<Record<string, unknown>>()));

const API_ROOT = join(__dirname, '..');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

function routeFiles(dir: string, rel = ''): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : routeFiles(full, `${rel}${name}/`);
    return name === 'route.ts' ? [rel.replace(/\/$/, '')] : [];
  });
}

/** `<route dir> <METHOD>` for every handler exported under app/api/cosmos. */
const HANDLERS: [string, string][] = routeFiles(API_ROOT).flatMap((dir) => {
  const source = readFileSync(join(API_ROOT, dir, 'route.ts'), 'utf8');
  const names = [...source.matchAll(/^export\s+(?:async\s+function|function|const|let)\s+([A-Z]+)\b/gm)]
    .map((m) => m[1])
    .filter((n) => METHODS.includes(n));
  return names.map((method): [string, string] => [dir, method]);
});

/** POST handlers that only read. Every other non-GET handler is a write. */
const READ_POSTS = new Set(['items', 'items/rerank']);
// account-management is account-level and names no database.
const WRITES = HANDLERS.filter(([dir, m]) =>
  m !== 'GET' && !(m === 'POST' && READ_POSTS.has(dir)) && dir !== 'account-management');

interface Target { db: string; name?: string }

async function invoke(dir: string, method: string, { db, name }: Target = { db: 'sales' }) {
  // `databases POST` names the database in `id`; elsewhere `id` is an inner resource.
  const id = dir === 'databases' ? db : (name ?? 'x');
  const query = new URLSearchParams({ db, container: 'c', kind: 'udf', name: name ?? 'n', id: 'x' });
  const body = {
    db, id, container: 'c', sprocName: name ?? 's', document: { id: 'x' }, op: 'upsert',
    section: 'consistency', consistencyPolicy: { defaultConsistencyLevel: 'Session' },
    mode: 'manual', value: 400, kind: 'udf', body: 'function f(){}', partitionKey: '/id',
    intent: 'q', field: 'text', defaultTtl: 1,
  };
  const url = `http://localhost/api/cosmos/${dir}?${query}`;
  const req: any = new Request(url, method === 'GET' || method === 'DELETE'
    ? { method }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  req.nextUrl = new URL(url);
  const mod = await import(/* @vite-ignore */ `../${dir}/route`);
  const res: Response = await mod[method](req, { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() };
}

const session = (oid: string, extra: Record<string, unknown> = {}) =>
  ({ claims: { oid, groups: [] }, exp: 9_999_999_999, ...extra });

beforeEach(() => {
  h.session = null;
  h.calls = [];
  h.gateChecks = 0;
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
  vi.stubEnv('LOOM_COSMOS_ENDPOINT', 'https://acct-loom.documents.azure.us:443/');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-loom');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT_ENDPOINT', '');
  vi.stubEnv('LOOM_COSMOS_DATABASE', 'control-db');
});
afterEach(() => { vi.unstubAllEnvs(); });

it('reads the handler list from disk', () => {
  // 0 would turn every table below into a vacuous pass.
  expect(HANDLERS.length).toBeGreaterThanOrEqual(19);
  expect(WRITES.length).toBeGreaterThanOrEqual(10);
});

describe.each(HANDLERS)('%s %s', (dir, method) => {
  it('answers a signed-in non-admin 403 before the config gate and any client call', async () => {
    h.session = session('someone-else');
    const r = await invoke(dir, method);
    expect([r.status, r.body.code]).toEqual([403, 'admin_only']);
    expect([h.calls, h.gateChecks]).toEqual([[], 0]);
  });

  it('refuses a device-code session even for the admin principal', async () => {
    h.session = session('admin-oid', { authVia: 'device_code' });
    const r = await invoke(dir, method);
    expect([r.status, r.body.code]).toEqual([403, 'interactive_sign_in_required']);
    expect(h.calls).toEqual([]);
  });

  it('answers 401 without a session', async () => {
    const r = await invoke(dir, method);
    expect(r.status).toBe(401);
    expect(h.calls).toEqual([]);
  });

  it('lets a tenant admin through to the client', async () => {
    h.session = session('admin-oid');
    // Account-level changes are refused on Loom's own account.
    if (dir === 'account-management') vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-customer');
    const r = await invoke(dir, method);
    expect(r.status).toBe(200);
    expect(h.calls.length).toBeGreaterThan(0);
  });
});

describe.each(WRITES)("%s %s against Loom's own database", (dir, method) => {

  beforeEach(() => { h.session = session('admin-oid'); });

  it('is refused for an admin without reaching the client', async () => {
    const r = await invoke(dir, method, { db: 'control-db' });
    expect([r.status, r.body.code]).toEqual([403, 'loom_own_store']);
    expect(h.calls).toEqual([]);
  });

  it('is allowed for the same database name in a different account', async () => {
    vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-customer');
    const r = await invoke(dir, method, { db: 'control-db' });
    expect(r.status).toBe(200);
    expect(h.calls.length).toBeGreaterThan(0);
  });
});

describe("how Loom's own store is resolved", () => {
  beforeEach(() => { h.session = session('admin-oid'); });
  const remove = (db: string) => invoke('databases', 'DELETE', { db });

  it.each([
    ['another casing', 'CONTROL-DB'],
    ['surrounding space', ' control-db '],
    ['the scheduler and business-event default', 'loom'],
    ['the direct-lake config default', 'direct-lake-config'],
  ])('refuses %s', async (_label, db) => {
    expect((await remove(db)).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("defaults to the client's `loom` when no database is configured", async () => {
    vi.stubEnv('LOOM_COSMOS_DATABASE', '');
    expect((await remove('loom')).status).toBe(403);
    expect((await remove('control-db')).status).toBe(200);
  });

  it('matches the account through a pinned data-plane endpoint', async () => {
    vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-customer');
    vi.stubEnv('LOOM_COSMOS_ACCOUNT_ENDPOINT', 'https://acct-loom.documents.azure.us');
    expect((await remove('control-db')).status).toBe(403);
  });

  it('still lets an admin read it', async () => {
    const r = await invoke('items', 'POST', { db: 'control-db' });
    expect(r.status).toBe(200);
    expect(h.calls).toEqual(['queryItems']);
  });

  it.each(['.', '..'])('rejects %s as a resource name', async (db) => {
    vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-customer');
    expect((await remove(db)).status).toBe(400);
    expect(h.calls).toEqual([]);
  });
});
