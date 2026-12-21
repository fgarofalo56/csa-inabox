/**
 * POST /api/admin/brain/proposals — the ownership refusal (#4255).
 *
 * The REAL `withTenantAdmin` and the REAL `guardApprovable` run; only the
 * session leaves, the snapshot loader, the audit stream and the state store are
 * mocked. Breaking input: an `approved` decision for a finding whose fresh
 * snapshot says `ownershipConfirmed:false` must be 409 with NO decision record
 * and NO `recordDecision` call. Delete the guard call in `route.ts` and that
 * spec gets 200 instead.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  brainSnapshot,
  collectionReport,
  ESTATE_ID,
  FINDING_ID,
  wireFinding,
} from '@/lib/brain-actions/__tests__/fixtures';

vi.mock('@/lib/auth/session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/session')>('@/lib/auth/session');
  return { ...actual, getSession: vi.fn() };
});
vi.mock('@/lib/auth/feature-gate', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/auth/feature-gate')>('@/lib/auth/feature-gate');
  return { ...actual, requireTenantAdmin: vi.fn(() => null) };
});

const snap = vi.hoisted(() => ({ loadSnapshot: vi.fn() }));
vi.mock('@/app/api/admin/brain/_lib/snapshot', () => ({
  loadSnapshot: snap.loadSnapshot,
  ESTATE_QUERY_TEXT: 'Resources',
}));

const audit = vi.hoisted(() => ({ emitAuditEvent: vi.fn() }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: audit.emitAuditEvent }));

const store = vi.hoisted(() => ({ recordDecision: vi.fn(async () => ({})) }));
vi.mock('@/lib/brain-actions/state-store', () => ({
  recommendationStateStore: () => ({ recordDecision: store.recordDecision }),
}));

import { POST } from '../route';
import { ResourceGraphCollectionError } from '../../_lib/arg-collect';
import { getSession } from '@/lib/auth/session';

const ADMIN = {
  claims: { oid: 'oid-1', upn: 'admin@example.test', tid: 'tid-1', name: 'Admin' },
  exp: 9_999_999_999,
};
const SENTINEL_ID = 'unreachable-always-on:azure:/subscriptions/s/resourcegroups/r/providers/microsoft.app/containerapps/sentinel-ingest';

function req(body: unknown) {
  return {
    method: 'POST',
    nextUrl: new URL('http://x/api/admin/brain/proposals'),
    json: async () => body,
  } as never;
}
const ctx = { params: Promise.resolve({}) } as never;

afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  vi.clearAllMocks();
  process.env.LOOM_ESTATE_ID = ESTATE_ID;
  (getSession as unknown as ReturnType<typeof vi.fn>).mockReturnValue(ADMIN);
  snap.loadSnapshot.mockResolvedValue(
    brainSnapshot({
      findings: [
        wireFinding(),
        wireFinding({ id: SENTINEL_ID, ownershipConfirmed: false }),
      ],
    }),
  );
});

describe('POST /api/admin/brain/proposals — ownership', () => {
  it('approves a Loom-owned finding (positive control)', async () => {
    const res = await POST(req({ findingId: FINDING_ID, decision: 'approved' }), ctx);
    expect(res.status).toBe(200);
    expect(store.recordDecision).toHaveBeenCalledTimes(1);
    expect(snap.loadSnapshot).toHaveBeenCalledWith({ estateId: ESTATE_ID });
  });

  it('REFUSES to approve an observed (non-Loom) finding: 409, no record, audited as denied', async () => {
    const res = await POST(req({ findingId: SENTINEL_ID, decision: 'approved' }), ctx);
    expect(res.status).toBe(409);
    const json = (await res.json()) as { ok: boolean; guard: string };
    expect(json.guard).toBe('ownership-confirmed');
    expect(store.recordDecision).not.toHaveBeenCalled();
    expect(audit.emitAuditEvent).toHaveBeenCalledTimes(1);
    const ev = audit.emitAuditEvent.mock.calls[0]![0] as { outcome: string; targetId: string };
    expect(ev.outcome).toBe('denied');
    expect(ev.targetId).toBe(SENTINEL_ID);
  });

  it('still lets a human DISMISS a non-Loom finding, without reading the estate', async () => {
    const res = await POST(req({ findingId: SENTINEL_ID, decision: 'dismissed' }), ctx);
    expect(res.status).toBe(200);
    expect(snap.loadSnapshot).not.toHaveBeenCalled();
    expect(store.recordDecision).toHaveBeenCalledTimes(1);
  });

  it('503s and records nothing when the estate read fails (ResourceGraphCollectionError)', async () => {
    snap.loadSnapshot.mockRejectedValue(
      new ResourceGraphCollectionError('ARG throttled', 429, 'too many requests'),
    );
    const res = await POST(req({ findingId: FINDING_ID, decision: 'approved' }), ctx);
    expect(res.status).toBe(503);
    expect(store.recordDecision).not.toHaveBeenCalled();
  });

  it('409s and records nothing over an INCOMPLETE snapshot, even for an owned finding', async () => {
    snap.loadSnapshot.mockResolvedValue(
      brainSnapshot({ collection: collectionReport({ complete: false, totalRecords: null }) }),
    );
    const res = await POST(req({ findingId: FINDING_ID, decision: 'approved' }), ctx);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { guard: string }).guard).toBe('snapshot-complete');
    expect(store.recordDecision).not.toHaveBeenCalled();
  });

  it('refuses an approval when the estate cannot be identified (fails closed)', async () => {
    // Pin every fallback resolveEstateId reads, so a developer shell that sets
    // one cannot turn this into an identified estate.
    for (const k of [
      'LOOM_ESTATE_ID',
      'LOOM_SUBSCRIPTION_ID',
      'LOOM_ADMIN_RG',
      'LOOM_ACA_RG',
      'LOOM_DLZ_RG',
    ]) {
      vi.stubEnv(k, '');
    }
    const res = await POST(req({ findingId: FINDING_ID, decision: 'approved' }), ctx);
    expect(res.status).toBe(409);
    expect(store.recordDecision).not.toHaveBeenCalled();
  });
});
