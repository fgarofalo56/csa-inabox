/** The access rule of the AI Search routes, in one place. */
import { NextResponse } from 'next/server';
import { isLoomInternalIndex, LOOM_INTERNAL_INDEX_REFUSAL } from '@/lib/azure/loom-internal-indexes';

/** AI Search service actions are tenant-admin only for now. */
export const AI_SEARCH_ADMIN_ONLY = {
  reason: 'AI Search service actions are restricted to tenant admins for now. You can still open and save this item.',
};

/** Admin keys give full access to every index on the service. */
export const AI_SEARCH_ADMIN_KEYS_ONLY = {
  reason: 'Search service admin keys are restricted to tenant admins.',
};

/** Query keys read every index on the service. */
export const AI_SEARCH_QUERY_KEYS_ONLY = {
  reason: 'Search service query keys are restricted to tenant admins.',
};

/** Applies to every caller and every backend. */
export function internalIndexRefusal(name: string): NextResponse | null {
  return isLoomInternalIndex(name) ? internalReachRefusal() : null;
}

/** For a request that would reach one of them through another object. */
export function internalReachRefusal(): NextResponse {
  return NextResponse.json({ ok: false, code: 'loom_internal_index', error: LOOM_INTERNAL_INDEX_REFUSAL }, { status: 403 });
}
