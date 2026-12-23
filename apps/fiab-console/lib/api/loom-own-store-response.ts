import { NextResponse } from 'next/server';

/** The 403 for a `LoomOwnStoreError`; null for any other error. */
export function ownStoreResponse(e: unknown): NextResponse | null {
  const err = e as { code?: unknown; message?: unknown } | null | undefined;
  if (err?.code !== 'loom_own_store' && err?.code !== 'database_list_unreadable') return null;
  return NextResponse.json(
    { ok: false, code: err.code, error: String(err.message), status: 403 },
    { status: 403 },
  );
}
