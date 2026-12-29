/** Another person's schedule cannot be replaced or deleted by whoever is signed in. Anyone may disable it. */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ allowed: false, session: { claims: { oid: 'other', tid: 't1' } }, deleted: 0, saved: 0 }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getSession: () => h.session }));
vi.mock('@/lib/auth/pipeline-access', () => ({ pipelineRunAccess: async () => ({ allowed: h.allowed }), storedUserSession: async () => null }));
vi.mock('@/lib/azure/scheduler-store', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  schedulerConfigGate: () => null,
  getSchedule: async () => ({
    id: 's1', tenantId: 't1', createdBy: 'maker', jobKind: 'adf-pipeline', jobConfig: { pipelineName: 'p' }, itemRef: null, enabled: true, cron: '0 * * * *', timezone: 'UTC',
  }),
  upsertSchedule: async (d: unknown) => { h.saved += 1; return d; },
  deleteSchedule: async () => { h.deleted += 1; },
}));
import { DELETE, PATCH } from '@/app/api/scheduler/[id]/route';

const ctx = { params: Promise.resolve({ id: 's1' }) } as never;
const req = (body?: unknown) => ({ json: async () => body, headers: new Headers(), nextUrl: new URL('http://x/api/scheduler/s1') }) as never;
beforeEach(() => { h.allowed = false; h.session = { claims: { oid: 'other', tid: 't1' } }; h.deleted = 0; h.saved = 0; });

describe('a stored schedule', () => {
  it('is not deleted by someone who may not run its job', async () => {
    expect((await DELETE(req(), ctx)).status).toBe(403);
    expect(h.deleted).toBe(0);
    expect((await PATCH(req({ enabled: false }), ctx)).status).toBe(200);
  });
  it('is stopped and deleted by the person who made it, even after they lost the right to run it', async () => {
    h.session = { claims: { oid: 'maker', tid: 't1' } };
    expect((await PATCH(req({ enabled: false }), ctx)).status).toBe(200);
    expect((await DELETE(req(), ctx)).status).toBe(200);
    expect([h.deleted, h.saved]).toEqual([1, 1]);
  });
  it('is deleted by someone who may run its job', async () => {
    h.allowed = true;
    expect((await DELETE(req(), ctx)).status).toBe(200);
    expect(h.deleted).toBe(1);
  });
});
