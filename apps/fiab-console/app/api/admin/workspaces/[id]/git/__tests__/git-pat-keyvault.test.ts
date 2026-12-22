/**
 * Git PAT lives in Key Vault: mint route, connect route, meta route.
 *
 * Seam test: the real route handlers run; only the session guard, Key Vault,
 * Cosmos and the outbound git REST client are faked.
 *
 * What value breaks each assertion:
 *   - "PAT value never in the response / binding / audit": a mint route that
 *     echoes `pat`, or a connect that puts `secret` on the Cosmos doc.
 *   - "foreign ref 403": a route that accepts any `loom-git-` name lets an admin
 *     of workspace A bind workspace B's PAT.
 *   - "meta ignores pat=": a route that still reads the query parameter keeps
 *     secrets in URLs and logs.
 *   - "host refused, no outbound call": a route that probes before checking the
 *     host sends the PAT to the attacker host.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const PAT = 'fixture-pat-one';
const WS = 'ws-one';
const OTHER_WS = 'ws-two';

const kv = vi.hoisted(() => ({
  store: new Map<string, string>(),
  gate: null as null | { missing: string; detail: string },
}));
vi.mock('@/lib/azure/kv-secrets-client', () => ({
  kvSecretsConfigGate: () => kv.gate,
  putKeyVaultSecret: vi.fn(async (name: string, value: string) => { kv.store.set(name, value); return { name }; }),
  getKeyVaultSecretValue: vi.fn(async (name: string) => {
    const v = kv.store.get(name);
    if (v === undefined) throw Object.assign(new Error('not found'), { status: 404 });
    return v;
  }),
  deleteKeyVaultSecret: vi.fn(),
}));

const cosmos = vi.hoisted(() => ({ docs: new Map<string, any>() }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  workspaceGitContainer: async () => ({
    item: (id: string) => ({ read: async () => ({ resource: cosmos.docs.get(id) }), delete: async () => { cosmos.docs.delete(id); } }),
    items: { upsert: async (d: any) => { cosmos.docs.set(d.id, d); return { resource: d }; } },
  }),
}));

vi.mock('@/lib/auth/workspace-guard', () => ({
  resolveAdminWorkspace: vi.fn(async () => ({ session: { claims: { upn: 'admin@contoso.com', oid: 'oid-1' } } })),
}));

const git = vi.hoisted(() => ({
  githubListBranches: vi.fn(async () => []),
  githubListRepos: vi.fn(async () => []),
  adoListBranches: vi.fn(async () => []),
  adoListProjects: vi.fn(async () => []),
  adoListRepos: vi.fn(async () => []),
}));
vi.mock('@/lib/clients/git-integration-client', async () => {
  const actual = await vi.importActual<any>('@/lib/clients/git-integration-client');
  return { ...actual, ...git, githubCloudGate: () => null, githubAvailable: () => true };
});

import { POST as mintPost } from '../pat/route';
import { POST as connectPost } from '../route';
import { GET as metaGet } from '../meta/route';
import { resolveAdminWorkspace } from '@/lib/auth/workspace-guard';

const props = (id = WS) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown) => ({ json: async () => body }) as any;
const metaReq = (qs: string) => ({ nextUrl: new URL(`http://x/api/admin/workspaces/${WS}/git/meta?${qs}`) }) as any;

beforeEach(() => {
  kv.store.clear(); kv.gate = null; cosmos.docs.clear();
  Object.values(git).forEach((f) => f.mockClear());
  vi.mocked(resolveAdminWorkspace).mockResolvedValue({ session: { claims: { upn: 'admin@contoso.com', oid: 'oid-1' } } } as any);
});

describe('POST .../git/pat (mint)', () => {
  it('writes loom-git-<ws>-pat and returns only the reference', async () => {
    const res = await mintPost(post({ provider: 'github', pat: PAT }), props());
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ ok: true, patSecretRef: `loom-git-${WS}-pat` });
    expect(kv.store.get(`loom-git-${WS}-pat`)).toBe(PAT);
    expect(text).not.toContain(PAT);
  });

  it('refuses a disallowed git host before writing anything', async () => {
    const res = await mintPost(post({ provider: 'github', githubHost: 'evil.example', pat: PAT }), props());
    const j = await res.json();
    expect(res.status).toBe(400);
    expect(j.code).toBe('git_host_not_allowed');
    expect(j.error).toContain('github.com');
    expect(kv.store.size).toBe(0);
  });

  it('returns the admin guard response untouched and writes nothing', async () => {
    vi.mocked(resolveAdminWorkspace).mockResolvedValue({ resp: new Response('{"ok":false}', { status: 403 }) } as any);
    const res = await mintPost(post({ provider: 'github', pat: PAT }), props());
    expect(res.status).toBe(403);
    expect(kv.store.size).toBe(0);
  });

  it('honest 503 when Key Vault is not configured, never echoing the PAT', async () => {
    kv.gate = { missing: 'LOOM_KEY_VAULT_URI', detail: 'Key Vault is not configured' };
    const res = await mintPost(post({ provider: 'ado', pat: PAT }), props());
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(PAT);
  });
});

describe('POST .../git (connect)', () => {
  const ghBody = (extra: Record<string, unknown>) => ({ provider: 'github', githubOwner: 'o', githubRepo: 'r', branch: 'main', ...extra });

  it('with patSecretRef: probes with the KV value, stores only the ref in Cosmos, writes no new secret', async () => {
    kv.store.set(`loom-git-${WS}-pat`, PAT);
    const res = await connectPost(post(ghBody({ patSecretRef: `loom-git-${WS}-pat` })), props());
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(git.githubListBranches).toHaveBeenCalledWith('o', 'r', PAT, 'https://api.github.com');
    const doc = cosmos.docs.get(WS);
    expect(doc.secretRef).toBe(`loom-git-${WS}-pat`);
    expect(JSON.stringify(doc)).not.toContain(PAT);
    expect(text).not.toContain(PAT);
    expect(JSON.parse(text).git.hasSecret).toBe(true);
  });

  it('refuses another workspace\'s secret ref (403) and never reads it', async () => {
    kv.store.set(`loom-git-${OTHER_WS}-pat`, 'other-pat-value');
    const res = await connectPost(post(ghBody({ patSecretRef: `loom-git-${OTHER_WS}-pat` })), props());
    expect(res.status).toBe(403);
    expect(git.githubListBranches).not.toHaveBeenCalled();
    expect(cosmos.docs.size).toBe(0);
  });

  it('refuses a platform secret as the ref', async () => {
    kv.store.set('loom-github-mcp-pat', 'platform-value');
    const res = await connectPost(post(ghBody({ patSecretRef: 'loom-github-mcp-pat' })), props());
    expect(res.status).toBe(403);
    expect(git.githubListBranches).not.toHaveBeenCalled();
  });

  it('refuses a PAT aimed at evil.example without any outbound call', async () => {
    kv.store.set(`loom-git-${WS}-pat`, PAT);
    const res = await connectPost(post(ghBody({ githubHost: 'evil.example', patSecretRef: `loom-git-${WS}-pat` })), props());
    expect((await res.json()).code).toBe('git_host_not_allowed');
    expect(res.status).toBe(400);
    expect(git.githubListBranches).not.toHaveBeenCalled();
  });

  it('legacy body with a raw pat still connects; the value goes to Key Vault, not Cosmos', async () => {
    const res = await connectPost(post(ghBody({ pat: PAT })), props());
    expect(res.status).toBe(200);
    expect(kv.store.get(`loom-git-${WS}-pat`)).toBe(PAT);
    expect(JSON.stringify(cosmos.docs.get(WS))).not.toContain(PAT);
  });
});

describe('GET .../git/meta', () => {
  it('resolves the PAT from patSecretRef and calls the host with it', async () => {
    kv.store.set(`loom-git-${WS}-pat`, PAT);
    const res = await metaGet(metaReq(`action=gh-branches&owner=o&repo=r&patSecretRef=loom-git-${WS}-pat`), props());
    expect(res.status).toBe(200);
    expect(git.githubListBranches).toHaveBeenCalledWith('o', 'r', PAT, 'https://api.github.com');
  });

  it('ignores a legacy pat= query parameter (no secret in the URL)', async () => {
    const res = await metaGet(metaReq(`action=gh-branches&owner=o&repo=r&pat=${PAT}`), props());
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('no_pat');
    expect(git.githubListBranches).not.toHaveBeenCalled();
  });

  it('refuses another workspace\'s ref with 403', async () => {
    kv.store.set(`loom-git-${OTHER_WS}-pat`, 'other-pat-value');
    const res = await metaGet(metaReq(`action=gh-branches&owner=o&repo=r&patSecretRef=loom-git-${OTHER_WS}-pat`), props());
    expect(res.status).toBe(403);
    expect(git.githubListBranches).not.toHaveBeenCalled();
  });

  it('refuses a disallowed host before sending the PAT', async () => {
    kv.store.set(`loom-git-${WS}-pat`, PAT);
    const res = await metaGet(metaReq(`action=gh-repos&owner=o&host=evil.example&patSecretRef=loom-git-${WS}-pat`), props());
    expect(res.status).toBe(400);
    expect(git.githubListRepos).not.toHaveBeenCalled();
  });
});
