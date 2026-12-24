/**
 * Unit tests for the AML Compute-Instance Jupyter backend routes:
 *   /api/notebook/[id]/execute   (POST aml-ci branch + GET state)
 *   /api/notebook/[id]/contents  (GET read + PUT write)
 *
 * The network-touching jupyter-server-client functions are mocked; the pure
 * normalizeJupyterOutput stays real (vi.importActual). LOOM_NOTEBOOK_BACKEND is
 * pinned to 'aml-ci' so resolveNotebookBackend() routes into the new branch.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: vi.fn() }));
const access = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('@/lib/auth/item-access', () => ({ resolveItemAccessByOid: access.resolve }));
// The execute route statically imports the Synapse clients (which pull in
// @azure/identity at module-eval). Stub them so this aml-ci unit test stays
// hermetic — resolveNotebookBackend mirrors the real env logic; the magic
// parsers return null for plain Python cells (the only cells exercised here).
vi.mock('@/lib/azure/synapse-livy-client', () => ({
  resolveNotebookBackend: () => {
    const v = (process.env.LOOM_NOTEBOOK_BACKEND || '').trim().toLowerCase();
    if (v === 'databricks') return 'databricks';
    if (v === 'aml-ci' || v === 'aml' || v === 'jupyter') return 'aml-ci';
    return 'synapse';
  },
  parseMagicKind: () => null,
  parseConfigureMagic: () => null,
  normalizeLivyOutput: () => null,
  getLivySession: vi.fn(),
  submitLivyStatement: vi.fn(),
  getLivyStatement: vi.fn(),
}));
vi.mock('@/lib/azure/synapse-artifacts-client', () => ({ synapseConfigGate: () => null }));
vi.mock('@/lib/clients/jupyter-server-client', async () => {
  const actual: any = await vi.importActual('@/lib/clients/jupyter-server-client');
  return {
    ...actual, // keep normalizeJupyterOutput + error classes (pure, no network)
    isJupyterCiConfigured: vi.fn(() => true),
    getNotebookToken: vi.fn(),
    sessionsCreate: vi.fn(),
    sessionsGet: vi.fn(),
    contentsGet: vi.fn(),
    contentsPut: vi.fn(),
    executeViaKernelWs: vi.fn(),
  };
});
// rel-T19 — the contents route authorizes `[id]` against the notebook item via
// loadOwnedItem (item-crud). Stub it so the unit test stays hermetic; scopeNotebookPath
// still runs for real to exercise the path-binding.
vi.mock('@/app/api/items/_lib/item-crud', () => ({ loadOwnedItem: vi.fn() }));

import { POST as executePost, GET as executeGet } from '../[id]/execute/route';
import { GET as contentsGet, PUT as contentsPut } from '../[id]/contents/route';
import { AML_KERNEL, AML_SESSION, openContext, sealContext } from '../_lib/cell-context';
import { getSession } from '@/lib/auth/session';
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import {
  isJupyterCiConfigured, getNotebookToken, sessionsCreate, sessionsGet,
  executeViaKernelWs, contentsGet as contentsGetFn, contentsPut as contentsPutFn,
} from '@/lib/clients/jupyter-server-client';

function postReq(body: any) { return { json: async () => body } as any; }
function getReq(path: string, qs: string) { return { nextUrl: new URL(`http://x/api/notebook/nb1/${path}?${qs}`) } as any; }
// The contents route reads `[id]` from ctx.params (caller oid resolves to 'u').
const ctx = { params: Promise.resolve({ id: 'nb1' }) };
const NB_ITEM = { id: 'nb1', workspaceId: 'w1', itemType: 'notebook', state: {} } as any;

const SESSION = { claims: { oid: 'u' }, exp: 9e9 } as any;
const kernel = (id: string) => sealContext(SESSION, 'nb1', AML_KERNEL, id);
const amlSession = (id: string) => sealContext(SESSION, 'nb1', AML_SESSION, id);
const TOKEN = { accessToken: 't', hostName: 'h.notebooks.azure.net', expiresIn: 28800 };

beforeEach(() => {
  vi.resetAllMocks();
  process.env.SESSION_SECRET = 'x'.repeat(48);
  (getSession as any).mockReturnValue(SESSION);
  access.resolve.mockImplementation(async (_s: any, id: string, type: string) => (id === 'nb1' && type === 'notebook' ? { item: NB_ITEM, canWrite: true } : null));
  (loadOwnedItem as any).mockResolvedValue(NB_ITEM);
  (isJupyterCiConfigured as any).mockReturnValue(true);
  (getNotebookToken as any).mockResolvedValue(TOKEN);
  process.env.LOOM_NOTEBOOK_BACKEND = 'aml-ci';
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-1';
  process.env.LOOM_AML_WORKSPACE = 'ws-1';
});

describe('POST /api/notebook/[id]/execute (aml-ci)', () => {
  it('returns 401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await executePost(postReq({ code: 'print(1)' }), ctx);
    expect(res.status).toBe(401);
  });

  it('returns 503 when the AML CI backend is not configured', async () => {
    (isJupyterCiConfigured as any).mockReturnValue(false);
    const res = await executePost(postReq({ code: 'print(1+1)', notebookPath: 'n.ipynb' }), ctx);
    expect(res.status).toBe(503);
    const j = await res.json();
    expect(j.code).toBe('not_configured');
    expect(j.missing).toContain('LOOM_AML_WORKSPACE');
  });

  it('creates a kernel session then returns real output 2 for print(1+1)', async () => {
    (sessionsCreate as any).mockResolvedValue({ sessionId: 'sess-9', kernelId: 'kern-9' });
    (executeViaKernelWs as any).mockResolvedValue({ status: 'ok', textPlain: '2\n' });
    const res = await executePost(postReq({ code: 'print(1+1)', notebookPath: 'Users/u/nb.ipynb' }), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.backend).toBe('aml-ci');
    expect(openContext(SESSION, 'nb1', AML_KERNEL, j.kernelId)).toBe('kern-9');
    expect(j.output.textPlain).toBe('2\n');
    expect(sessionsCreate).toHaveBeenCalledWith(TOKEN, expect.stringMatching(/^Users\/u\/nb\.ipynb\.loom-[0-9a-f]{32}\.ipynb$/), 'python3');
    expect(executeViaKernelWs).toHaveBeenCalledWith(TOKEN, 'kern-9', 'sess-9', 'print(1+1)');
  });

  it('reuses a kernelId without creating a new session', async () => {
    (executeViaKernelWs as any).mockResolvedValue({ status: 'ok', textPlain: '2' });
    const res = await executePost(postReq({ code: '1+1', kernelId: kernel('kern-warm'), sessionId: amlSession('sess-warm') }), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(sessionsCreate).not.toHaveBeenCalled();
    expect(executeViaKernelWs).toHaveBeenCalledWith(TOKEN, 'kern-warm', 'sess-warm', '1+1');
  });

  it('gives each user and each notebook a kernel of their own', async () => {
    // Like Jupyter: one session for each path, and the same one for a second request.
    const kernels = new Map<string, string>();
    (sessionsCreate as any).mockImplementation(async (_t: unknown, path: string) => {
      if (!kernels.has(path)) kernels.set(path, `kern-${kernels.size}`);
      return { sessionId: `s-${kernels.get(path)}`, kernelId: kernels.get(path) };
    });
    (executeViaKernelWs as any).mockResolvedValue({ status: 'ok', textPlain: '' });
    access.resolve.mockImplementation(async (_s: unknown, id: string) => ({ item: { id, itemType: 'notebook', workspaceId: 'ws', state: { notebookPath: 'shared/nb.ipynb' } }, role: 'x', via: 'owner', canWrite: true }));
    const start = async (oid: string, id: string) => {
      (getSession as any).mockReturnValue({ claims: { oid }, exp: 9e9 });
      await executePost(postReq({ code: '1', notebookPath: 'shared/nb.ipynb' }), { params: Promise.resolve({ id }) });
      return (executeViaKernelWs as any).mock.calls.at(-1)[1];
    };
    // Breaking inputs: register the session by the path, by the user or by the notebook alone.
    expect([await start('ann', 'nb1'), await start('bob', 'nb1'), await start('ann', 'nb2'), await start('ann', 'nb1')]).toEqual(['kern-0', 'kern-1', 'kern-2', 'kern-0']);
  });

  it('refuses a kernel of another user or notebook, and a file outside the notebook', async () => {
    // Breaking inputs: take the kernel id as it is; start a session on any path.
    const other = { claims: { oid: 'someone' }, exp: 9e9 } as any;
    for (const kernelId of ['kern-warm', sealContext(other, 'nb1', AML_KERNEL, 'k'), sealContext(SESSION, 'nb2', AML_KERNEL, 'k')]) {
      const res = await executePost(postReq({ code: '1+1', kernelId, sessionId: amlSession('s') }), ctx);
      expect({ status: res.status, dead: (await res.json()).sessionDead }).toEqual({ status: 403, dead: true });
    }
    expect((await executePost(postReq({ code: '1+1', notebookPath: 'Users/other/nb.ipynb' }), ctx)).status).toBe(403);
    expect((await executeGet(getReq('execute', 'sessionId=sess-9'), ctx)).status).toBe(403);
    expect([sessionsCreate, sessionsGet, executeViaKernelWs, getNotebookToken].map((f: any) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });

  it('returns ok:false with captured traceback for a failing cell', async () => {
    (executeViaKernelWs as any).mockResolvedValue({
      status: 'error', ename: 'ValueError', evalue: 'bad', traceback: ['tb1', 'tb2'], textPlain: 'stderr\n',
    });
    const res = await executePost(postReq({ code: 'raise ValueError("bad")', kernelId: kernel('k'), sessionId: amlSession('s') }), ctx);
    const j = await res.json();
    expect(j.ok).toBe(false);
    expect(j.state).toBe('error');
    expect(j.output.status).toBe('error');
    expect(j.output.ename).toBe('ValueError');
    expect(j.output.traceback).toEqual(['tb1', 'tb2']);
  });

  it('400 when starting a new session without a notebookPath', async () => {
    const res = await executePost(postReq({ code: 'print(1)' }), ctx);
    expect(res.status).toBe(400);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('400 when the cell is empty', async () => {
    const res = await executePost(postReq({ code: '   ' }), ctx);
    expect(res.status).toBe(400);
  });
});

describe('GET /api/notebook/[id]/execute (aml-ci state poll)', () => {
  it('returns the kernel session state', async () => {
    (sessionsGet as any).mockResolvedValue({ sessionId: 'sess-9', kernelId: 'kern-9', state: 'idle' });
    const res = await executeGet(getReq('execute', `sessionId=${encodeURIComponent(amlSession('sess-9'))}`), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.backend).toBe('aml-ci');
    expect(j.state).toBe('idle');
  });

  it('400 when sessionId missing', async () => {
    const res = await executeGet(getReq('execute', ''), ctx);
    expect(res.status).toBe(400);
  });
});

describe('GET /api/notebook/[id]/contents', () => {
  it('401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await contentsGet(getReq('contents', 'path=n.ipynb'), ctx);
    expect(res.status).toBe(401);
  });

  it('503 when not configured', async () => {
    (isJupyterCiConfigured as any).mockReturnValue(false);
    const res = await contentsGet(getReq('contents', 'path=n.ipynb'), ctx);
    expect(res.status).toBe(503);
  });

  it('400 when path missing', async () => {
    const res = await contentsGet(getReq('contents', ''), ctx);
    expect(res.status).toBe(400);
  });

  it('404 when the caller cannot access the notebook item (rel-T19)', async () => {
    (loadOwnedItem as any).mockResolvedValue(null);
    const res = await contentsGet(getReq('contents', 'path=Users/u/nb.ipynb'), ctx);
    expect(res.status).toBe(404);
    // never touches the file share for an unauthorized notebook
    expect(contentsGetFn).not.toHaveBeenCalled();
  });

  it("403 when the path escapes the notebook's scope (another user's file) (rel-T19)", async () => {
    const res = await contentsGet(getReq('contents', 'path=Users/other/secret.ipynb'), ctx);
    expect(res.status).toBe(403);
    expect(contentsGetFn).not.toHaveBeenCalled();
  });

  it('400 when the path attempts traversal (rel-T19)', async () => {
    const res = await contentsGet(getReq('contents', 'path=Users/u/../other/x.ipynb'), ctx);
    expect(res.status).toBe(400);
    expect(contentsGetFn).not.toHaveBeenCalled();
  });

  it('reads the notebook model', async () => {
    (contentsGetFn as any).mockResolvedValue({ name: 'nb.ipynb', path: 'Users/u/nb.ipynb', type: 'notebook', content: { cells: [] } });
    const res = await contentsGet(getReq('contents', 'path=Users/u/nb.ipynb'), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.model.type).toBe('notebook');
    expect(contentsGetFn).toHaveBeenCalledWith(TOKEN, 'Users/u/nb.ipynb', { content: true });
  });

  it("reads a shared notebook via its declared file scope (rel-T11/T19)", async () => {
    // A shared-workspace member (oid 'u') opens the owner's declared notebook file.
    (loadOwnedItem as any).mockResolvedValue({ ...NB_ITEM, state: { notebookPath: 'Users/owner/shared.ipynb' } });
    (contentsGetFn as any).mockResolvedValue({ name: 'shared.ipynb', path: 'Users/owner/shared.ipynb', type: 'notebook' });
    const res = await contentsGet(getReq('contents', 'path=Users/owner/shared.ipynb'), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(contentsGetFn).toHaveBeenCalledWith(TOKEN, 'Users/owner/shared.ipynb', { content: true });
  });
});

describe('PUT /api/notebook/[id]/contents', () => {
  it('401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await contentsPut(postReq({ path: 'n.ipynb', content: {} }), ctx);
    expect(res.status).toBe(401);
  });

  it('400 when content missing', async () => {
    const res = await contentsPut(postReq({ path: 'n.ipynb' }), ctx);
    expect(res.status).toBe(400);
  });

  it('404 when the caller cannot write the notebook item (rel-T19)', async () => {
    (loadOwnedItem as any).mockResolvedValue(null);
    const res = await contentsPut(postReq({ path: 'Users/u/nb.ipynb', content: {} }), ctx);
    expect(res.status).toBe(404);
    expect(contentsPutFn).not.toHaveBeenCalled();
    // write path must request write-capable access
    expect(loadOwnedItem).toHaveBeenCalledWith('nb1', 'notebook', 'u', { allowReadRoles: false });
  });

  it("403 when writing outside the notebook's scope (rel-T19)", async () => {
    const res = await contentsPut(postReq({ path: 'Users/other/steal.ipynb', content: {} }), ctx);
    expect(res.status).toBe(403);
    expect(contentsPutFn).not.toHaveBeenCalled();
  });

  it('writes the notebook and returns the saved model', async () => {
    (contentsPutFn as any).mockResolvedValue({ name: 'nb.ipynb', path: 'Users/u/nb.ipynb', type: 'notebook' });
    const ipynb = { cells: [{ cell_type: 'code', source: 'print(1+1)' }], nbformat: 4 };
    const res = await contentsPut(postReq({ path: 'Users/u/nb.ipynb', content: ipynb }), ctx);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.model.path).toBe('Users/u/nb.ipynb');
    expect(contentsPutFn).toHaveBeenCalledWith(TOKEN, 'Users/u/nb.ipynb', ipynb, 'notebook');
  });
});
