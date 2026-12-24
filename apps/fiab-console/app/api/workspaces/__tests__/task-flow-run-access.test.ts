/** Who may run a task flow, and who may read its runs. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ access: null as { canWrite: boolean } | null, calls: [] as string[] }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => ({ claims: { oid: 'user-1', tid: 't' }, exp: 9e9 }) }));
vi.mock('@/lib/auth/workspace-access', async (orig) => ({ ...(await orig<object>()), resolveWorkspaceAccessByOid: async () => h.access }));
vi.mock('@/lib/clients/taskflow-client', () => ({
  dbGetTaskFlow: async () => {
    h.calls.push('flow');
    return { id: 'f1', workspaceId: 'w1', name: 'f', steps: [{ id: 's1', label: 's1', items: [] }], edges: [] };
  },
}));
vi.mock('@/lib/clients/taskflow-run-client', () => ({
  dbListFlowRuns: async () => { h.calls.push('runs'); return [{ id: 'r1' }]; },
  dbCreateFlowRun: async () => { h.calls.push('create'); },
  dbSaveFlowRun: async () => {},
  dbGetFlowRun: async () => null,
}));

const props = { params: Promise.resolve({ id: 'w1', flowId: 'f1' }) };
const call = async (verb: 'GET' | 'POST') =>
  (await import('@/app/api/workspaces/[id]/task-flows/[flowId]/run/route'))[verb](new NextRequest('https://loom.test/api/x', { method: verb }), props);
beforeEach(() => { h.calls = []; });

describe('task flow runs', () => {
  it('running a flow needs write access to the workspace', async () => {
    for (const access of [null, { canWrite: false }]) { // the second breaks when a run admits read roles
      h.access = access;
      expect({ status: (await call('POST')).status, calls: h.calls }).toEqual({ status: 404, calls: [] });
    }
    h.access = { canWrite: true };
    const res = await call('POST');
    expect({ status: res.status, calls: h.calls }).toEqual({ status: 400, calls: ['flow'] }); // past the check: the flow has nothing to run
    expect((await res.json()).error).toContain('no runnable steps');
  });

  it('reading runs needs read access', async () => {
    h.access = null;
    expect({ status: (await call('GET')).status, calls: h.calls }).toEqual({ status: 404, calls: [] });
    h.access = { canWrite: false };
    expect(await (await call('GET')).json()).toEqual({ ok: true, runs: [{ id: 'r1' }] });
  });
});
