/**
 * `guardApprovable` (#4255) — a non-Loom finding cannot be approved.
 *
 * Each refusal spec names the input that breaks it: delete the
 * `ownershipConfirmed` check in `../approval.ts` and the observed-resource spec
 * returns null (approvable) where it demands a refusal, while the owned
 * positive control keeps a refuse-everything implementation from passing.
 */

import { describe, expect, it, vi } from 'vitest';
import { guardApprovable } from '../approval';
import {
  brainSnapshot,
  collectionReport,
  ESTATE_ID,
  FINDING_ID,
  wireFinding,
} from './fixtures';

const env = { LOOM_ESTATE_ID: ESTATE_ID } as unknown as NodeJS.ProcessEnv;

// A resource that is NOT Loom's, e.g. a sentinel-* service.
const SENTINEL_NODE =
  'azure:/subscriptions/00000000-0000-4000-8000-000000000001/resourcegroups/rg-other' +
  '/providers/microsoft.app/containerapps/sentinel-ingest';
const SENTINEL_FINDING_ID = `unreachable-always-on:${SENTINEL_NODE}`;

function deps(snapshot = brainSnapshot()) {
  const loadSnapshot = vi.fn(async () => snapshot);
  return { loadSnapshot, deps: { loadSnapshot, env } };
}

describe('guardApprovable', () => {
  it('passes a Loom-owned finding (positive control)', async () => {
    const { deps: d } = deps();
    expect(await guardApprovable(FINDING_ID, d)).toBeNull();
  });

  it('refuses an observed (non-Loom) finding with the ownership guard', async () => {
    const snap = brainSnapshot({
      findings: [
        wireFinding(),
        wireFinding({
          id: SENTINEL_FINDING_ID,
          subjects: [SENTINEL_NODE],
          ownershipConfirmed: false,
        }),
      ],
    });
    const { deps: d } = deps(snap);
    const r = await guardApprovable(SENTINEL_FINDING_ID, d);
    expect(r?.guard).toBe('ownership-confirmed');
    // the owned one in the SAME snapshot is still approvable
    expect(await guardApprovable(FINDING_ID, d)).toBeNull();
  });

  it('scopes the snapshot read by the resolved estate id, never an unscoped read', async () => {
    const { loadSnapshot, deps: d } = deps();
    await guardApprovable(FINDING_ID, d);
    expect(loadSnapshot).toHaveBeenCalledWith({ estateId: ESTATE_ID });
  });

  it('refuses a finding the fresh rebuild no longer produces', async () => {
    const { deps: d } = deps(brainSnapshot({ findings: [] }));
    expect((await guardApprovable(FINDING_ID, d))?.guard).toBe('finding-present');
  });

  it('refuses over an INCOMPLETE pull even for an owned finding', async () => {
    const { deps: d } = deps(
      brainSnapshot({ collection: collectionReport({ complete: false, totalRecords: null }) }),
    );
    expect((await guardApprovable(FINDING_ID, d))?.guard).toBe('snapshot-complete');
  });

  it('refuses when the estate cannot be identified, and reads nothing', async () => {
    const loadSnapshot = vi.fn(async () => brainSnapshot());
    const r = await guardApprovable(FINDING_ID, {
      loadSnapshot,
      env: {} as unknown as NodeJS.ProcessEnv,
    });
    expect(r?.guard).toBe('estate-scoped');
    expect(loadSnapshot).not.toHaveBeenCalled();
  });
});
